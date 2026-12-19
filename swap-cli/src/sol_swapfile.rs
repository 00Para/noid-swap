//! Dedicated persisted swap file for Parano1d (`NOID`) <-> Solana (`SOL`, SPL `USDT`, SPL `USDC`)
//! atomic swaps.
//!
//! Completely isolated from Ethereum [`crate::swapfile::SwapFile`] so all existing ETH swapfile
//! digests, AAD labels, and tests remain 100% untouched.
//!
//! Cryptographic binding:
//! - Both chains lock directly under `lock_addr = Addr(secret) = sol_poseidon2b::addr_raw(secret)`.
//! - Parano1d always uses `ContractVersion::V2` (`HashTimeLockV2`, fixed fee `max_fee_micronoid`).
//! - Alice's claim secret is sealed under `AAD_LABEL_SOL_CLAIM_SECRET` bound to `SolSwapPublic::digest()`.
//! - Each party's optional throwaway Solana Ed25519 swap key is sealed under `AAD_LABEL_SOL_KEY`
//!   bound to `SolSwapPublic::digest()` and their Solana pubkey.

use std::fmt;
use std::path::Path;

use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectOpening;
use serde::{Deserialize, Serialize};
use sol_htlc::constants::{
    decode_base58_32, encode_base58_32, is_public_test_vector_lock_addr, ESCROW_PDA_SEED,
};
use sol_htlc::crypto::{compute_lock_id, ct_eq32, find_program_address};

use crate::params::{
    self, ContractVersion, F_MAX_FLOOR_MICRONOID, F_MAX_MAX_PERCENT_OF_V,
};
use crate::secret::{parse_hex32, sha256, Secret, Variant};
use crate::sol_params::{SolAsset, SolProfileName};
use crate::solkey::{parse_pubkey, parse_pubkey_strict, SolKey, SolKeyRecord};
use crate::state::Role;
use crate::swapfile::{
    atomic_write, atomic_write_new, ClientRSelfTest, EncryptedSecret, KdfParams, Passphrase,
    SwapFileError, WalletRecord,
};
use crate::wallet::key::WalletKey;
use crate::watch::hexbytes;

pub const SOL_SWAPFILE_VERSION: u32 = 1;
pub const SOL_SWAPFILE_CHAIN: &str = "solana";

/// Dedicated associated-data label for Alice's sealed claim secret in a Solana swap file.
pub const AAD_LABEL_SOL_CLAIM_SECRET: &[u8] = b"noid-swap/sol-swapfile/v1/claim-secret";

/// Dedicated associated-data label for Alice's sealed Parano1d swap wallet in a Solana swap file.
/// Strictly separate from ETH [`crate::swapfile::AAD_LABEL_WALLET`], [`AAD_LABEL_SOL_CLAIM_SECRET`],
/// and [`crate::solkey::AAD_LABEL_SOL_KEY`] so blobs can never cross-open.
pub const AAD_LABEL_SOL_WALLET: &[u8] = b"noid-swap/sol-swapfile/v1/wallet-secret";

/// Allowed Solana pending-intent action kinds.
pub const SOL_INTENT_KINDS: [&str; 4] = ["lock_sol", "reveal_sol", "refund_sol", "close_sol"];

// ------------------------------------------------------------------ Public Parameters & Bundle

/// Solana-leg swap parameters committed in [`SolSwapPublic`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SolParams {
    pub profile: SolProfileName,
    pub asset: SolAsset,
    pub amount_units: u64,
    /// Canonical Base58 mint (`11111111111111111111111111111111` for Native SOL).
    pub mint: String,
    /// Canonical Base58 Solana HTLC program ID.
    pub program_id: String,
    /// Canonical Base58 Alice receiver pubkey on Solana.
    pub alice_receiver: String,
    /// Canonical Base58 Bob sender pubkey on Solana.
    pub bob_sender: String,
    /// Optional agreed Solana Unix timelock (seconds); set by Bob at lock time if omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timelock: Option<i64>,
}

/// Public bundle shared between Alice and Bob for a NOID <-> Solana atomic swap.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SolSwapPublic {
    /// `Addr(secret)` = `lock_addr` (32 bytes, matches `claim_authority` raw bytes).
    #[serde(with = "hexbytes")]
    pub hashlock: [u8; 32],
    /// Parano1d bech32 address of `Addr(secret)`.
    pub claim_authority: String,
    /// Canonical 699-byte Parano1d `HashTimeLockV2` opening (hex).
    pub opening_hex: String,
    /// `opening.root()`, bech32 (the Parano1d contract funding address).
    pub contract_root: String,
    /// Always `ContractVersion::V2` (`HashTimeLockV2`) for Solana swaps.
    pub contract_version: ContractVersion,
    pub amount_micronoid: u64,
    pub max_fee_micronoid: u64,
    pub h_create: u64,
    pub deadline_height: u64,
    pub lock_by_height: u64,
    pub w_a_s: u64,
    pub alice_noid: String,
    pub bob_noid: String,
    pub sol: SolParams,
}

/// Optional off-chain terms Bob checks against Alice's bundle in [`SolSwapPublic::verify_for_bob`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolBobTerms {
    pub profile: SolProfileName,
    pub asset: SolAsset,
    pub amount_units: u64,
    pub amount_micronoid: u64,
    pub program_id: String,
    pub bob_noid: Address,
    pub bob_sender: String,
    pub alice_receiver: Option<String>,
    pub timelock: Option<i64>,
}

fn compile_v2_guarded(
    hashlock: Address,
    receiver: Address,
    sender: Address,
    deadline: u64,
    max_fee: u64,
) -> Result<ObjectOpening, SwapFileError> {
    let r = std::panic::catch_unwind(|| {
        htlc_harness::try_compile_htlc_v2(hashlock, receiver, sender, deadline, max_fee)
    });
    match r {
        Ok(Ok(opening)) => Ok(opening),
        Ok(Err(e)) => Err(SwapFileError::Invalid(format!("tool guard: {e}"))),
        Err(_) => Err(SwapFileError::Invalid(
            "HashTimeLockV2 contract compiler panicked on these parameters".into(),
        )),
    }
}

impl SolSwapPublic {
    /// Canonical SHA-256 digest of the serialized `SolSwapPublic` (what secrets are sealed to).
    pub fn digest(&self) -> [u8; 32] {
        let canonical = serde_json::to_vec(self).expect("SolSwapPublic serializes");
        sha256(&canonical)
    }

    /// Decode the 699-byte Parano1d `HashTimeLockV2` opening.
    pub fn opening(&self) -> Result<ObjectOpening, SwapFileError> {
        let bytes = hex::decode(&self.opening_hex)
            .map_err(|e| SwapFileError::Invalid(format!("opening_hex: {e}")))?;
        ObjectOpening::from_bytes(&bytes)
            .map_err(|e| SwapFileError::Invalid(format!("opening: {e:?}")))
    }

    /// Build and validate a new Solana swap public bundle for Alice.
    ///
    /// Always locks both chains directly on `Addr(secret)` (`sol_poseidon2b::addr_raw`) and
    /// compiles a Parano1d `HashTimeLockV2` opening via `htlc_harness`.
    #[allow(clippy::too_many_arguments)]
    pub fn build_alice(
        secret: &Secret,
        profile: SolProfileName,
        asset: SolAsset,
        sol_amount_units: u64,
        program_id: &str,
        alice_receiver: &str,
        bob_sender: &str,
        timelock: Option<i64>,
        alice_noid: &Address,
        bob_noid: &Address,
        amount_micronoid: u64,
        fee_estimate: u64,
        h_create: u64,
    ) -> Result<Self, SwapFileError> {
        if secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        let gates = profile.gates();
        gates
            .validate()
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        gates
            .check_noid_cap(amount_micronoid)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        gates
            .check_amount_cap(asset, sol_amount_units)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;

        let mint_bytes = asset
            .mint_for_cluster(gates.cluster)
            .map_err(SwapFileError::Invalid)?;
        let prog_bytes = decode_base58_32(program_id.trim())
            .map_err(|_| SwapFileError::Invalid("invalid Base58 program_id".into()))?;
        gates
            .check_program_id(&prog_bytes)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;

        let alice_pk = parse_pubkey(alice_receiver)
            .map_err(|e| SwapFileError::Invalid(format!("alice_receiver: {e}")))?;
        let bob_pk = parse_pubkey(bob_sender)
            .map_err(|e| SwapFileError::Invalid(format!("bob_sender: {e}")))?;
        if alice_pk == bob_pk {
            return Err(SwapFileError::Invalid(
                "alice_receiver and bob_sender must be distinct Solana pubkeys".into(),
            ));
        }
        if alice_pk == prog_bytes || bob_pk == prog_bytes {
            return Err(SwapFileError::Invalid(
                "party Solana pubkey must not equal program_id".into(),
            ));
        }
        if let Some(t) = timelock {
            if t <= 0 {
                return Err(SwapFileError::Invalid(
                    "Solana timelock must be a positive Unix timestamp".into(),
                ));
            }
        }

        let deadline = gates
            .alice_deadline(h_create)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        gates
            .check_i5_create(h_create, deadline)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        let max_fee = params::fee_cap_for(ContractVersion::V2, fee_estimate, amount_micronoid)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;

        let authority = secret.authority(Variant::Raw);
        let sol_lock_addr = sol_poseidon2b::addr_raw(secret.bytes());
        if !ct_eq32(&authority.0, &sol_lock_addr) {
            return Err(SwapFileError::Invalid(
                "internal Poseidon2b parity failure between htlc_harness and sol_poseidon2b".into(),
            ));
        }
        if is_public_test_vector_lock_addr(&sol_lock_addr) {
            return Err(SwapFileError::PublicTestVector);
        }

        let opening = compile_v2_guarded(authority, *bob_noid, *alice_noid, deadline, max_fee)?;
        let opening_bytes = opening
            .to_bytes()
            .map_err(|e| SwapFileError::Invalid(format!("opening serialization: {e:?}")))?;

        let public = Self {
            hashlock: sol_lock_addr,
            claim_authority: authority.to_bech32(),
            opening_hex: hex::encode(opening_bytes),
            contract_root: opening.root().to_bech32(),
            contract_version: ContractVersion::V2,
            amount_micronoid,
            max_fee_micronoid: max_fee,
            h_create,
            deadline_height: deadline,
            lock_by_height: gates.lock_by_height(deadline, gates.w_a_s),
            w_a_s: gates.w_a_s,
            alice_noid: alice_noid.to_bech32(),
            bob_noid: bob_noid.to_bech32(),
            sol: SolParams {
                profile,
                asset,
                amount_units: sol_amount_units,
                mint: encode_base58_32(&mint_bytes).as_str().to_string(),
                program_id: encode_base58_32(&prog_bytes).as_str().to_string(),
                alice_receiver: encode_base58_32(&alice_pk).as_str().to_string(),
                bob_sender: encode_base58_32(&bob_pk).as_str().to_string(),
                timelock,
            },
        };
        public.verify_terms()?;
        Ok(public)
    }

    /// Return any non-fatal `(I5)` load warning when this swap's window spans a future
    /// owner-authorization version boundary (`> V2_1_ACTIVATION_HEIGHT`), without refusing load.
    pub fn check_i5_load_warning(&self) -> Result<Option<String>, SwapFileError> {
        self.check_i5_load_warning_with_boundaries(params::AUTH_BOUNDARIES)
    }

    /// Testable variant of [`Self::check_i5_load_warning`] accepting an explicit boundary list.
    pub fn check_i5_load_warning_with_boundaries(
        &self,
        boundaries: &[u64],
    ) -> Result<Option<String>, SwapFileError> {
        self.sol
            .profile
            .gates()
            .check_i5_load_with_boundaries(self.h_create, self.deadline_height, boundaries)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))
    }

    /// Full structural, cryptographic, allowlist, and gate verification of a Solana swap bundle.
    pub fn verify_terms(&self) -> Result<(), SwapFileError> {
        let inv = |m: String| SwapFileError::Invalid(m);

        if self.contract_version != ContractVersion::V2 {
            return Err(inv(format!(
                "Solana swaps require Parano1d contract_version 2 (HashTimeLockV2), got {}",
                self.contract_version
            )));
        }
        if is_public_test_vector_lock_addr(&self.hashlock) {
            return Err(SwapFileError::PublicTestVector);
        }

        let authority = Address::parse(&self.claim_authority)
            .map_err(|e| inv(format!("claim_authority: {e}")))?;
        let alice = Address::parse(&self.alice_noid).map_err(|e| inv(format!("alice_noid: {e}")))?;
        let bob = Address::parse(&self.bob_noid).map_err(|e| inv(format!("bob_noid: {e}")))?;

        if !ct_eq32(&self.hashlock, &authority.0) {
            return Err(inv(
                "hashlock (lock_addr) does not match claim_authority raw bytes (Addr(secret))".into(),
            ));
        }
        if authority == alice {
            return Err(inv("claim_authority must not equal alice_noid".into()));
        }

        // Byte-for-byte rebuild of the 699-byte HashTimeLockV2 opening + tool guard.
        let opening = self.opening()?;
        let rebuilt = compile_v2_guarded(
            authority,
            bob,
            alice,
            self.deadline_height,
            self.max_fee_micronoid,
        )?;
        if rebuilt != opening {
            return Err(inv(
                "opening_hex does not rebuild byte-for-byte as HashTimeLockV2 from the swap terms"
                    .into(),
            ));
        }
        htlc_harness::check_opening(&opening).map_err(|e| inv(format!("tool guard: {e}")))?;
        if opening.root().to_bech32() != self.contract_root {
            return Err(inv("contract_root does not match opening.root()".into()));
        }
        if opening.claim_authority != authority
            || opening.claim_recipient != bob
            || opening.recovery_authority != alice
            || opening.recovery_recipient != alice
            || opening.deadline != self.deadline_height
            || opening.rules.max_fee != self.max_fee_micronoid
        {
            return Err(inv("opening policy fields disagree with swap parameters".into()));
        }

        // Profile gates, caps, deadline, lock-by height, (I5), and fee bounds.
        let gates = self.sol.profile.gates();
        gates.validate().map_err(|e| inv(e.to_string()))?;
        gates
            .check_noid_cap(self.amount_micronoid)
            .map_err(|e| inv(e.to_string()))?;
        gates
            .check_amount_cap(self.sol.asset, self.sol.amount_units)
            .map_err(|e| inv(e.to_string()))?;

        if self.h_create.checked_add(gates.d_offset) != Some(self.deadline_height) {
            return Err(inv(format!(
                "deadline_height {} != h_create {} + d_offset {} ({})",
                self.deadline_height, self.h_create, gates.d_offset, gates.name
            )));
        }
        if self.w_a_s != gates.w_a_s {
            return Err(inv(format!(
                "w_a_s {} != profile {} w_a_s {}",
                self.w_a_s, gates.name, gates.w_a_s
            )));
        }
        let expected_lock_by = gates.lock_by_height(self.deadline_height, self.w_a_s);
        if self.lock_by_height != expected_lock_by {
            return Err(inv(format!(
                "lock_by_height {} != D - RHS(I1) = {expected_lock_by}",
                self.lock_by_height
            )));
        }
        let _ = gates
            .check_i5_load(self.h_create, self.deadline_height)
            .map_err(|e| inv(e.to_string()))?;

        if self.max_fee_micronoid < F_MAX_FLOOR_MICRONOID {
            return Err(inv(format!(
                "max_fee_micronoid {} is below floor {F_MAX_FLOOR_MICRONOID}",
                self.max_fee_micronoid
            )));
        }
        let hundred_fees = self
            .max_fee_micronoid
            .checked_mul(100)
            .ok_or_else(|| inv("max_fee_micronoid overflow".into()))?;
        let budget = self
            .amount_micronoid
            .checked_mul(F_MAX_MAX_PERCENT_OF_V)
            .ok_or_else(|| inv("amount_micronoid overflow".into()))?;
        if hundred_fees > budget {
            return Err(inv("max_fee_micronoid exceeds 1% of amount_micronoid".into()));
        }

        // Solana mint allowlist, program_id fail-closed check, and party pubkey checks (`LOW-4` strict trim).
        for (field, val) in [
            ("sol.mint", self.sol.mint.as_str()),
            ("sol.program_id", self.sol.program_id.as_str()),
            ("sol.alice_receiver", self.sol.alice_receiver.as_str()),
            ("sol.bob_sender", self.sol.bob_sender.as_str()),
        ] {
            if val.trim() != val {
                return Err(inv(format!("{field} must not have leading or trailing whitespace")));
            }
        }
        let expected_mint = self
            .sol
            .asset
            .mint_for_cluster(gates.cluster)
            .map_err(inv)?;
        let actual_mint = decode_base58_32(&self.sol.mint)
            .map_err(|_| inv("sol.mint is not a valid canonical Base58 pubkey".into()))?;
        if actual_mint != expected_mint {
            return Err(inv(format!(
                "sol.mint {} does not match pinned allowlisted mint {} for {} on {}",
                self.sol.mint,
                encode_base58_32(&expected_mint),
                self.sol.asset,
                gates.cluster
            )));
        }

        let prog_bytes = decode_base58_32(&self.sol.program_id)
            .map_err(|_| inv("sol.program_id is not a valid canonical Base58 pubkey".into()))?;
        gates
            .check_program_id(&prog_bytes)
            .map_err(|e| inv(e.to_string()))?;

        let alice_pk = parse_pubkey_strict(&self.sol.alice_receiver)
            .map_err(|e| inv(format!("sol.alice_receiver: {e}")))?;
        let bob_pk = parse_pubkey_strict(&self.sol.bob_sender)
            .map_err(|e| inv(format!("sol.bob_sender: {e}")))?;
        if alice_pk == bob_pk {
            return Err(inv(
                "sol.alice_receiver and sol.bob_sender must be distinct Solana pubkeys".into(),
            ));
        }
        if alice_pk == prog_bytes || bob_pk == prog_bytes {
            return Err(inv("party Solana pubkey must not equal sol.program_id".into()));
        }
        if let Some(t) = self.sol.timelock {
            if t <= 0 {
                return Err(inv("sol.timelock must be positive".into()));
            }
        }

        Ok(())
    }

    /// Bob's full verification of Alice's Solana bundle, optionally cross-checked against
    /// off-chain agreed terms (`SolBobTerms`).
    pub fn verify_for_bob(&self, expected: Option<&SolBobTerms>) -> Result<(), SwapFileError> {
        self.verify_terms()?;
        let Some(terms) = expected else {
            return Ok(());
        };
        let bad = |what: &str| SwapFileError::Invalid(format!("bundle disagrees with Bob's terms: {what}"));
        if self.sol.profile != terms.profile {
            return Err(bad("sol.profile"));
        }
        if self.sol.asset != terms.asset {
            return Err(bad("sol.asset"));
        }
        if self.sol.amount_units != terms.amount_units {
            return Err(bad("sol.amount_units"));
        }
        if self.amount_micronoid != terms.amount_micronoid {
            return Err(bad("amount_micronoid"));
        }
        if self.sol.program_id != terms.program_id {
            return Err(bad("sol.program_id"));
        }
        if self.bob_noid != terms.bob_noid.to_bech32() {
            return Err(bad("bob_noid"));
        }
        if self.sol.bob_sender != terms.bob_sender {
            return Err(bad("sol.bob_sender"));
        }
        if let Some(exp_alice) = &terms.alice_receiver {
            if &self.sol.alice_receiver != exp_alice {
                return Err(bad("sol.alice_receiver"));
            }
        }
        if let Some(exp_tl) = terms.timelock {
            if self.sol.timelock != Some(exp_tl) {
                return Err(bad("sol.timelock"));
            }
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ Phase & Pending Intent

/// Lifecycle phase of a NOID <-> Solana atomic swap.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SolPhase {
    Created,
    NoidFunded,
    SolLocked,
    SolClaimed,
    Settled,
    Refunded,
    Aborted,
    Lost,
}

impl SolPhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            SolPhase::Created => "created",
            SolPhase::NoidFunded => "noid_funded",
            SolPhase::SolLocked => "sol_locked",
            SolPhase::SolClaimed => "sol_claimed",
            SolPhase::Settled => "settled",
            SolPhase::Refunded => "refunded",
            SolPhase::Aborted => "aborted",
            SolPhase::Lost => "lost",
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            SolPhase::Settled | SolPhase::Refunded | SolPhase::Aborted | SolPhase::Lost
        )
    }
}

impl fmt::Display for SolPhase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Persisted Solana-side pending spending intent (written before broadcast to prevent double-spend).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SolPendingIntent {
    /// One of `"lock_sol"`, `"reveal_sol"`, `"refund_sol"`, `"close_sol"`.
    pub kind: String,
    pub lock_id_hex: String,
    pub escrow_pda: String,
    pub timelock: i64,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tx_signature: Option<String>,
}

impl SolPendingIntent {
    pub fn validate(&self) -> Result<(), SwapFileError> {
        if !SOL_INTENT_KINDS.contains(&self.kind.as_str()) {
            return Err(SwapFileError::Invalid(format!(
                "unknown Solana pending intent kind {:?} (expected one of {SOL_INTENT_KINDS:?})",
                self.kind
            )));
        }
        parse_hex32(&self.lock_id_hex)
            .map_err(|e| SwapFileError::Invalid(format!("pending_intent.lock_id_hex: {e}")))?;
        if self.escrow_pda.trim() != self.escrow_pda {
            return Err(SwapFileError::Invalid(
                "pending_intent.escrow_pda must not have leading or trailing whitespace".into(),
            ));
        }
        decode_base58_32(&self.escrow_pda)
            .map_err(|_| SwapFileError::Invalid("pending_intent.escrow_pda: invalid Base58".into()))?;
        if self.timelock <= 0 {
            return Err(SwapFileError::Invalid(
                "pending_intent.timelock must be positive".into(),
            ));
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ Persisted Swap File

/// Persisted engine verdict from the latest `sol tick --write` evaluation.
/// Never included in `SolSwapPublic::digest()` and backwards-compatible with v0.8.1 swap files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SolLastVerdict {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub blockers: Vec<String>,
    pub noid_tip: u64,
    pub checked_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sol_time: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_timelock: Option<i64>,
}

/// Allowed lowercase snake_case `SolLastVerdict.action` kinds.
pub const SOL_VERDICT_ACTIONS: [&str; 11] = [
    "wait",
    "fund_noid",
    "lock_sol",
    "reveal_sol",
    "claim_noid",
    "refund_sol",
    "refund_noid",
    "close_sol",
    "done",
    "abort",
    "lost",
];

impl SolLastVerdict {
    pub fn validate(&self) -> Result<(), SwapFileError> {
        if !SOL_VERDICT_ACTIONS.contains(&self.action.as_str()) {
            return Err(SwapFileError::Invalid(format!(
                "unknown last_verdict.action {:?} (expected one of {SOL_VERDICT_ACTIONS:?})",
                self.action
            )));
        }
        Ok(())
    }
}

/// Persisted Solana atomic-swap file (`version = 1`, `chain = "solana"`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SolSwapFile {
    pub version: u32,
    pub chain: String,
    pub role: Role,
    pub phase: SolPhase,
    pub public: SolSwapPublic,
    /// Alice's claim secret sealed under [`AAD_LABEL_SOL_CLAIM_SECRET`] bound to `public.digest()`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_secret: Option<EncryptedSecret>,
    /// Bob's learned 32-byte secret (64 lowercase hex), recorded only once verified against `addr_raw`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revealed_secret_hex: Option<String>,
    /// Optional throwaway Solana Ed25519 swap key for this role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sol_key: Option<SolKeyRecord>,
    /// Alice's optional managed Parano1d swap wallet sealed under [`AAD_LABEL_SOL_WALLET`]
    /// bound to `public.digest()`, `address`, and `payout`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<WalletRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_lock_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_timelock: Option<i64>,
    /// Canonical Base58 `escrow_pda` recorded when the Solana escrow is observed (`CRITICAL-2`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_escrow_pda: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_intent: Option<SolPendingIntent>,
    /// Parano1d tip height when the funded NOID instance was first observed (for 18-block finality).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_funded_at_height: Option<u64>,
    /// `(slot_index, creation_id)` of the observed funded NOID instance (`CRITICAL-3`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_funded_slot: Option<(u32, u64)>,
    /// `true` only once 18 full Parano1d blocks confirmed on the same `noid_funded_slot` (`CRITICAL-3`/`CRITICAL-4`).
    #[serde(default)]
    pub noid_funded_final: bool,
    /// First Parano1d height at which the funded NOID contract instance was observed closed
    /// (18-block finality gate before terminal `Settled`/`Refunded`/`Lost`; cleared on reorg).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_closed_at_height: Option<u64>,
    /// Bob's passed client-R self-test record (`MEDIUM-8`, required before `LockSol` on Mainnet/Devnet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_r_selftest: Option<ClientRSelfTest>,
    /// Last engine verdict recorded by `sol tick --write` (gates UI/Autopilot Lock actions).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_verdict: Option<SolLastVerdict>,
    pub created_at: u64,
}

impl SolSwapFile {
    /// Create Alice's Solana swap file with her claim secret encrypted at rest.
    pub fn new_alice(
        public: SolSwapPublic,
        secret: &Secret,
        pass: &Passphrase,
        kdf: &KdfParams,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        public.verify_terms()?;
        if let Some(tl) = public.sol.timelock {
            let now_i64 = i64::try_from(now)
                .map_err(|_| SwapFileError::Invalid("now timestamp overflows i64".into()))?;
            public
                .sol
                .profile
                .gates()
                .check_i1(public.deadline_height, public.h_create, tl, now_i64)
                .map_err(|e| {
                    SwapFileError::Invalid(format!(
                        "refusing unsafe Solana refund timelock {tl}: {e}"
                    ))
                })?;
        }
        if secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        let derived = sol_poseidon2b::addr_raw(secret.bytes());
        if !ct_eq32(&derived, &public.hashlock) {
            return Err(SwapFileError::SecretMismatch);
        }
        let sealed = EncryptedSecret::seal_labeled(
            secret,
            pass,
            kdf,
            public.digest(),
            AAD_LABEL_SOL_CLAIM_SECRET,
            &[],
        )?;
        Ok(Self {
            version: SOL_SWAPFILE_VERSION,
            chain: SOL_SWAPFILE_CHAIN.to_string(),
            role: Role::Alice,
            phase: SolPhase::Created,
            public,
            sealed_secret: Some(sealed),
            revealed_secret_hex: None,
            sol_key: None,
            wallet: None,
            observed_lock_id: None,
            observed_timelock: None,
            observed_escrow_pda: None,
            pending_intent: None,
            noid_funded_at_height: None,
            noid_funded_slot: None,
            noid_funded_final: false,
            noid_closed_at_height: None,
            client_r_selftest: None,
            last_verdict: None,
            created_at: now,
        })
    }

    /// Create Bob's Solana swap file after verifying Alice's bundle.
    pub fn new_bob(
        public: SolSwapPublic,
        expected: Option<&SolBobTerms>,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        Self::new_bob_with_boundaries(public, expected, now, params::AUTH_BOUNDARIES)
    }

    /// Testable variant of [`Self::new_bob`] accepting an explicit owner-authorization
    /// boundary list for `(I5)` creation gating on Bob's bundle import.
    pub fn new_bob_with_boundaries(
        public: SolSwapPublic,
        expected: Option<&SolBobTerms>,
        now: u64,
        boundaries: &[u64],
    ) -> Result<Self, SwapFileError> {
        public.verify_for_bob(expected)?;
        if let Some(tl) = public.sol.timelock {
            let now_i64 = i64::try_from(now)
                .map_err(|_| SwapFileError::Invalid("now timestamp overflows i64".into()))?;
            public
                .sol
                .profile
                .gates()
                .check_i1(public.deadline_height, public.h_create, tl, now_i64)
                .map_err(|e| {
                    SwapFileError::Invalid(format!(
                        "refusing unsafe Solana bundle refund timelock {tl}: {e}"
                    ))
                })?;
        }
        public
            .sol
            .profile
            .gates()
            .check_i5_create_with_boundaries(public.h_create, public.deadline_height, boundaries)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        Ok(Self {
            version: SOL_SWAPFILE_VERSION,
            chain: SOL_SWAPFILE_CHAIN.to_string(),
            role: Role::Bob,
            phase: SolPhase::Created,
            public,
            sealed_secret: None,
            revealed_secret_hex: None,
            sol_key: None,
            wallet: None,
            observed_lock_id: None,
            observed_timelock: None,
            observed_escrow_pda: None,
            pending_intent: None,
            noid_funded_at_height: None,
            noid_funded_slot: None,
            noid_funded_final: false,
            noid_closed_at_height: None,
            client_r_selftest: None,
            last_verdict: None,
            created_at: now,
        })
    }

    /// This role's expected Solana party pubkey Base58 (`alice_receiver` for Alice, `bob_sender` for Bob).
    pub fn role_sol_pubkey_b58(&self) -> &str {
        match self.role {
            Role::Alice => &self.public.sol.alice_receiver,
            Role::Bob => &self.public.sol.bob_sender,
        }
    }

    /// Decrypt Alice's claim secret and re-verify `sol_poseidon2b::addr_raw(secret) == hashlock`.
    pub fn decrypt_secret(&self, pass: &Passphrase) -> Result<Secret, SwapFileError> {
        let sealed = self.sealed_secret.as_ref().ok_or(SwapFileError::NoSecret)?;
        let secret = sealed.open_labeled(
            pass,
            self.public.digest(),
            AAD_LABEL_SOL_CLAIM_SECRET,
            &[],
        )?;
        if !ct_eq32(&sol_poseidon2b::addr_raw(secret.bytes()), &self.public.hashlock) {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(secret)
    }

    /// Seal a throwaway Solana Ed25519 swap key into this swap file (bound to `public.digest()`).
    /// Refuses to overwrite an already-attached Solana key (`MEDIUM-3`).
    pub fn attach_sol_key(
        &mut self,
        key: &SolKey,
        pass: &Passphrase,
        kdf: &KdfParams,
    ) -> Result<(), SwapFileError> {
        if self.sol_key.is_some() {
            return Err(SwapFileError::Invalid(
                "this swap file already has a sealed Solana key; refusing to overwrite".into(),
            ));
        }
        if key.pubkey_b58() != self.role_sol_pubkey_b58() {
            return Err(SwapFileError::Invalid(format!(
                "Solana key pubkey {} does not match this role's pubkey {}",
                key.pubkey_b58(),
                self.role_sol_pubkey_b58()
            )));
        }
        // Alice's Solana swap key seed must NEVER equal her swap claim secret or NOID swap wallet secret!
        if self.role == Role::Alice && self.sealed_secret.is_some() {
            let claim = self.decrypt_secret(pass)?;
            if ct_eq32(claim.bytes(), key.secret().bytes()) {
                return Err(SwapFileError::Invalid(
                    "Solana swap key seed must not equal Alice's swap claim secret".into(),
                ));
            }
        }
        if self.role == Role::Alice && self.wallet.is_some() {
            let noid_wallet = self.decrypt_noid_wallet(pass)?;
            if ct_eq32(noid_wallet.master().bytes(), key.secret().bytes()) {
                return Err(SwapFileError::Invalid(
                    "Solana swap key seed must not equal Alice's Parano1d swap wallet secret".into(),
                ));
            }
        }
        let rec = SolKeyRecord::seal(key, pass, kdf, self.public.digest())
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        self.sol_key = Some(rec);
        Ok(())
    }

    /// Decrypt this role's sealed Solana Ed25519 swap key.
    pub fn decrypt_sol_key(&self, pass: &Passphrase) -> Result<SolKey, SwapFileError> {
        let rec = self
            .sol_key
            .as_ref()
            .ok_or_else(|| SwapFileError::Invalid("this swap file has no sealed Solana key".into()))?;
        let key = rec
            .open(pass, self.public.digest())
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        if key.pubkey_b58() != self.role_sol_pubkey_b58() {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(key)
    }

    /// Seal Alice's managed Parano1d swap wallet into this Solana swap file under
    /// [`AAD_LABEL_SOL_WALLET`], bound to `public.digest()`, `wallet.address`, and `payout`.
    /// Refuses Bob role, refuses overwriting an existing wallet, refuses public test vectors,
    /// verifies `wallet_secret != claim_secret` (and `!= sol_key` if attached) in constant time,
    /// verifies `wallet.address == public.alice_noid`, and validates a distinct bech32m `payout`.
    pub fn attach_noid_wallet(
        &mut self,
        key: &WalletKey,
        payout: &str,
        pass: &Passphrase,
        kdf: &KdfParams,
    ) -> Result<(), SwapFileError> {
        if self.role != Role::Alice {
            return Err(SwapFileError::Invalid(
                "a Parano1d swap wallet belongs in Alice's Solana swap file only".into(),
            ));
        }
        if self.wallet.is_some() {
            return Err(SwapFileError::Invalid(
                "this Solana swap file already has a sealed Parano1d swap wallet; refusing to overwrite"
                    .into(),
            ));
        }
        if key.master().is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        let claim = self.decrypt_secret(pass)?;
        if ct_eq32(claim.bytes(), key.master().bytes()) {
            return Err(SwapFileError::Invalid(
                "Parano1d swap wallet secret must not equal Alice's swap claim secret".into(),
            ));
        }
        if self.sol_key.is_some() {
            let sol_key = self.decrypt_sol_key(pass)?;
            if ct_eq32(sol_key.secret().bytes(), key.master().bytes()) {
                return Err(SwapFileError::Invalid(
                    "Parano1d swap wallet secret must not equal Alice's Solana swap key seed".into(),
                ));
            }
        }
        let addr = key.address();
        if addr.to_bech32() != self.public.alice_noid {
            return Err(SwapFileError::Invalid(format!(
                "Parano1d swap wallet address {} does not match swap alice_noid {}",
                addr.to_bech32(),
                self.public.alice_noid
            )));
        }
        if payout.trim() != payout {
            return Err(SwapFileError::Invalid(
                "wallet payout address must not have leading or trailing whitespace".into(),
            ));
        }
        let payout_addr = Address::parse(payout)
            .map_err(|e| SwapFileError::Invalid(format!("wallet payout address: {e}")))?;
        let payout_bech = payout_addr.to_bech32();
        if payout_addr == addr {
            return Err(SwapFileError::Invalid(
                "wallet payout address must differ from the swap wallet address".into(),
            ));
        }
        if payout_bech == self.public.bob_noid {
            return Err(SwapFileError::Invalid(
                "wallet payout address must not equal bob_noid".into(),
            ));
        }
        if payout_bech == self.public.contract_root {
            return Err(SwapFileError::Invalid(
                "wallet payout address must not equal contract_root".into(),
            ));
        }
        if payout_bech == self.public.claim_authority {
            return Err(SwapFileError::Invalid(
                "wallet payout address must not equal claim_authority".into(),
            ));
        }
        let rec = WalletRecord::seal_with_label(
            AAD_LABEL_SOL_WALLET,
            key.master(),
            &addr,
            Some(&payout_addr),
            pass,
            kdf,
            self.public.digest(),
        )?;
        self.wallet = Some(rec);
        self.validate()
    }

    /// Decrypt Alice's sealed Parano1d swap wallet strictly under [`AAD_LABEL_SOL_WALLET`]
    /// and `self.public.digest()`.
    pub fn decrypt_noid_wallet(&self, pass: &Passphrase) -> Result<WalletKey, SwapFileError> {
        if self.role != Role::Alice {
            return Err(SwapFileError::Invalid(
                "a Parano1d swap wallet belongs in Alice's Solana swap file only".into(),
            ));
        }
        let w = self.wallet.as_ref().ok_or_else(|| {
            SwapFileError::Invalid(
                "this Solana swap file has no sealed Parano1d swap wallet".into(),
            )
        })?;
        let m = w.open_with_label(AAD_LABEL_SOL_WALLET, pass, self.public.digest())?;
        if m.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        let key = WalletKey::from_secret(m);
        let derived = key.address().to_bech32();
        if derived != self.public.alice_noid || derived != w.address {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(key)
    }

    /// Record a revealed 32-byte Parano1d spend secret once verified against `sol_poseidon2b::addr_raw`.
    pub fn record_revealed_secret(&mut self, secret: &[u8; 32]) -> Result<(), SwapFileError> {
        if !ct_eq32(&sol_poseidon2b::addr_raw(secret), &self.public.hashlock) {
            return Err(SwapFileError::SecretMismatch);
        }
        if let Some(ref mut prev) = self.revealed_secret_hex {
            use zeroize::Zeroize as _;
            prev.zeroize();
        }
        self.revealed_secret_hex = Some(hex::encode(secret));
        Ok(())
    }

    /// Parse and re-verify `revealed_secret_hex` if present.
    pub fn verified_revealed_secret(&self) -> Result<Option<[u8; 32]>, SwapFileError> {
        let Some(hex_str) = &self.revealed_secret_hex else {
            return Ok(None);
        };
        let bytes = parse_hex32(hex_str)
            .map_err(|e| SwapFileError::Invalid(format!("revealed_secret_hex: {e}")))?;
        if !ct_eq32(&sol_poseidon2b::addr_raw(&bytes), &self.public.hashlock) {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(Some(bytes))
    }

    /// Record a passed client-R self-test on Bob's Solana swap file (`MEDIUM-8`).
    pub fn record_client_r_selftest(&mut self, record: ClientRSelfTest) -> Result<(), SwapFileError> {
        if self.role != Role::Bob {
            return Err(SwapFileError::Invalid(
                "client_r_selftest is only recorded on Bob's Solana swap file".into(),
            ));
        }
        if record.lock_word != hex::encode(self.public.hashlock) {
            return Err(SwapFileError::Invalid(
                "client_r_selftest lock_word does not match this swap's hashlock".into(),
            ));
        }
        if record.contract_version != self.public.contract_version.number() {
            return Err(SwapFileError::Invalid(format!(
                "client_r_selftest contract_version {} != {}",
                record.contract_version,
                self.public.contract_version.number()
            )));
        }
        if record.build_id != crate::build_id() {
            return Err(SwapFileError::Invalid(format!(
                "client_r_selftest build_id {:?} != running build {:?}",
                record.build_id,
                crate::build_id()
            )));
        }
        self.client_r_selftest = Some(record);
        Ok(())
    }

    /// Clear any recorded client-R self-test; returns `true` if one was removed.
    pub fn clear_client_r_selftest(&mut self) -> bool {
        self.client_r_selftest.take().is_some()
    }

    /// Validate a pending intent against this swap file's role, phase, terms, `compute_lock_id`,
    /// canonical `escrow_pda`, and observed lock state (`HIGH-9`).
    fn validate_pending_intent(&self, intent: &SolPendingIntent) -> Result<(), SwapFileError> {
        intent.validate()?;

        // Role vs kind enforcement.
        let role_ok = match self.role {
            Role::Alice => intent.kind == "reveal_sol",
            Role::Bob => matches!(intent.kind.as_str(), "lock_sol" | "refund_sol" | "close_sol"),
        };
        if !role_ok {
            return Err(SwapFileError::Invalid(format!(
                "role {} cannot hold Solana pending intent kind {:?}",
                self.role, intent.kind
            )));
        }

        // Phase enforcement.
        match intent.kind.as_str() {
            "lock_sol" => {
                if self.phase.is_terminal()
                    || matches!(self.phase, SolPhase::SolLocked | SolPhase::SolClaimed)
                {
                    return Err(SwapFileError::Invalid(format!(
                        "refusing lock_sol pending intent in phase {}",
                        self.phase
                    )));
                }
            }
            "reveal_sol" => {
                if self.phase.is_terminal() || self.phase == SolPhase::SolClaimed {
                    return Err(SwapFileError::Invalid(format!(
                        "refusing reveal_sol pending intent in phase {}",
                        self.phase
                    )));
                }
            }
            "refund_sol" => {
                if self.phase.is_terminal() || self.phase == SolPhase::SolClaimed {
                    return Err(SwapFileError::Invalid(format!(
                        "refusing refund_sol pending intent in phase {}",
                        self.phase
                    )));
                }
            }
            "close_sol" => {
                if !matches!(
                    self.phase,
                    SolPhase::SolClaimed | SolPhase::Settled | SolPhase::Refunded | SolPhase::Lost
                ) {
                    return Err(SwapFileError::Invalid(format!(
                        "refusing close_sol pending intent in phase {} (only allowed in sol_claimed, settled, refunded, or lost)",
                        self.phase
                    )));
                }
            }
            _ => unreachable!("checked by intent.validate()"),
        }

        // Timelock consistency against agreed public timelock and observed timelock.
        if let Some(agreed_tl) = self.public.sol.timelock {
            if intent.timelock != agreed_tl {
                return Err(SwapFileError::Invalid(format!(
                    "pending_intent.timelock {} != agreed sol.timelock {agreed_tl}",
                    intent.timelock
                )));
            }
        }
        if let Some(obs_tl) = self.observed_timelock {
            if intent.timelock != obs_tl {
                return Err(SwapFileError::Invalid(format!(
                    "pending_intent.timelock {} != observed_timelock {obs_tl}",
                    intent.timelock
                )));
            }
        }

        // Recompute expected `lock_id` and canonical `escrow_pda`.
        let program_id = decode_base58_32(&self.public.sol.program_id)
            .map_err(|_| SwapFileError::Invalid("sol.program_id: invalid Base58".into()))?;
        let mint = decode_base58_32(&self.public.sol.mint)
            .map_err(|_| SwapFileError::Invalid("sol.mint: invalid Base58".into()))?;
        let alice_receiver = decode_base58_32(&self.public.sol.alice_receiver)
            .map_err(|_| SwapFileError::Invalid("sol.alice_receiver: invalid Base58".into()))?;
        let bob_sender = decode_base58_32(&self.public.sol.bob_sender)
            .map_err(|_| SwapFileError::Invalid("sol.bob_sender: invalid Base58".into()))?;

        let expected_lock_id = compute_lock_id(
            &bob_sender,
            &alice_receiver,
            &mint,
            self.public.sol.amount_units,
            &self.public.hashlock,
            intent.timelock,
        );
        let actual_lock_id = parse_hex32(&intent.lock_id_hex)
            .map_err(|e| SwapFileError::Invalid(format!("pending_intent.lock_id_hex: {e}")))?;
        if !ct_eq32(&actual_lock_id, &expected_lock_id) {
            return Err(SwapFileError::Invalid(format!(
                "pending_intent.lock_id_hex {} does not match compute_lock_id(...) {}",
                intent.lock_id_hex,
                hex::encode(expected_lock_id)
            )));
        }

        let (expected_pda, _) =
            find_program_address(&[ESCROW_PDA_SEED, &expected_lock_id], &program_id)
                .ok_or_else(|| SwapFileError::Invalid("failed to derive canonical escrow_pda".into()))?;
        let actual_pda = decode_base58_32(&intent.escrow_pda)
            .map_err(|_| SwapFileError::Invalid("pending_intent.escrow_pda: invalid Base58".into()))?;
        if !ct_eq32(&actual_pda, &expected_pda) {
            return Err(SwapFileError::Invalid(format!(
                "pending_intent.escrow_pda {} does not match canonical PDA {}",
                intent.escrow_pda,
                encode_base58_32(&expected_pda)
            )));
        }

        if let Some(obs_lid) = &self.observed_lock_id {
            let obs_bytes = parse_hex32(obs_lid)
                .map_err(|e| SwapFileError::Invalid(format!("observed_lock_id: {e}")))?;
            if !ct_eq32(&obs_bytes, &expected_lock_id) {
                return Err(SwapFileError::Invalid(
                    "pending_intent.lock_id_hex disagrees with observed_lock_id".into(),
                ));
            }
        }
        if let Some(obs_pda) = &self.observed_escrow_pda {
            let obs_pda_bytes = decode_base58_32(obs_pda)
                .map_err(|_| SwapFileError::Invalid("observed_escrow_pda: invalid Base58".into()))?;
            if !ct_eq32(&obs_pda_bytes, &expected_pda) {
                return Err(SwapFileError::Invalid(
                    "pending_intent.escrow_pda disagrees with observed_escrow_pda".into(),
                ));
            }
        }

        Ok(())
    }

    /// Validate and store a pending Solana spending intent (`HIGH-9`).
    /// Refuses overwriting an existing `pending_intent`, refuses terminal phases (except `close_sol`
    /// rent-reclaim on `Settled`/`Refunded`), and refuses `lock_sol` once any lock has been observed.
    pub fn set_pending_intent(&mut self, intent: SolPendingIntent) -> Result<(), SwapFileError> {
        if let Some(existing) = &self.pending_intent {
            return Err(SwapFileError::Invalid(format!(
                "a pending Solana intent ({:?}) is already recorded; wait for chain confirmation or clear it explicitly before setting another",
                existing.kind
            )));
        }
        if intent.kind == "lock_sol"
            && (self.observed_lock_id.is_some()
                || self.observed_timelock.is_some()
                || self.observed_escrow_pda.is_some())
        {
            return Err(SwapFileError::Invalid(
                "refusing lock_sol intent: a Solana escrow lock has already been observed for this swap".into(),
            ));
        }
        self.validate_pending_intent(&intent)?;
        self.pending_intent = Some(intent);
        Ok(())
    }

    /// Clear any pending Solana spending intent.
    pub fn clear_pending_intent(&mut self) {
        self.pending_intent = None;
    }

    /// Validate all structural, role, and cryptographic invariants of this file.
    pub fn validate(&self) -> Result<(), SwapFileError> {
        if self.version != SOL_SWAPFILE_VERSION {
            return Err(SwapFileError::Version(self.version));
        }
        if self.chain != SOL_SWAPFILE_CHAIN {
            return Err(SwapFileError::Invalid(format!(
                "expected chain {:?}, got {:?}",
                SOL_SWAPFILE_CHAIN, self.chain
            )));
        }
        match (self.role, &self.sealed_secret) {
            (Role::Alice, Some(sealed)) => sealed.kdf.check_bounds()?,
            (Role::Alice, None) => {
                return Err(SwapFileError::Invalid(
                    "Alice's Solana swap file must contain sealed_secret".into(),
                ));
            }
            (Role::Bob, Some(_)) => {
                return Err(SwapFileError::Invalid(
                    "Bob's Solana swap file must not contain sealed_secret".into(),
                ));
            }
            (Role::Bob, None) => {}
        }
        self.public.verify_terms()?;

        if self.client_r_selftest.is_some() && self.role != Role::Bob {
            return Err(SwapFileError::Invalid(
                "client_r_selftest is only valid on Bob's Solana swap file".into(),
            ));
        }

        if let Some(rec) = &self.sol_key {
            rec.sealed.kdf.check_bounds()?;
            rec.pubkey_bytes()
                .map_err(|e| SwapFileError::Invalid(format!("sol_key: {e}")))?;
            if rec.pubkey != self.role_sol_pubkey_b58() {
                return Err(SwapFileError::Invalid(format!(
                    "sol_key pubkey {} does not match role pubkey {}",
                    rec.pubkey,
                    self.role_sol_pubkey_b58()
                )));
            }
        }
        if let Some(w) = &self.wallet {
            if self.role != Role::Alice {
                return Err(SwapFileError::Invalid(
                    "a Parano1d swap wallet belongs in Alice's Solana swap file only".into(),
                ));
            }
            w.secret.kdf.check_bounds()?;
            if w.secret.sealed_to != self.public.digest() {
                return Err(SwapFileError::PublicSectionModified);
            }
            if w.address.trim() != w.address {
                return Err(SwapFileError::Invalid(
                    "wallet.address must not have leading or trailing whitespace".into(),
                ));
            }
            let w_addr = Address::parse(&w.address)
                .map_err(|e| SwapFileError::Invalid(format!("wallet.address: {e}")))?;
            if w.address != self.public.alice_noid || w_addr.to_bech32() != self.public.alice_noid {
                return Err(SwapFileError::Invalid(
                    "wallet.address does not match public.alice_noid".into(),
                ));
            }
            let Some(payout_str) = &w.payout else {
                return Err(SwapFileError::Invalid(
                    "wallet.payout is required for a Solana Parano1d swap wallet".into(),
                ));
            };
            if payout_str.trim() != payout_str {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must not have leading or trailing whitespace".into(),
                ));
            }
            let payout_addr = Address::parse(payout_str)
                .map_err(|e| SwapFileError::Invalid(format!("wallet.payout: {e}")))?;
            let payout_bech = payout_addr.to_bech32();
            if payout_bech != *payout_str {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must be canonical lowercase bech32m".into(),
                ));
            }
            if payout_addr == w_addr {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must differ from wallet.address".into(),
                ));
            }
            if payout_bech == self.public.bob_noid {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must not equal public.bob_noid".into(),
                ));
            }
            if payout_bech == self.public.contract_root {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must not equal public.contract_root".into(),
                ));
            }
            if payout_bech == self.public.claim_authority {
                return Err(SwapFileError::Invalid(
                    "wallet.payout must not equal public.claim_authority".into(),
                ));
            }
        }
        if self.revealed_secret_hex.is_some() {
            self.verified_revealed_secret()?;
        }

        // MEDIUM-5 & CRITICAL-2: validate observed_timelock, observed_lock_id, and observed_escrow_pda.
        let program_id = decode_base58_32(&self.public.sol.program_id)
            .map_err(|_| SwapFileError::Invalid("sol.program_id: invalid Base58".into()))?;
        let mint = decode_base58_32(&self.public.sol.mint)
            .map_err(|_| SwapFileError::Invalid("sol.mint: invalid Base58".into()))?;
        let alice_receiver = decode_base58_32(&self.public.sol.alice_receiver)
            .map_err(|_| SwapFileError::Invalid("sol.alice_receiver: invalid Base58".into()))?;
        let bob_sender = decode_base58_32(&self.public.sol.bob_sender)
            .map_err(|_| SwapFileError::Invalid("sol.bob_sender: invalid Base58".into()))?;

        if let Some(obs_tl) = self.observed_timelock {
            if obs_tl <= 0 {
                return Err(SwapFileError::Invalid(
                    "observed_timelock must be positive".into(),
                ));
            }
            if let Some(agreed_tl) = self.public.sol.timelock {
                if obs_tl != agreed_tl {
                    return Err(SwapFileError::Invalid(format!(
                        "observed_timelock {obs_tl} != agreed sol.timelock {agreed_tl}"
                    )));
                }
            }
        }

        let effective_tl = self.observed_timelock.or(self.public.sol.timelock);
        let parsed_obs_lid = match &self.observed_lock_id {
            Some(hex_str) => {
                let lid = parse_hex32(hex_str)
                    .map_err(|e| SwapFileError::Invalid(format!("observed_lock_id: {e}")))?;
                if let Some(tl) = effective_tl {
                    let expected_lid = compute_lock_id(
                        &bob_sender,
                        &alice_receiver,
                        &mint,
                        self.public.sol.amount_units,
                        &self.public.hashlock,
                        tl,
                    );
                    if !ct_eq32(&lid, &expected_lid) {
                        return Err(SwapFileError::Invalid(
                            "observed_lock_id does not match compute_lock_id(swap terms, timelock)"
                                .into(),
                        ));
                    }
                }
                Some(lid)
            }
            None => None,
        };

        if let Some(pda_str) = &self.observed_escrow_pda {
            if pda_str.trim() != pda_str {
                return Err(SwapFileError::Invalid(
                    "observed_escrow_pda must not have leading or trailing whitespace".into(),
                ));
            }
            let pda = decode_base58_32(pda_str)
                .map_err(|_| SwapFileError::Invalid("observed_escrow_pda: invalid Base58".into()))?;
            if let Some(lid) = parsed_obs_lid {
                let (expected_pda, _) =
                    find_program_address(&[ESCROW_PDA_SEED, &lid], &program_id).ok_or_else(
                        || SwapFileError::Invalid("failed to derive canonical escrow_pda".into()),
                    )?;
                if !ct_eq32(&pda, &expected_pda) {
                    return Err(SwapFileError::Invalid(format!(
                        "observed_escrow_pda {} does not match canonical PDA {}",
                        pda_str,
                        encode_base58_32(&expected_pda)
                    )));
                }
            }
        }

        if let Some(intent) = &self.pending_intent {
            self.validate_pending_intent(intent)?;
        }
        if let Some(verdict) = &self.last_verdict {
            verdict.validate()?;
        }
        Ok(())
    }

    /// Atomically replace `path` with mode `0600` on Unix + fsync + dir sync.
    pub fn save(&self, path: &Path) -> Result<(), SwapFileError> {
        self.validate()?;
        let bytes = zeroize::Zeroizing::new(
            serde_json::to_vec_pretty(self).map_err(|e| SwapFileError::Json(e.to_string()))?,
        );
        atomic_write(path, &bytes)
    }

    /// Atomically write a NEW file with mode `0600` on Unix (never overwrites).
    pub fn save_new(&self, path: &Path) -> Result<(), SwapFileError> {
        self.validate()?;
        if path.exists() {
            return Err(SwapFileError::Io(format!(
                "{} already exists; never overwrite a Solana swap file",
                path.display()
            )));
        }
        let bytes = zeroize::Zeroizing::new(
            serde_json::to_vec_pretty(self).map_err(|e| SwapFileError::Json(e.to_string()))?,
        );
        atomic_write_new(path, &bytes)
    }

    /// Load and validate a Solana swap file from disk.
    pub fn load(path: &Path) -> Result<Self, SwapFileError> {
        let bytes = zeroize::Zeroizing::new(
            std::fs::read(path).map_err(|e| SwapFileError::Io(e.to_string()))?,
        );
        let file: Self =
            serde_json::from_slice(&bytes).map_err(|e| SwapFileError::Json(e.to_string()))?;
        file.validate()?;
        Ok(file)
    }
}

impl Drop for SolSwapFile {
    fn drop(&mut self) {
        if let Some(ref mut s) = self.revealed_secret_hex {
            use zeroize::Zeroize as _;
            s.zeroize();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::solkey::{parse_seed, pubkey_b58};

    fn test_addr(byte: u8) -> Address {
        htlc_harness::addr([byte; 32])
    }

    fn build_devnet_public(asset: SolAsset, amount_units: u64) -> (Secret, SolSwapPublic) {
        let secret = Secret::from_bytes([0x42u8; 32]);
        let prog = pubkey_b58(&[0x11u8; 32]);
        let alice_sol = pubkey_b58(&[0x22u8; 32]);
        let bob_sol = pubkey_b58(&[0x33u8; 32]);
        let alice_noid = test_addr(0xaa);
        let bob_noid = test_addr(0xbb);
        let public = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            asset,
            amount_units,
            &prog,
            &alice_sol,
            &bob_sol,
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            crate::params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        (secret, public)
    }

    #[test]
    fn alice_and_bob_swapfile_roundtrip_key_and_secret_binding() {
        let dir = tempfile::tempdir().unwrap();
        let alice_path = dir.path().join("alice.sol.swap.json");
        let bob_path = dir.path().join("bob.sol.swap.json");
        let pass = Passphrase::new("solana-swap-passphrase-123");
        let kdf = KdfParams::fast_for_tests();

        let (secret, public) = build_devnet_public(SolAsset::Usdc, 5_000_000);
        assert_eq!(public.contract_version, ContractVersion::V2);
        assert_eq!(public.hashlock, sol_poseidon2b::addr_raw(secret.bytes()));

        let mut alice = SolSwapFile::new_alice(public.clone(), &secret, &pass, &kdf, 1_700_000_000).unwrap();

        // Refuses Solana key whose seed equals claim secret!
        let bad_key = SolKey::new(secret.clone(), [0x22u8; 32]).unwrap();
        assert!(alice.attach_sol_key(&bad_key, &pass, &kdf).is_err());

        // Refuses Solana key whose pubkey belongs to Bob instead of Alice
        let wrong_pk_key = SolKey::new(parse_seed(&"55".repeat(32)).unwrap(), [0x33u8; 32]).unwrap();
        assert!(alice.attach_sol_key(&wrong_pk_key, &pass, &kdf).is_err());

        // Accepts distinct seed + Alice's pubkey
        let alice_key = SolKey::new(parse_seed(&"55".repeat(32)).unwrap(), [0x22u8; 32]).unwrap();
        alice.attach_sol_key(&alice_key, &pass, &kdf).unwrap();
        alice.save_new(&alice_path).unwrap();

        let loaded_alice = SolSwapFile::load(&alice_path).unwrap();
        assert_eq!(loaded_alice.decrypt_secret(&pass).unwrap().bytes(), secret.bytes());
        assert_eq!(
            loaded_alice.decrypt_sol_key(&pass).unwrap().secret().bytes(),
            &[0x55u8; 32]
        );

        // Bob verifies bundle + terms and records revealed secret
        let terms = SolBobTerms {
            profile: SolProfileName::SolDevnet,
            asset: SolAsset::Usdc,
            amount_units: 5_000_000,
            amount_micronoid: 10_000_000,
            program_id: public.sol.program_id.clone(),
            bob_noid: test_addr(0xbb),
            bob_sender: public.sol.bob_sender.clone(),
            alice_receiver: Some(public.sol.alice_receiver.clone()),
            timelock: None,
        };
        let mut bob = SolSwapFile::new_bob(public, Some(&terms), 1_700_000_010).unwrap();
        assert!(bob.record_revealed_secret(&[0x99u8; 32]).is_err());
        bob.record_revealed_secret(secret.bytes()).unwrap();
        bob.save_new(&bob_path).unwrap();

        let loaded_bob = SolSwapFile::load(&bob_path).unwrap();
        assert_eq!(loaded_bob.verified_revealed_secret().unwrap(), Some(*secret.bytes()));
    }

    #[test]
    fn mainnet_fails_closed_until_program_id_pinned_and_devnet_usdt_refused() {
        let secret = Secret::from_bytes([0x42u8; 32]);
        let prog = pubkey_b58(&[0x11u8; 32]);
        let alice_sol = pubkey_b58(&[0x22u8; 32]);
        let bob_sol = pubkey_b58(&[0x33u8; 32]);
        let alice_noid = test_addr(0xaa);
        let bob_noid = test_addr(0xbb);
        let h = crate::params::TRIAL_START_HEIGHT + 1_000;

        // Mainnet rejects any unpinned / wrong program ID and accepts the pinned immutable program ID
        let err = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolMainnet,
            SolAsset::Sol,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            h,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("does not match pinned Solana HTLC program ID"), "{err}");

        let pinned_mainnet = pubkey_b58(&crate::sol_params::SOL_MAINNET.pinned_program_id.unwrap());
        let ok_main = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolMainnet,
            SolAsset::Sol,
            5_000_000,
            &pinned_mainnet,
            &alice_sol,
            &bob_sol,
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            h,
        );
        assert!(ok_main.is_ok(), "pinned mainnet program must build cleanly: {:?}", ok_main.err());

        // Devnet USDT fails closed
        let err = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Usdt,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            h,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("not allowlisted"), "{err}");

        // Public test-vector secret fails closed
        let tv = Secret::from_bytes(htlc_harness::seq_bytes(0));
        assert_eq!(
            SolSwapPublic::build_alice(
                &tv,
                SolProfileName::SolDevnet,
                SolAsset::Sol,
                5_000_000,
                &prog,
                &alice_sol,
                &bob_sol,
                None,
                &alice_noid,
                &bob_noid,
                10_000_000,
                10_000,
                h,
            ),
            Err(SwapFileError::PublicTestVector)
        );
    }

    #[test]
    fn tampered_opening_or_chain_is_rejected_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tampered.sol.swap.json");
        let pass = Passphrase::new("solana-swap-passphrase-123");
        let kdf = KdfParams::fast_for_tests();
        let (secret, public) = build_devnet_public(SolAsset::Sol, 5_000_000);
        let mut alice = SolSwapFile::new_alice(public, &secret, &pass, &kdf, 1_700_000_000).unwrap();

        // Wrong chain field rejected
        alice.chain = "ethereum".into();
        let raw = serde_json::to_vec_pretty(&alice).unwrap();
        std::fs::write(&path, &raw).unwrap();
        assert!(SolSwapFile::load(&path).is_err());

        // Tampered hashlock breaks both opening match and AAD binding
        alice.chain = SOL_SWAPFILE_CHAIN.into();
        alice.public.hashlock[0] ^= 0xff;
        std::fs::write(&path, serde_json::to_vec_pretty(&alice).unwrap()).unwrap();
        assert!(SolSwapFile::load(&path).is_err());
    }

    #[test]
    fn intent_observed_fields_key_overwrite_and_whitespace_validation() {
        let pass = Passphrase::new("solana-swap-passphrase-123");
        let kdf = KdfParams::fast_for_tests();
        let (secret, public) = build_devnet_public(SolAsset::Sol, 5_000_000);
        let prog = decode_base58_32(&public.sol.program_id).unwrap();
        let alice_sol = decode_base58_32(&public.sol.alice_receiver).unwrap();
        let bob_sol = decode_base58_32(&public.sol.bob_sender).unwrap();
        let mint = decode_base58_32(&public.sol.mint).unwrap();
        let tl = 1_750_003_600i64;
        let lock_id = compute_lock_id(&bob_sol, &alice_sol, &mint, 5_000_000, &public.hashlock, tl);
        let (canonical_pda, _) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &prog).unwrap();
        let canonical_pda_b58 = pubkey_b58(&canonical_pda);

        let mut alice = SolSwapFile::new_alice(public.clone(), &secret, &pass, &kdf, 1_750_000_000).unwrap();
        let mut bob = SolSwapFile::new_bob(public.clone(), None, 1_750_000_000).unwrap();

        // MEDIUM-3: attach_sol_key refuses overwriting an already-sealed key
        let k1 = SolKey::new(parse_seed(&"55".repeat(32)).unwrap(), alice_sol).unwrap();
        let k2 = SolKey::new(parse_seed(&"66".repeat(32)).unwrap(), alice_sol).unwrap();
        alice.attach_sol_key(&k1, &pass, &kdf).unwrap();
        assert!(alice.attach_sol_key(&k2, &pass, &kdf).is_err());

        // HIGH-9: role-vs-kind enforcement
        let bad_role = SolPendingIntent {
            kind: "lock_sol".into(),
            lock_id_hex: hex::encode(lock_id),
            escrow_pda: canonical_pda_b58.clone(),
            timelock: tl,
            created_at: 1_750_000_000,
            tx_signature: None,
        };
        assert!(alice.set_pending_intent(bad_role.clone()).is_err());

        // Wrong lock_id refused
        let mut bad_lid = bad_role.clone();
        bad_lid.lock_id_hex = "aa".repeat(32);
        assert!(bob.set_pending_intent(bad_lid).is_err());

        // Non-canonical escrow_pda refused
        let mut bad_pda = bad_role.clone();
        bad_pda.escrow_pda = pubkey_b58(&[0x44u8; 32]);
        assert!(bob.set_pending_intent(bad_pda).is_err());

        // Valid lock_sol intent accepted on Bob, and second intent refuses to overwrite!
        bob.set_pending_intent(bad_role.clone()).unwrap();
        assert!(bob.set_pending_intent(bad_role.clone()).is_err());
        bob.clear_pending_intent();

        // Terminal phase refuses lock_sol / reveal_sol
        bob.phase = SolPhase::Aborted;
        assert!(bob.set_pending_intent(bad_role).is_err());

        // HIGH-1: close_sol is allowed in SolClaimed, Settled, Refunded, AND Lost,
        // while still refused in Created, NoidFunded, SolLocked, and Aborted.
        let close_intent = SolPendingIntent {
            kind: "close_sol".into(),
            lock_id_hex: hex::encode(lock_id),
            escrow_pda: canonical_pda_b58.clone(),
            timelock: tl,
            created_at: 1_750_000_000,
            tx_signature: None,
        };
        for ok_phase in [
            SolPhase::SolClaimed,
            SolPhase::Settled,
            SolPhase::Refunded,
            SolPhase::Lost,
        ] {
            let mut b = SolSwapFile::new_bob(public.clone(), None, 1_750_000_000).unwrap();
            b.phase = ok_phase;
            assert!(b.set_pending_intent(close_intent.clone()).is_ok(), "close_sol should be valid in {ok_phase}");
        }
        for bad_phase in [
            SolPhase::Created,
            SolPhase::NoidFunded,
            SolPhase::SolLocked,
            SolPhase::Aborted,
        ] {
            let mut b = SolSwapFile::new_bob(public.clone(), None, 1_750_000_000).unwrap();
            b.phase = bad_phase;
            let err = b.set_pending_intent(close_intent.clone()).unwrap_err().to_string();
            assert!(err.contains("only allowed in sol_claimed, settled, refunded, or lost"), "{err}");
        }
        alice.phase = SolPhase::Settled;
        assert!(alice
            .set_pending_intent(SolPendingIntent {
                kind: "reveal_sol".into(),
                lock_id_hex: hex::encode(lock_id),
                escrow_pda: canonical_pda_b58.clone(),
                timelock: tl,
                created_at: 1_750_000_000,
                tx_signature: None,
            })
            .is_err());

        // MEDIUM-5 / CRITICAL-2: validate() checks observed_lock_id and observed_escrow_pda
        let mut bob2 = SolSwapFile::new_bob(public.clone(), None, 1_750_000_000).unwrap();
        bob2.observed_timelock = Some(tl);
        bob2.observed_lock_id = Some(hex::encode(lock_id));
        bob2.observed_escrow_pda = Some(canonical_pda_b58);
        assert!(bob2.validate().is_ok());
        // Tampered observed_escrow_pda fails validate()
        bob2.observed_escrow_pda = Some(pubkey_b58(&[0x44u8; 32]));
        assert!(bob2.validate().is_err());
        // Tampered observed_lock_id fails validate()
        bob2.observed_lock_id = Some("bb".repeat(32));
        assert!(bob2.validate().is_err());

        // LOW-4: whitespace around Base58 pubkeys fails verify_terms()
        let mut ws_pub = public;
        ws_pub.sol.alice_receiver = format!(" {}", ws_pub.sol.alice_receiver);
        assert!(ws_pub.verify_terms().is_err());
    }

    #[test]
    fn noid_wallet_attach_decrypt_domain_separation_tamper_and_refusals() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alice-wallet.sol.json");
        let pass = Passphrase::new("solana-wallet-passphrase-999");
        let wrong_pass = Passphrase::new("wrong-passphrase-9999999");
        let kdf = KdfParams::fast_for_tests();

        let claim_secret = Secret::from_bytes([0x42u8; 32]);
        let wallet_secret = Secret::from_bytes([0x77u8; 32]);
        let wallet_key = WalletKey::from_secret(wallet_secret.clone());
        let alice_noid = wallet_key.address();
        let bob_noid = test_addr(0xbb);
        let payout_addr = test_addr(0xcc);
        let other_payout = test_addr(0xdd);
        let prog = pubkey_b58(&[0x11u8; 32]);
        let alice_sol = pubkey_b58(&[0x22u8; 32]);
        let bob_sol = pubkey_b58(&[0x33u8; 32]);

        let public = SolSwapPublic::build_alice(
            &claim_secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            crate::params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();

        // 1. Bob role refuses attach_noid_wallet and validate() refuses wallet on Bob
        let mut bob = SolSwapFile::new_bob(public.clone(), None, 1_750_000_000).unwrap();
        assert!(bob
            .attach_noid_wallet(&wallet_key, &payout_addr.to_bech32(), &pass, &kdf)
            .is_err());

        let mut alice =
            SolSwapFile::new_alice(public.clone(), &claim_secret, &pass, &kdf, 1_750_000_000)
                .unwrap();

        // 2. Public test vector wallet secret refused
        let tv_wallet = WalletKey::from_secret(Secret::from_bytes(htlc_harness::seq_bytes(0)));
        assert_eq!(
            alice.attach_noid_wallet(&tv_wallet, &payout_addr.to_bech32(), &pass, &kdf),
            Err(SwapFileError::PublicTestVector)
        );

        // 3. wallet_secret == claim_secret refused (even when alice_noid matches claim_secret's stock addr)
        let same_as_claim_wallet = WalletKey::from_secret(claim_secret.clone());
        let same_pub = SolSwapPublic::build_alice(
            &claim_secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            None,
            &same_as_claim_wallet.address(),
            &bob_noid,
            10_000_000,
            10_000,
            crate::params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        let mut same_alice =
            SolSwapFile::new_alice(same_pub, &claim_secret, &pass, &kdf, 1_750_000_000).unwrap();
        let err = same_alice
            .attach_noid_wallet(&same_as_claim_wallet, &payout_addr.to_bech32(), &pass, &kdf)
            .unwrap_err()
            .to_string();
        assert!(err.contains("claim secret"), "{err}");

        // 4. Mismatched wallet.address != public.alice_noid refused
        let wrong_wallet = WalletKey::from_secret(Secret::from_bytes([0x88u8; 32]));
        assert!(alice
            .attach_noid_wallet(&wrong_wallet, &payout_addr.to_bech32(), &pass, &kdf)
            .is_err());

        // 5. Invalid/non-distinct payouts refused (whitespace, invalid bech32m, self, bob, contract_root, claim_authority)
        for bad_payout in [
            format!(" {}", payout_addr.to_bech32()),
            "not-a-bech32m-address".to_string(),
            alice_noid.to_bech32(),
            bob_noid.to_bech32(),
            public.contract_root.clone(),
            public.claim_authority.clone(),
        ] {
            assert!(
                alice.attach_noid_wallet(&wallet_key, &bad_payout, &pass, &kdf).is_err(),
                "bad payout should be refused: {bad_payout}"
            );
        }

        // 6. Valid attach, save_new, load, decrypt roundtrip
        alice
            .attach_noid_wallet(&wallet_key, &payout_addr.to_bech32(), &pass, &kdf)
            .unwrap();

        // 7. Overwrite refused
        let err = alice
            .attach_noid_wallet(&wallet_key, &other_payout.to_bech32(), &pass, &kdf)
            .unwrap_err()
            .to_string();
        assert!(err.contains("refusing to overwrite"), "{err}");

        // 8. Cross-key check: sol_key with same 32-byte seed as wallet_secret refused
        let dup_sol_key = SolKey::new(wallet_secret.clone(), [0x22u8; 32]).unwrap();
        assert!(alice.attach_sol_key(&dup_sol_key, &pass, &kdf).is_err());

        alice.save_new(&path).unwrap();
        let loaded = SolSwapFile::load(&path).unwrap();
        let decrypted = loaded.decrypt_noid_wallet(&pass).unwrap();
        assert_eq!(decrypted.master().bytes(), wallet_secret.bytes());
        assert_eq!(decrypted.address(), alice_noid);
        assert_eq!(
            loaded.wallet.as_ref().unwrap().payout.as_deref(),
            Some(payout_addr.to_bech32().as_str())
        );

        // Wrong passphrase fails
        assert_eq!(loaded.decrypt_noid_wallet(&wrong_pass).unwrap_err(), SwapFileError::WrongPassphrase);

        // 9. Strict domain separation:
        //    - ETH `WalletRecord::open` (AAD_LABEL_WALLET) CANNOT open Solana WalletRecord
        let sol_rec = loaded.wallet.as_ref().unwrap();
        assert_eq!(
            sol_rec.open(&pass, loaded.public.digest()),
            Err(SwapFileError::WrongPassphrase)
        );
        //    - ETH `WalletRecord::seal` (AAD_LABEL_WALLET) CANNOT be opened by SolSwapFile::decrypt_noid_wallet
        let eth_rec = WalletRecord::seal(
            &wallet_secret,
            &alice_noid,
            Some(&payout_addr),
            &pass,
            &kdf,
            loaded.public.digest(),
        )
        .unwrap();
        let mut cross_file = loaded.clone();
        cross_file.wallet = Some(eth_rec);
        assert_eq!(
            cross_file.decrypt_noid_wallet(&pass).unwrap_err(),
            SwapFileError::WrongPassphrase
        );
        //    - Claim secret label CANNOT open wallet blob, and wallet label CANNOT open claim secret blob
        assert_eq!(
            sol_rec.open_with_label(AAD_LABEL_SOL_CLAIM_SECRET, &pass, loaded.public.digest()),
            Err(SwapFileError::WrongPassphrase)
        );
        assert_eq!(
            loaded
                .sealed_secret
                .as_ref()
                .unwrap()
                .open_labeled(&pass, loaded.public.digest(), AAD_LABEL_SOL_WALLET, &[]),
            Err(SwapFileError::WrongPassphrase)
        );

        // 10. AAD tamper rejection:
        //    - Modifying payout breaks AEAD tag even though the new payout passes structural validate()
        let mut tampered_payout = loaded.clone();
        tampered_payout.wallet.as_mut().unwrap().payout = Some(other_payout.to_bech32());
        assert!(tampered_payout.validate().is_ok());
        assert_eq!(
            tampered_payout.decrypt_noid_wallet(&pass).unwrap_err(),
            SwapFileError::WrongPassphrase
        );

        //    - Modifying public.contract_root breaks digest & AEAD even if sealed_to is rewritten
        let mut tampered_root = loaded.clone();
        tampered_root.public.contract_root = other_payout.to_bech32();
        assert_eq!(
            tampered_root.decrypt_noid_wallet(&pass).unwrap_err(),
            SwapFileError::PublicSectionModified
        );
        tampered_root.wallet.as_mut().unwrap().secret.sealed_to = tampered_root.public.digest();
        assert_eq!(
            tampered_root.decrypt_noid_wallet(&pass).unwrap_err(),
            SwapFileError::WrongPassphrase
        );

        //    - Modifying public.alice_noid breaks digest & AEAD
        let mut tampered_alice = loaded.clone();
        tampered_alice.public.alice_noid = other_payout.to_bech32();
        tampered_alice.wallet.as_mut().unwrap().address = other_payout.to_bech32();
        tampered_alice.wallet.as_mut().unwrap().secret.sealed_to = tampered_alice.public.digest();
        assert_eq!(
            tampered_alice.decrypt_noid_wallet(&pass).unwrap_err(),
            SwapFileError::WrongPassphrase
        );

        // 11. Bob validate() rejects a manually injected wallet record
        bob.wallet = loaded.wallet.clone();
        assert!(bob.validate().is_err());

        // 12. Missing payout on Alice wallet rejected by validate()
        let mut missing_payout = loaded;
        missing_payout.wallet.as_mut().unwrap().payout = None;
        assert!(missing_payout.validate().is_err());
    }

    #[test]
    fn v082_p0_1_refuses_unsafe_refund_window_at_import_and_roundtrips_last_verdict() {
        let secret = Secret::from_bytes([0x43u8; 32]);
        let prog = pubkey_b58(&[0x11u8; 32]);
        let alice_sol = pubkey_b58(&[0x22u8; 32]);
        let bob_sol = pubkey_b58(&[0x33u8; 32]);
        let alice_noid = test_addr(0xaa);
        let bob_noid = test_addr(0xbb);
        let now = 1_700_000_000u64;
        let pass = Passphrase::new("solana-swap-passphrase-123");
        let kdf = KdfParams::fast_for_tests();

        // 03:C-1 attack: Seller sets 30-day refund window (2_592_000 s) on Devnet/Mainnet!
        let evil_tl = (now as i64) + 30 * 86_400;
        let evil_pub = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            Some(evil_tl),
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            crate::params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        assert!(
            SolSwapFile::new_bob(evil_pub.clone(), None, now).is_err(),
            "new_bob MUST reject a 30-day refund timelock at bundle import"
        );
        assert!(
            SolSwapFile::new_alice(evil_pub, &secret, &pass, &kdf, now).is_err(),
            "new_alice MUST reject a 30-day refund timelock"
        );

        // Safe 20-minute window on Devnet is accepted!
        let safe_tl = (now as i64) + 1_200;
        let safe_pub = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &prog,
            &alice_sol,
            &bob_sol,
            Some(safe_tl),
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            crate::params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        let digest_before = safe_pub.digest();
        let mut bob = SolSwapFile::new_bob(safe_pub, None, now).unwrap();
        assert_eq!(bob.public.digest(), digest_before);

        // Backwards compatibility: v0.8.1 JSON without `last_verdict` / `noid_closed_at_height` loads cleanly.
        let raw_v081 = serde_json::to_string(&bob).unwrap();
        assert!(!raw_v081.contains("last_verdict"));
        assert!(!raw_v081.contains("noid_closed_at_height"));
        let parsed: SolSwapFile = serde_json::from_str(&raw_v081).unwrap();
        assert_eq!(parsed.last_verdict, None);
        assert_eq!(parsed.noid_closed_at_height, None);

        // Valid `last_verdict` roundtrips and does not alter `public.digest()`.
        bob.last_verdict = Some(SolLastVerdict {
            action: "lock_sol".into(),
            reason: None,
            blockers: vec![],
            noid_tip: crate::params::TRIAL_START_HEIGHT + 1_020,
            checked_at: now + 60,
            sol_time: Some((now + 60) as i64),
            recommended_timelock: Some(safe_tl),
        });
        assert!(bob.validate().is_ok());
        assert_eq!(bob.public.digest(), digest_before);
        bob.last_verdict.as_mut().unwrap().action = "not_a_real_action".into();
        assert!(bob.validate().is_err());
    }
}
