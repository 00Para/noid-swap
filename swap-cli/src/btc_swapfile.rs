//! Crash-safe persistent swap file (`BtcSwapFile`) and carrier-checked bundle for NOID <-> BTC swaps.
//!
//! Security properties:
//! - Strict `validate()` runs on creation, `load()`, and `save()`, refusing `btc-mainnet` while
//!   `BTC_MAINNET_ENABLED` activation guard (enabled in v0.6.0), verifying secp256k1 compressed pubkeys (`alice != bob`),
//!   rebuilding BOTH the Bitcoin P2WSH redeem script + BIP-173 address AND the 699-byte Parano1d
//!   `ObjectOpening` byte-for-byte, enforcing amount caps and `(I1)..(I5)` gates, and validating
//!   `pending_intent` against role and phase.
//! - `Drop` explicitly zeroizes `revealed_secret_hex` in place.
//! - `save()` / `save_new()` write atomically (`0600` on Unix + `fsync` + `sync_dir`) and refuse symlinks.
//! - `load()` refuses symlinks, non-regular files, and files exceeding `MAX_BTC_SWAP_FILE_BYTES` (1 MiB).

use std::fmt;
use std::path::Path;
use std::str::FromStr;

use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectOpening;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroize as _;

use crate::btc_params::{
    ensure_profile_enabled, BtcNetwork, BtcProfileName, BTC_MAX_LOCKTIME_HEIGHT,
    MIN_NOID_AMOUNT_MICRONOID,
};
use crate::btckey::{
    build_redeem_script, decode_redeem_script, open_btc_key_for_swap, p2wsh_address,
    parse_pubkey, pubkey_hex, seal_btc_key_for_swap, BtcKey,
};
use crate::bundle::{canonical_bytes, compute_check, BundleCheck, BundleStatus, CHECK_VERSION};
use crate::params::{self, ContractVersion};
use crate::secret::{parse_hex32, sha256, Secret, Variant};
use crate::state::Role;
use crate::swapfile::{
    atomic_write, atomic_write_new, compile_guarded, EncryptedSecret, HistoryEntry, KdfParams,
    Passphrase, SwapFileError, WalletRecord, PUBLIC_TEST_VECTOR_HASHLOCK, ZERO_VECTOR_HASHLOCK,
};
use crate::watch::hexbytes;

pub const BTC_SWAP_FILE_VERSION: u32 = 1;
pub const BTC_CHAIN_TAG: &str = "btc";
pub const MAX_BTC_SWAP_FILE_BYTES: u64 = 1024 * 1024;
const AAD_LABEL_BTC_SWAP_SECRET: &[u8] = b"noid-swap/btc-swapfile/v1/secret";

// ---------------------------------------------------------------- phases & intents

/// Phase of a NOID <-> BTC atomic swap.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BtcPhase {
    Created,
    NoidFunded,
    BtcLocked,
    BtcClaimed,
    Settled,
    Refunded,
    Aborted,
    Lost,
}

impl BtcPhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            BtcPhase::Created => "created",
            BtcPhase::NoidFunded => "noid_funded",
            BtcPhase::BtcLocked => "btc_locked",
            BtcPhase::BtcClaimed => "btc_claimed",
            BtcPhase::Settled => "settled",
            BtcPhase::Refunded => "refunded",
            BtcPhase::Aborted => "aborted",
            BtcPhase::Lost => "lost",
        }
    }

    /// True for terminal phases that never regress (`Settled | Refunded | Aborted | Lost`).
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            BtcPhase::Settled | BtcPhase::Refunded | BtcPhase::Aborted | BtcPhase::Lost
        )
    }
}

impl fmt::Display for BtcPhase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Out-of-band Bitcoin transaction intent recorded before calling `btc/scripts/live.js --send`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BtcPendingIntentKind {
    LockBtc,
    RevealBtc,
    RefundBtc,
}

impl BtcPendingIntentKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            BtcPendingIntentKind::LockBtc => "lock_btc",
            BtcPendingIntentKind::RevealBtc => "reveal_btc",
            BtcPendingIntentKind::RefundBtc => "refund_btc",
        }
    }
}

impl fmt::Display for BtcPendingIntentKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for BtcPendingIntentKind {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "lock_btc" => Ok(BtcPendingIntentKind::LockBtc),
            "reveal_btc" => Ok(BtcPendingIntentKind::RevealBtc),
            "refund_btc" => Ok(BtcPendingIntentKind::RefundBtc),
            other => Err(format!(
                "unknown BTC intent kind {other:?} (expected lock_btc, reveal_btc, or refund_btc)"
            )),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcPendingIntent {
    pub kind: BtcPendingIntentKind,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

// ---------------------------------------------------------------- public section & bundle

fn default_variant() -> Variant {
    Variant::Raw
}

/// Public parameters shared by Alice and Bob for one NOID <-> BTC swap.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcSwapPublic {
    pub profile: BtcProfileName,
    pub network: BtcNetwork,
    #[serde(default = "default_variant")]
    pub variant: Variant,
    #[serde(default)]
    pub contract_version: ContractVersion,
    /// `H = SHA-256(s)`, 32 bytes (`0x` + 64 lowercase hex in JSON).
    #[serde(with = "hexbytes")]
    pub hashlock: [u8; 32],
    /// `A = Addr(s)` (raw) or `Addr(Derive(m, 0))` (stock), Parano1d bech32.
    pub noid_claim_authority: String,
    /// Canonical 699-byte Parano1d `ObjectOpening`, lowercase hex.
    pub contract_opening_hex: String,
    /// `opening.root().to_bech32()`: Parano1d HTLC contract address.
    pub contract_root: String,
    /// Alice's Parano1d recovery authority & recipient address.
    pub alice_noid: String,
    /// Bob's Parano1d payout address (claim recipient).
    pub bob_noid: String,
    /// NOID amount funded into the Parano1d HTLC (micro-NOID).
    pub amount_micronoid: u64,
    /// Parano1d contract `max_fee` (micro-NOID).
    pub max_fee_micronoid: u64,
    /// Parano1d creation height `H_create`.
    pub h_create: u64,
    /// Parano1d deadline height `D = H_create + gates.d_offset`.
    pub deadline_height: u64,
    /// Bob's Parano1d lock-by height `D - gates.rhs_i1`.
    pub lock_by_height: u64,
    /// Bitcoin HTLC lock amount in satoshis.
    pub sats: u64,
    /// Bitcoin CLTV block height `T_b` (`1..=499_999_999`).
    pub locktime: u32,
    /// Alice's 33-byte compressed secp256k1 pubkey (66 lowercase hex chars).
    pub alice_btc_pubkey: String,
    /// Bob's 33-byte compressed secp256k1 pubkey (66 lowercase hex chars).
    pub bob_btc_pubkey: String,
    /// Canonical Bitcoin P2WSH HTLC redeem script (lowercase hex).
    pub redeem_script_hex: String,
    /// Canonical BIP-173 Bech32 P2WSH address (`bc1q` / `tb1q` / `bcrt1q`).
    pub p2wsh_address: String,
}

/// Inputs for `BtcSwapPublic::build`.
pub struct BtcSwapBuildArgs<'a> {
    pub secret: &'a Secret,
    pub profile: BtcProfileName,
    pub variant: Variant,
    pub contract_version: ContractVersion,
    pub alice_noid: &'a Address,
    pub bob_noid: &'a Address,
    pub amount_micronoid: u64,
    pub fee_estimate_1_1: u64,
    pub h_create: u64,
    pub sats: u64,
    pub locktime: u32,
    pub alice_btc_pubkey: [u8; 33],
    pub bob_btc_pubkey: [u8; 33],
}

/// Bob's off-chain agreed terms checked against Alice's bundle in `new-bob`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BtcBobTerms {
    pub profile: BtcProfileName,
    pub variant: Option<Variant>,
    pub contract_version: Option<ContractVersion>,
    pub bob_noid: Address,
    pub amount_micronoid: u64,
    pub sats: u64,
    pub locktime: u32,
    pub alice_btc_pubkey: [u8; 33],
    pub bob_btc_pubkey: [u8; 33],
}

impl BtcSwapPublic {
    /// Build and self-validate the public parameters of a new NOID <-> BTC swap.
    pub fn build(args: BtcSwapBuildArgs<'_>) -> Result<Self, SwapFileError> {
        let inv = SwapFileError::Invalid;
        ensure_profile_enabled(args.profile).map_err(|e| inv(e.to_string()))?;
        let gates = args.profile.gates();
        gates.validate().map_err(|e| inv(e.to_string()))?;
        gates
            .check_caps(args.sats, args.amount_micronoid)
            .map_err(|e| inv(e.to_string()))?;
        if args.secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        if args.locktime == 0 || args.locktime > BTC_MAX_LOCKTIME_HEIGHT {
            return Err(inv(format!(
                "invalid BTC block-height locktime {} (must be in 1..={BTC_MAX_LOCKTIME_HEIGHT})",
                args.locktime
            )));
        }

        let deadline = gates
            .alice_deadline(args.h_create)
            .map_err(|e| inv(e.to_string()))?;
        gates
            .check_i5_create(args.h_create, deadline)
            .map_err(|e| inv(e.to_string()))?;
        let max_fee = gates
            .compute_max_fee(args.contract_version, args.fee_estimate_1_1, args.amount_micronoid)
            .map_err(inv)?;

        let authority = args.secret.authority(args.variant);
        let hashlock = args.secret.hashlock();
        let opening = compile_guarded(
            args.contract_version,
            authority,
            *args.bob_noid,
            *args.alice_noid,
            deadline,
            max_fee,
        )?;
        let opening_bytes = opening
            .to_bytes()
            .map_err(|e| inv(format!("opening encode: {e:?}")))?;

        let redeem_script = build_redeem_script(
            &hashlock,
            &args.alice_btc_pubkey,
            &args.bob_btc_pubkey,
            args.locktime,
        )
        .map_err(|e| inv(e.to_string()))?;
        let addr = p2wsh_address(&redeem_script, gates.network);

        let public = Self {
            profile: args.profile,
            network: gates.network,
            variant: args.variant,
            contract_version: args.contract_version,
            hashlock,
            noid_claim_authority: authority.to_bech32(),
            contract_opening_hex: hex::encode(opening_bytes),
            contract_root: opening.root().to_bech32(),
            alice_noid: args.alice_noid.to_bech32(),
            bob_noid: args.bob_noid.to_bech32(),
            amount_micronoid: args.amount_micronoid,
            max_fee_micronoid: max_fee,
            h_create: args.h_create,
            deadline_height: deadline,
            lock_by_height: gates.bob_lock_by(deadline),
            sats: args.sats,
            locktime: args.locktime,
            alice_btc_pubkey: pubkey_hex(&args.alice_btc_pubkey),
            bob_btc_pubkey: pubkey_hex(&args.bob_btc_pubkey),
            redeem_script_hex: hex::encode(&redeem_script),
            p2wsh_address: addr,
        };
        public.validate()?;
        Ok(public)
    }

    /// Canonical SHA-256 digest of the public section (associated-data binding for sealed secrets).
    pub fn digest(&self) -> [u8; 32] {
        let val = serde_json::to_value(self).expect("BtcSwapPublic serializes");
        sha256(&canonical_bytes(&val))
    }

    pub fn opening(&self) -> Result<ObjectOpening, SwapFileError> {
        let bytes = hex::decode(&self.contract_opening_hex)
            .map_err(|e| SwapFileError::Invalid(format!("contract_opening_hex: {e}")))?;
        ObjectOpening::from_bytes(&bytes)
            .map_err(|e| SwapFileError::Invalid(format!("contract opening: {e:?}")))
    }

    pub fn authority(&self) -> Result<Address, SwapFileError> {
        Address::parse(&self.noid_claim_authority)
            .map_err(|e| SwapFileError::Invalid(format!("noid_claim_authority: {e}")))
    }

    pub fn redeem_script_bytes(&self) -> Result<Vec<u8>, SwapFileError> {
        hex::decode(&self.redeem_script_hex)
            .map_err(|e| SwapFileError::Invalid(format!("redeem_script_hex: {e}")))
    }

    pub fn alice_pubkey_bytes(&self) -> Result<[u8; 33], SwapFileError> {
        parse_pubkey(&self.alice_btc_pubkey)
            .map_err(|e| SwapFileError::Invalid(format!("alice_btc_pubkey: {e}")))
    }

    pub fn bob_pubkey_bytes(&self) -> Result<[u8; 33], SwapFileError> {
        parse_pubkey(&self.bob_btc_pubkey)
            .map_err(|e| SwapFileError::Invalid(format!("bob_btc_pubkey: {e}")))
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
        self.profile
            .gates()
            .check_i5_load_with_boundaries(self.h_create, self.deadline_height, boundaries)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))
    }

    /// Strict validation of every public field, rebuilding both the Parano1d `ObjectOpening`
    /// and the Bitcoin P2WSH redeem script + address byte-for-byte.
    pub fn validate(&self) -> Result<(), SwapFileError> {
        let inv = SwapFileError::Invalid;
        ensure_profile_enabled(self.profile).map_err(|e| inv(e.to_string()))?;
        if self.network != self.profile.network() {
            return Err(inv(format!(
                "network {} does not match profile {}",
                self.network, self.profile
            )));
        }
        let gates = self.profile.gates();
        gates.validate().map_err(|e| inv(e.to_string()))?;
        gates
            .check_caps(self.sats, self.amount_micronoid)
            .map_err(|e| inv(e.to_string()))?;

        if self.amount_micronoid < MIN_NOID_AMOUNT_MICRONOID {
            return Err(inv(format!(
                "amount_micronoid {} < minimum {MIN_NOID_AMOUNT_MICRONOID}",
                self.amount_micronoid
            )));
        }
        if self.hashlock == [0u8; 32] {
            return Err(inv("hashlock is all zero".into()));
        }
        if self.hashlock == PUBLIC_TEST_VECTOR_HASHLOCK || self.hashlock == ZERO_VECTOR_HASHLOCK {
            return Err(inv(
                "hashlock is a public test vector: its preimage is known to everyone".into(),
            ));
        }

        // Bitcoin pubkeys, locktime, redeem script, and P2WSH address
        let alice_pk = self.alice_pubkey_bytes()?;
        let bob_pk = self.bob_pubkey_bytes()?;
        if self.alice_btc_pubkey != pubkey_hex(&alice_pk)
            || self.bob_btc_pubkey != pubkey_hex(&bob_pk)
        {
            return Err(inv(
                "BTC pubkeys must be canonical lowercase 66-char hex".into(),
            ));
        }
        if alice_pk == bob_pk {
            return Err(inv("alice_btc_pubkey and bob_btc_pubkey must differ".into()));
        }
        if self.locktime == 0 || self.locktime > BTC_MAX_LOCKTIME_HEIGHT {
            return Err(inv(format!(
                "locktime {} is outside block-height range 1..={BTC_MAX_LOCKTIME_HEIGHT}",
                self.locktime
            )));
        }
        let rebuilt_script = build_redeem_script(&self.hashlock, &alice_pk, &bob_pk, self.locktime)
            .map_err(|e| inv(e.to_string()))?;
        let expected_script_hex = hex::encode(&rebuilt_script);
        if self.redeem_script_hex != expected_script_hex {
            return Err(inv(
                "redeem_script_hex does not match recomputed P2WSH HTLC script".into(),
            ));
        }
        decode_redeem_script(&rebuilt_script).map_err(|e| inv(e.to_string()))?;
        let expected_addr = p2wsh_address(&rebuilt_script, self.network);
        if self.p2wsh_address != expected_addr {
            return Err(inv(format!(
                "p2wsh_address {} does not match recomputed address {expected_addr}",
                self.p2wsh_address
            )));
        }

        // Parano1d opening rebuild & guard
        let opening = self.opening()?;
        let authority = self.authority()?;
        let alice_noid = Address::parse(&self.alice_noid)
            .map_err(|e| inv(format!("alice_noid: {e}")))?;
        let bob_noid =
            Address::parse(&self.bob_noid).map_err(|e| inv(format!("bob_noid: {e}")))?;
        if authority == alice_noid {
            return Err(inv(
                "noid_claim_authority equals alice_noid (design 6.3 item 3)".into(),
            ));
        }
        let rebuilt_opening = compile_guarded(
            self.contract_version,
            authority,
            bob_noid,
            alice_noid,
            self.deadline_height,
            self.max_fee_micronoid,
        )?;
        if rebuilt_opening != opening {
            return Err(inv(
                "contract_opening_hex does not rebuild byte-for-byte from swap parameters".into(),
            ));
        }
        htlc_harness::check_opening(&opening).map_err(|e| inv(format!("tool guard: {e}")))?;
        if opening.root().to_bech32() != self.contract_root {
            return Err(inv(
                "contract_root does not match the compiled opening".into(),
            ));
        }
        if self.h_create.checked_add(gates.d_offset) != Some(self.deadline_height) {
            return Err(inv(format!(
                "deadline_height {} != h_create {} + d_offset {}",
                self.deadline_height, self.h_create, gates.d_offset
            )));
        }
        if self.lock_by_height != gates.bob_lock_by(self.deadline_height) {
            return Err(inv(format!(
                "lock_by_height {} != D - rhs_i1 ({})",
                self.lock_by_height,
                gates.bob_lock_by(self.deadline_height)
            )));
        }
        let _ = gates
            .check_i5_load(self.h_create, self.deadline_height)
            .map_err(|e| inv(e.to_string()))?;

        // Fee cap checks
        if self.max_fee_micronoid < params::MIN_CLOSE_FEE {
            return Err(inv(format!(
                "max_fee_micronoid {} < MIN_CLOSE_FEE {}",
                self.max_fee_micronoid,
                params::MIN_CLOSE_FEE
            )));
        }
        if self.max_fee_micronoid >= self.amount_micronoid {
            return Err(inv(
                "max_fee_micronoid must be strictly less than amount_micronoid".into(),
            ));
        }
        if self.profile == BtcProfileName::BtcMainnet || self.amount_micronoid >= 5_000_000 {
            if self.max_fee_micronoid < params::F_MAX_FLOOR_MICRONOID {
                return Err(inv(format!(
                    "max_fee_micronoid {} < F_MAX_FLOOR_MICRONOID {}",
                    self.max_fee_micronoid,
                    params::F_MAX_FLOOR_MICRONOID
                )));
            }
            let hundred_fees = self
                .max_fee_micronoid
                .checked_mul(100)
                .ok_or_else(|| inv("max_fee overflow".into()))?;
            let budget = self
                .amount_micronoid
                .checked_mul(params::F_MAX_MAX_PERCENT_OF_V)
                .ok_or_else(|| inv("amount overflow".into()))?;
            if hundred_fees > budget {
                return Err(inv("max_fee_micronoid exceeds 1% of amount_micronoid".into()));
            }
        }
        Ok(())
    }

    /// Check that Alice's bundle agrees with Bob's off-chain agreed terms.
    pub fn check_bob_terms(&self, terms: &BtcBobTerms) -> Result<(), SwapFileError> {
        let bad = |what: &str| SwapFileError::Invalid(format!("bundle disagrees with your terms: {what}"));
        if self.profile != terms.profile {
            return Err(bad("profile"));
        }
        if let Some(v) = terms.variant {
            if self.variant != v {
                return Err(bad("variant"));
            }
        }
        if let Some(cv) = terms.contract_version {
            if self.contract_version != cv {
                return Err(bad("contract_version"));
            }
        }
        if self.bob_noid != terms.bob_noid.to_bech32() {
            return Err(bad("bob_noid"));
        }
        if self.amount_micronoid != terms.amount_micronoid {
            return Err(bad("amount_micronoid"));
        }
        if self.sats != terms.sats {
            return Err(bad("sats"));
        }
        if self.locktime != terms.locktime {
            return Err(bad("locktime"));
        }
        if self.alice_btc_pubkey != pubkey_hex(&terms.alice_btc_pubkey) {
            return Err(bad("alice_btc_pubkey"));
        }
        if self.bob_btc_pubkey != pubkey_hex(&terms.bob_btc_pubkey) {
            return Err(bad("bob_btc_pubkey"));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- carrier-checked BTC bundle

/// A `BtcSwapPublic` bundled with a `bundle_check` integrity digest for transport from Alice to Bob.
#[derive(Serialize)]
pub struct CheckedBtcBundle<'a> {
    #[serde(flatten)]
    public: &'a BtcSwapPublic,
    bundle_check: BundleCheck,
}

impl<'a> CheckedBtcBundle<'a> {
    pub fn new(public: &'a BtcSwapPublic) -> Result<Self, String> {
        let value = serde_json::to_value(public).map_err(|e| e.to_string())?;
        let mut check = compute_check(&value);
        check.opening_hex_len = public.contract_opening_hex.chars().count() as u64;
        Ok(Self {
            public,
            bundle_check: check,
        })
    }

    pub fn to_pretty_json(&self) -> Result<String, String> {
        serde_json::to_string_pretty(self).map_err(|e| e.to_string())
    }

    pub fn check(&self) -> &BundleCheck {
        &self.bundle_check
    }
}

/// Verify and parse a transported BTC bundle JSON string.
pub fn open_btc_bundle(text: &str, allow_unchecked: bool) -> Result<(BtcSwapPublic, BundleStatus), String> {
    let mut value: Value = serde_json::from_str(text)
        .map_err(|e| format!("BTC bundle: invalid JSON ({e})"))?;
    let Some(obj) = value.as_object_mut() else {
        return Err("BTC bundle: not a JSON object".into());
    };
    let status = match obj.remove("bundle_check") {
        None => {
            if !allow_unchecked {
                return Err("BTC bundle: missing `bundle_check` (pass --allow-unchecked-bundle to accept an unchecked bundle)".into());
            }
            BundleStatus::Unchecked
        }
        Some(raw) => {
            let claimed: BundleCheck = serde_json::from_value(raw)
                .map_err(|e| format!("BTC bundle: malformed `bundle_check`: {e}"))?;
            if claimed.v != CHECK_VERSION {
                return Err(format!(
                    "BTC bundle: unsupported `bundle_check` v {} (expected {CHECK_VERSION})",
                    claimed.v
                ));
            }
            let actual = compute_check(&value);
            let actual_open_len = value
                .get("contract_opening_hex")
                .and_then(Value::as_str)
                .map(|s| s.chars().count() as u64)
                .unwrap_or(0);
            if !claimed.sha256.eq_ignore_ascii_case(&actual.sha256)
                || claimed.opening_hex_len != actual_open_len
            {
                return Err("BTC bundle: damaged in transit (`bundle_check` mismatch)".into());
            }
            BundleStatus::Verified(actual.sha256)
        }
    };
    // Reject duplicate keys in the raw JSON before deserializing from Value.
    let _: BtcSwapPublic =
        serde_json::from_str(text).map_err(|e| format!("BTC bundle: {e}"))?;
    let public: BtcSwapPublic =
        serde_json::from_value(value).map_err(|e| format!("BTC bundle: {e}"))?;
    Ok((public, status))
}

// ---------------------------------------------------------------- persisted BtcSwapFile

/// Persisted engine verdict from the latest `btc tick --write` evaluation.
/// Never included in `BtcSwapPublic::digest()` and backwards-compatible with v0.8.1 swap files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcLastVerdict {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub blockers: Vec<String>,
    pub noid_tip: u64,
    pub checked_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub btc_tip: Option<u64>,
}

/// Allowed lowercase snake_case `BtcLastVerdict.action` kinds.
pub const BTC_VERDICT_ACTIONS: [&str; 9] = [
    "wait",
    "fund_noid",
    "lock_btc",
    "reveal_btc",
    "claim_noid",
    "refund_btc",
    "refund_noid",
    "abort",
    "done",
];

impl BtcLastVerdict {
    pub fn validate(&self) -> Result<(), SwapFileError> {
        if !BTC_VERDICT_ACTIONS.contains(&self.action.as_str()) {
            return Err(SwapFileError::Invalid(format!(
                "unknown last_verdict.action {:?} (expected one of {BTC_VERDICT_ACTIONS:?})",
                self.action
            )));
        }
        Ok(())
    }
}

/// Crash-safe persistent swap file for one party of a NOID <-> BTC atomic swap.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcSwapFile {
    pub version: u32,
    pub chain: String,
    pub role: Role,
    pub phase: BtcPhase,
    pub created_at: u64,
    pub public: BtcSwapPublic,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_secret: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_btc_key: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_funding_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_funding_vout: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revealed_secret_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_intent: Option<BtcPendingIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_funded_at_height: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_funded_slot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_funded_creation_id: Option<u64>,
    #[serde(default)]
    pub noid_funded_final: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equiv_receipt_sha256: Option<String>,
    /// Pinned RISC Zero equivalence guest image id (`EQUIV_IMAGE_ID`, 64 lowercase hex) verified for this swap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equiv_image_id: Option<String>,
    #[serde(default)]
    pub equiv_verified: bool,
    /// Logical Parano1d txid submitted by `btc claim --submit` (or on ambiguous transport error) so `NoidWatcher` tracks confirmation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_noid_txid: Option<String>,
    /// First Parano1d height at which the funded contract instance was observed closed (used to gate 18-block finality before terminal phase).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noid_closed_at_height: Option<u64>,
    /// Last engine verdict recorded by `btc tick --write` (gates UI Lock & deposit QR).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_verdict: Option<BtcLastVerdict>,
    /// Optional sealed Parano1d swap wallet (Alice recovery path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<WalletRecord>,
    #[serde(default)]
    pub history: Vec<HistoryEntry>,
}

impl Drop for BtcSwapFile {
    fn drop(&mut self) {
        if let Some(ref mut s) = self.revealed_secret_hex {
            s.zeroize();
        }
    }
}

fn is_lower_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl BtcSwapFile {
    /// Construct Alice's new `BtcSwapFile` with sealed swap secret.
    pub fn new_alice(
        public: BtcSwapPublic,
        secret: &Secret,
        pass: &Passphrase,
        kdf: &KdfParams,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        public.validate()?;
        if secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        if secret.hashlock() != public.hashlock
            || secret.authority(public.variant).to_bech32() != public.noid_claim_authority
        {
            return Err(SwapFileError::SecretMismatch);
        }
        let digest = public.digest();
        let sealed = EncryptedSecret::seal_labeled(
            secret,
            pass,
            kdf,
            digest,
            AAD_LABEL_BTC_SWAP_SECRET,
            &public.hashlock,
        )?;
        let file = Self {
            version: BTC_SWAP_FILE_VERSION,
            chain: BTC_CHAIN_TAG.into(),
            role: Role::Alice,
            phase: BtcPhase::Created,
            created_at: now,
            public,
            sealed_secret: Some(sealed),
            sealed_btc_key: None,
            observed_funding_txid: None,
            observed_funding_vout: None,
            revealed_secret_hex: None,
            pending_intent: None,
            noid_funded_at_height: None,
            noid_funded_slot: None,
            noid_funded_creation_id: None,
            noid_funded_final: false,
            equiv_receipt_sha256: None,
            equiv_image_id: None,
            equiv_verified: false,
            submitted_noid_txid: None,
            noid_closed_at_height: None,
            last_verdict: None,
            wallet: None,
            history: Vec::new(),
        };
        file.validate()?;
        Ok(file)
    }

    /// Construct Bob's new `BtcSwapFile` from Alice's verified bundle and Bob's off-chain terms.
    pub fn new_bob(
        public: BtcSwapPublic,
        terms: &BtcBobTerms,
        equiv_receipt_sha256: Option<String>,
        equiv_image_id: Option<String>,
        equiv_verified: bool,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        Self::new_bob_with_boundaries(
            public,
            terms,
            equiv_receipt_sha256,
            equiv_image_id,
            equiv_verified,
            now,
            params::AUTH_BOUNDARIES,
        )
    }

    /// Testable variant of [`Self::new_bob`] accepting an explicit owner-authorization
    /// boundary list for `(I5)` creation gating on Bob's bundle import.
    pub fn new_bob_with_boundaries(
        public: BtcSwapPublic,
        terms: &BtcBobTerms,
        equiv_receipt_sha256: Option<String>,
        equiv_image_id: Option<String>,
        equiv_verified: bool,
        now: u64,
        boundaries: &[u64],
    ) -> Result<Self, SwapFileError> {
        public.validate()?;
        public
            .profile
            .gates()
            .check_i5_create_with_boundaries(public.h_create, public.deadline_height, boundaries)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        public.check_bob_terms(terms)?;
        let file = Self {
            version: BTC_SWAP_FILE_VERSION,
            chain: BTC_CHAIN_TAG.into(),
            role: Role::Bob,
            phase: BtcPhase::Created,
            created_at: now,
            public,
            sealed_secret: None,
            sealed_btc_key: None,
            observed_funding_txid: None,
            observed_funding_vout: None,
            revealed_secret_hex: None,
            pending_intent: None,
            noid_funded_at_height: None,
            noid_funded_slot: None,
            noid_funded_creation_id: None,
            noid_funded_final: false,
            equiv_receipt_sha256,
            equiv_image_id,
            equiv_verified,
            submitted_noid_txid: None,
            noid_closed_at_height: None,
            last_verdict: None,
            wallet: None,
            history: Vec::new(),
        };
        file.validate()?;
        Ok(file)
    }

    /// This role's compressed secp256k1 pubkey in `self.public`.
    pub fn own_btc_pubkey(&self) -> Result<[u8; 33], SwapFileError> {
        match self.role {
            Role::Alice => self.public.alice_pubkey_bytes(),
            Role::Bob => self.public.bob_pubkey_bytes(),
        }
    }

    /// Seal this party's BTC signing key into the swap file (dedicated domain `AAD_LABEL_BTC_KEY`).
    pub fn attach_btc_key(
        &mut self,
        key: &BtcKey,
        pass: &Passphrase,
        kdf: &KdfParams,
    ) -> Result<(), SwapFileError> {
        if self.sealed_btc_key.is_some() {
            return Err(SwapFileError::Invalid(
                "this BTC swap file already holds a sealed BTC key".into(),
            ));
        }
        let own = self.own_btc_pubkey()?;
        if key.pubkey() != own {
            return Err(SwapFileError::Invalid(
                "BTC key pubkey does not match this role's pubkey in the swap file".into(),
            ));
        }
        if self.role == Role::Alice {
            let claim_secret = self.decrypt_secret(pass)?;
            if claim_secret.bytes() == key.secret().bytes() {
                return Err(SwapFileError::Invalid(
                    "the BTC signing key must not equal the swap claim secret".into(),
                ));
            }
        }
        let blob = seal_btc_key_for_swap(key, pass, kdf, self.public.digest())
            .map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        self.sealed_btc_key = Some(blob);
        self.validate()
    }

    /// Open this party's sealed BTC signing key.
    pub fn decrypt_btc_key(&self, pass: &Passphrase) -> Result<BtcKey, SwapFileError> {
        let blob = self
            .sealed_btc_key
            .as_ref()
            .ok_or_else(|| SwapFileError::Invalid("this BTC swap file has no sealed BTC key".into()))?;
        let own = self.own_btc_pubkey()?;
        open_btc_key_for_swap(blob, &own, pass, self.public.digest())
            .map_err(|e| SwapFileError::Invalid(e.to_string()))
    }

    /// Decrypt Alice's swap secret and verify it matches `public.hashlock` and `public.noid_claim_authority`.
    pub fn decrypt_secret(&self, pass: &Passphrase) -> Result<Secret, SwapFileError> {
        let sealed = self.sealed_secret.as_ref().ok_or(SwapFileError::NoSecret)?;
        let secret = sealed.open_labeled(
            pass,
            self.public.digest(),
            AAD_LABEL_BTC_SWAP_SECRET,
            &self.public.hashlock,
        )?;
        if secret.hashlock() != self.public.hashlock
            || secret.authority(self.public.variant).to_bech32() != self.public.noid_claim_authority
        {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(secret)
    }

    /// Attach a sealed Parano1d wallet record (Alice recovery path).
    pub fn attach_wallet(
        &mut self,
        wallet_secret: &Secret,
        payout: Option<&Address>,
        pass: &Passphrase,
        kdf: &KdfParams,
    ) -> Result<(), SwapFileError> {
        if self.role != Role::Alice {
            return Err(SwapFileError::Invalid(
                "a NOID recovery wallet belongs in Alice's BTC swap file only".into(),
            ));
        }
        let addr = wallet_secret.authority(Variant::Stock);
        if self.public.alice_noid != addr.to_bech32() {
            return Err(SwapFileError::Invalid(
                "alice_noid does not equal the recovery wallet's address".into(),
            ));
        }
        let claim = self.decrypt_secret(pass)?;
        if wallet_secret.bytes() == claim.bytes() || wallet_secret.is_public_test_vector() {
            return Err(SwapFileError::Invalid(
                "recovery wallet secret must be distinct from the swap secret".into(),
            ));
        }
        if let Some(p) = payout {
            let p_str = p.to_bech32();
            if p_str == self.public.contract_root {
                return Err(SwapFileError::Invalid(
                    "recovery payout address must not equal public.contract_root".into(),
                ));
            }
            if p_str == addr.to_bech32() {
                return Err(SwapFileError::Invalid(
                    "recovery payout address must differ from the swap wallet address (omit --payout to pay the wallet itself)"
                        .into(),
                ));
            }
        }
        let record =
            WalletRecord::seal(wallet_secret, &addr, payout, pass, kdf, self.public.digest())?;
        self.wallet = Some(record);
        self.validate()
    }

    /// Decrypt Alice's sealed Parano1d recovery wallet secret.
    pub fn decrypt_wallet(&self, pass: &Passphrase) -> Result<Secret, SwapFileError> {
        let w = self.wallet.as_ref().ok_or_else(|| {
            SwapFileError::Invalid("this BTC swap file has no sealed NOID wallet".into())
        })?;
        w.open(pass, self.public.digest())
    }

    /// Parsed revealed secret bytes if present and verified.
    pub fn revealed_secret_bytes(&self) -> Option<[u8; 32]> {
        let hex_s = self.revealed_secret_hex.as_deref()?;
        let bytes = parse_hex32(hex_s).ok()?;
        if sha256(&bytes) != self.public.hashlock {
            return None;
        }
        if Secret::from_bytes(bytes)
            .authority(self.public.variant)
            .to_bech32()
            != self.public.noid_claim_authority
        {
            return None;
        }
        Some(bytes)
    }

    /// Validate whether `kind` is legal for this file's `role` and `phase`.
    pub fn check_intent_allowed(&self, kind: BtcPendingIntentKind) -> Result<(), SwapFileError> {
        let bad = |msg: &str| SwapFileError::Invalid(msg.into());
        if self.phase.is_terminal() {
            return Err(bad("pending_intent is not allowed in terminal phases"));
        }
        match kind {
            BtcPendingIntentKind::LockBtc => {
                if self.role != Role::Bob {
                    return Err(bad("lock_btc intent is only valid for Bob"));
                }
                // HIGH-1 (T10): Never allow setting lock_btc until equiv proof is verified AND
                // Alice's Parano1d funding is observed and 18-block final!
                if !self.equiv_verified {
                    return Err(bad(
                        "lock_btc intent requires verified equivalence proof (equiv_verified = true)",
                    ));
                }
                if self.phase != BtcPhase::NoidFunded {
                    return Err(bad(
                        "lock_btc intent is only valid in phase noid_funded (after Alice's NOID funding is observed)",
                    ));
                }
                if !self.noid_funded_final {
                    return Err(bad(
                        "lock_btc intent requires Alice's NOID funding to be final (noid_funded_final = true)",
                    ));
                }
            }
            BtcPendingIntentKind::RevealBtc => {
                if self.role != Role::Alice {
                    return Err(bad("reveal_btc intent is only valid for Alice"));
                }
                if self.phase != BtcPhase::BtcLocked {
                    return Err(bad("reveal_btc intent is only valid in phase btc_locked"));
                }
            }
            BtcPendingIntentKind::RefundBtc => {
                if self.role != Role::Bob {
                    return Err(bad("refund_btc intent is only valid for Bob"));
                }
                // P1-5 (`B-H2`): Allow RefundBtc in BtcLocked OR BtcClaimed (e.g. after an evicted
                // unconfirmed Alice claim once T_b arrives and the UTXO is unspent on-chain).
                if !matches!(self.phase, BtcPhase::BtcLocked | BtcPhase::BtcClaimed) {
                    return Err(bad(
                        "refund_btc intent is only valid in phase btc_locked or btc_claimed",
                    ));
                }
            }
        }
        Ok(())
    }

    /// Validate every structural, cryptographic, profile, role, and phase invariant of this file.
    pub fn validate(&self) -> Result<(), SwapFileError> {
        let inv = SwapFileError::Invalid;
        if self.version != BTC_SWAP_FILE_VERSION {
            return Err(SwapFileError::Version(self.version));
        }
        if self.chain != BTC_CHAIN_TAG {
            return Err(inv(format!(
                "expected chain {BTC_CHAIN_TAG:?}, got {:?}",
                self.chain
            )));
        }
        self.public.validate()?;

        let digest = self.public.digest();
        match self.role {
            Role::Alice => {
                let Some(s) = &self.sealed_secret else {
                    return Err(inv("Alice's BTC swap file must carry sealed_secret".into()));
                };
                s.kdf.check_bounds()?;
                if s.sealed_to != digest {
                    return Err(SwapFileError::PublicSectionModified);
                }
            }
            Role::Bob => {
                if self.sealed_secret.is_some() {
                    return Err(inv("Bob's BTC swap file must not carry sealed_secret".into()));
                }
            }
        }

        if let Some(k) = &self.sealed_btc_key {
            k.kdf.check_bounds()?;
            if k.sealed_to != digest {
                return Err(SwapFileError::PublicSectionModified);
            }
        }

        match (&self.observed_funding_txid, self.observed_funding_vout) {
            (None, None) => {}
            (Some(txid), Some(_)) => {
                if !is_lower_hex64(txid) {
                    return Err(inv(
                        "observed_funding_txid must be 64 lowercase hex characters".into(),
                    ));
                }
            }
            _ => {
                return Err(inv(
                    "observed_funding_txid and observed_funding_vout must be set together".into(),
                ));
            }
        }

        if let Some(rev) = &self.revealed_secret_hex {
            let bytes = parse_hex32(rev)
                .map_err(|e| inv(format!("revealed_secret_hex: {e}")))?;
            if sha256(&bytes) != self.public.hashlock {
                return Err(inv(
                    "revealed_secret_hex does not hash to public.hashlock".into(),
                ));
            }
            if Secret::from_bytes(bytes)
                .authority(self.public.variant)
                .to_bech32()
                != self.public.noid_claim_authority
            {
                return Err(inv(
                    "revealed_secret_hex does not derive public.noid_claim_authority".into(),
                ));
            }
        }

        if let Some(rsha) = &self.equiv_receipt_sha256 {
            if !is_lower_hex64(rsha) {
                return Err(inv(
                    "equiv_receipt_sha256 must be 64 lowercase hex characters".into(),
                ));
            }
        }
        if let Some(img) = &self.equiv_image_id {
            if !is_lower_hex64(img) {
                return Err(inv(
                    "equiv_image_id must be 64 lowercase hex characters".into(),
                ));
            }
        }
        if self.equiv_verified && self.public.profile != BtcProfileName::BtcRegtest {
            if self.equiv_receipt_sha256.is_none() {
                return Err(inv(format!(
                    "equiv_verified=true on {} requires equiv_receipt_sha256",
                    self.public.profile
                )));
            }
            let pinned_img = hex::encode(crate::params::EQUIV_IMAGE_ID);
            if self.equiv_image_id.as_deref() != Some(pinned_img.as_str()) {
                return Err(inv(format!(
                    "equiv_verified=true on {} requires equiv_image_id matching pinned {pinned_img}",
                    self.public.profile
                )));
            }
        }

        if let Some(txid) = &self.submitted_noid_txid {
            if !is_lower_hex64(txid) {
                return Err(inv(
                    "submitted_noid_txid must be 64 lowercase hex characters".into(),
                ));
            }
        }

        if let Some(intent) = &self.pending_intent {
            self.check_intent_allowed(intent.kind)?;
        }

        if let Some(verdict) = &self.last_verdict {
            verdict.validate()?;
        }

        if let Some(w) = &self.wallet {
            if self.role != Role::Alice {
                return Err(inv("wallet record belongs in Alice's file only".into()));
            }
            w.secret.kdf.check_bounds()?;
            if w.secret.sealed_to != digest {
                return Err(SwapFileError::PublicSectionModified);
            }
            if w.address != self.public.alice_noid {
                return Err(inv(
                    "wallet address does not match public.alice_noid".into(),
                ));
            }
            if let Some(p) = &w.payout {
                if p == &self.public.contract_root || p == &w.address {
                    return Err(inv(
                        "wallet payout must not equal public.contract_root or wallet address".into(),
                    ));
                }
            }
        }
        Ok(())
    }

    /// Append a history entry.
    pub fn record_history(&mut self, event: impl Into<String>, from: BtcPhase, to: BtcPhase, now: u64) {
        self.history.push(HistoryEntry {
            at: now,
            event: event.into(),
            from: from.as_str().into(),
            to: to.as_str().into(),
        });
    }

    /// Atomically save (`0600` + `fsync` + `sync_dir`), refusing symlinks and invalid files.
    pub fn save(&self, path: &Path) -> Result<(), SwapFileError> {
        self.validate()?;
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(SwapFileError::Io(format!(
                    "{}: refusing to write through symlink",
                    path.display()
                )));
            }
        }
        let bytes =
            serde_json::to_vec_pretty(self).map_err(|e| SwapFileError::Json(e.to_string()))?;
        atomic_write(path, &bytes)
    }

    /// Atomically create a NEW swap file (`0600` + `fsync` + `sync_dir`, never overwriting).
    pub fn save_new(&self, path: &Path) -> Result<(), SwapFileError> {
        self.validate()?;
        let bytes =
            serde_json::to_vec_pretty(self).map_err(|e| SwapFileError::Json(e.to_string()))?;
        atomic_write_new(path, &bytes)
    }

    /// Load and validate a `BtcSwapFile`, refusing symlinks, non-regular files, and files > 1 MiB.
    pub fn load(path: &Path) -> Result<Self, SwapFileError> {
        use std::io::Read as _;
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| SwapFileError::Io(format!("{}: {e}", path.display())))?;
        if meta.file_type().is_symlink() {
            return Err(SwapFileError::Io(format!(
                "{}: refusing symlink",
                path.display()
            )));
        }
        if !meta.file_type().is_file() {
            return Err(SwapFileError::Io(format!(
                "{}: not a regular file",
                path.display()
            )));
        }
        if meta.len() > MAX_BTC_SWAP_FILE_BYTES {
            return Err(SwapFileError::Invalid(format!(
                "{}: exceeds maximum allowed size {MAX_BTC_SWAP_FILE_BYTES} bytes",
                path.display()
            )));
        }
        let f = std::fs::File::open(path)
            .map_err(|e| SwapFileError::Io(format!("{}: {e}", path.display())))?;
        if !f
            .metadata()
            .map_err(|e| SwapFileError::Io(format!("{}: {e}", path.display())))?
            .file_type()
            .is_file()
        {
            return Err(SwapFileError::Io(format!(
                "{}: not a regular file",
                path.display()
            )));
        }
        let mut bytes = Vec::new();
        f.take(MAX_BTC_SWAP_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| SwapFileError::Io(format!("{}: {e}", path.display())))?;
        if bytes.len() as u64 > MAX_BTC_SWAP_FILE_BYTES {
            return Err(SwapFileError::Invalid(format!(
                "{}: exceeds maximum allowed size {MAX_BTC_SWAP_FILE_BYTES} bytes",
                path.display()
            )));
        }
        let file: Self =
            serde_json::from_slice(&bytes).map_err(|e| SwapFileError::Json(e.to_string()))?;
        file.validate()?;
        Ok(file)
    }
}

/// Quick probe helper to check if a file path holds a `BtcSwapFile` (`chain == "btc"`).
pub fn is_btc_swap_json(val: &Value) -> bool {
    val.get("chain").and_then(Value::as_str) == Some(BTC_CHAIN_TAG)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const PUB_2G: &str = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

    fn sample_alice(profile: BtcProfileName) -> (BtcSwapFile, Secret) {
        let cast = htlc_harness::Cast::new();
        let secret = Secret::from_bytes(htlc_harness::seq_bytes(0x41));
        let public = BtcSwapPublic::build(BtcSwapBuildArgs {
            secret: &secret,
            profile,
            variant: Variant::Raw,
            contract_version: ContractVersion::V1,
            alice_noid: &cast.alice,
            bob_noid: &cast.bob,
            amount_micronoid: 10_000_000,
            fee_estimate_1_1: 5_800,
            h_create: 300_000,
            sats: 100_000,
            locktime: 250_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        })
        .unwrap();
        let pass = Passphrase::new("test-passphrase-btc-swap");
        let file = BtcSwapFile::new_alice(
            public,
            &secret,
            &pass,
            &KdfParams::fast_for_tests(),
            1_700_000_000,
        )
        .unwrap();
        (file, secret)
    }

    #[test]
    fn mainnet_builds_with_guardrails_and_signet_roundtrips_with_0600_and_symlink_refusal() {
        let cast = htlc_harness::Cast::new();
        let secret = Secret::from_bytes(htlc_harness::seq_bytes(0x42));
        let main_pub = BtcSwapPublic::build(BtcSwapBuildArgs {
            secret: &secret,
            profile: BtcProfileName::BtcMainnet,
            variant: Variant::Raw,
            contract_version: ContractVersion::V1,
            alice_noid: &cast.alice,
            bob_noid: &cast.bob,
            amount_micronoid: 10_000_000,
            fee_estimate_1_1: 5_800,
            h_create: 300_000,
            sats: 100_000,
            locktime: 900_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        })
        .expect("btc-mainnet build succeeds when BTC_MAINNET_ENABLED = true");
        assert_eq!(main_pub.profile, BtcProfileName::BtcMainnet);
        assert_eq!(main_pub.network, BtcNetwork::Mainnet);
        assert!(
            main_pub.p2wsh_address.starts_with("bc1q"),
            "expected mainnet bc1q address, got {}",
            main_pub.p2wsh_address
        );

        // Mainnet caps are strictly enforced: < 10_000 sats and > 25_000_000 sats refused
        for bad_sats in [9_999u64, 25_000_001u64] {
            assert!(
                BtcSwapPublic::build(BtcSwapBuildArgs {
                    secret: &secret,
                    profile: BtcProfileName::BtcMainnet,
                    variant: Variant::Raw,
                    contract_version: ContractVersion::V1,
                    alice_noid: &cast.alice,
                    bob_noid: &cast.bob,
                    amount_micronoid: 10_000_000,
                    fee_estimate_1_1: 5_800,
                    h_create: 300_000,
                    sats: bad_sats,
                    locktime: 900_000,
                    alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
                    bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
                })
                .is_err(),
                "mainnet must reject sats={bad_sats}"
            );
        }

        let (file, secret) = sample_alice(BtcProfileName::BtcSignet);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alice.btc.swap.json");
        file.save_new(&path).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let loaded = BtcSwapFile::load(&path).unwrap();
        assert_eq!(loaded, file);
        let pass = Passphrase::new("test-passphrase-btc-swap");
        assert_eq!(loaded.decrypt_secret(&pass).unwrap(), secret);

        // Symlink refusal on load and save
        #[cfg(unix)]
        {
            let link = dir.path().join("link.swap.json");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(BtcSwapFile::load(&link).is_err());
            assert!(file.save(&link).is_err());
        }

        // Oversize refusal on load
        let big = dir.path().join("big.swap.json");
        std::fs::write(&big, vec![b' '; (MAX_BTC_SWAP_FILE_BYTES + 1) as usize]).unwrap();
        assert!(BtcSwapFile::load(&big).is_err());
    }

    #[test]
    fn validate_catches_tampered_address_script_and_illegal_pending_intent() {
        let (mut file, secret) = sample_alice(BtcProfileName::BtcRegtest);
        // Pending intent phase & role checks
        file.pending_intent = Some(BtcPendingIntent {
            kind: BtcPendingIntentKind::LockBtc,
            created_at: 1,
            note: None,
        });
        assert!(file.validate().is_err(), "Alice cannot hold lock_btc");
        file.pending_intent = Some(BtcPendingIntent {
            kind: BtcPendingIntentKind::RevealBtc,
            created_at: 1,
            note: None,
        });
        assert!(file.validate().is_err(), "reveal_btc invalid in Created");
        file.phase = BtcPhase::BtcLocked;
        assert!(file.validate().is_ok());
        file.phase = BtcPhase::Settled;
        assert!(file.validate().is_err(), "no pending_intent in Settled");
        file.pending_intent = None;
        assert!(file.validate().is_ok());

        // Tampered P2WSH address rejected
        file.public.p2wsh_address = "bcrt1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3xueyj".into();
        assert!(file.validate().is_err());

        // Bogus revealed_secret_hex rejected; matching secret accepted
        let (mut file2, _) = sample_alice(BtcProfileName::BtcRegtest);
        file2.revealed_secret_hex = Some("ff".repeat(32));
        assert!(file2.validate().is_err());
        file2.revealed_secret_hex = Some(hex::encode(secret.bytes()));
        assert!(file2.validate().is_ok());
    }

    #[test]
    fn checked_btc_bundle_detects_tampering() {
        let (file, _) = sample_alice(BtcProfileName::BtcSignet);
        let checked = CheckedBtcBundle::new(&file.public).unwrap();
        let json = checked.to_pretty_json().unwrap();
        let (pub2, st) = open_btc_bundle(&json, false).unwrap();
        assert_eq!(pub2, file.public);
        assert!(matches!(st, BundleStatus::Verified(_)));

        let tampered = json.replacen("\"sats\": 100000", "\"sats\": 100001", 1);
        assert!(open_btc_bundle(&tampered, false).is_err());
    }

    #[test]
    fn high1_medium1_low6_swapfile_invariants_enforced() {
        let cast = htlc_harness::Cast::new();
        let (alice_base, secret) = sample_alice(BtcProfileName::BtcSignet);
        let terms = BtcBobTerms {
            profile: BtcProfileName::BtcSignet,
            variant: Some(Variant::Raw),
            contract_version: Some(ContractVersion::V1),
            bob_noid: cast.bob,
            amount_micronoid: 10_000_000,
            sats: 100_000,
            locktime: 250_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        };

        // MEDIUM-1: equiv_verified=true on signet without pinned equiv_image_id is refused!
        assert!(BtcSwapFile::new_bob(
            alice_base.public.clone(),
            &terms,
            Some("aa".repeat(32)),
            None,
            true,
            1_700_000_000,
        )
        .is_err());
        assert!(BtcSwapFile::new_bob(
            alice_base.public.clone(),
            &terms,
            Some("aa".repeat(32)),
            Some("bb".repeat(32)),
            true,
            1_700_000_000,
        )
        .is_err());

        let pinned = hex::encode(crate::params::EQUIV_IMAGE_ID);
        let mut bob = BtcSwapFile::new_bob(
            alice_base.public.clone(),
            &terms,
            Some("aa".repeat(32)),
            Some(pinned),
            true,
            1_700_000_000,
        )
        .unwrap();

        // HIGH-1: lock_btc intent refused in Created, refused when !noid_funded_final, refused when !equiv_verified!
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::LockBtc).is_err());
        bob.phase = BtcPhase::NoidFunded;
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::LockBtc).is_err());
        bob.noid_funded_final = true;
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::LockBtc).is_ok());
        bob.equiv_verified = false;
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::LockBtc).is_err());

        // LOW-6: attach_wallet refuses payout == contract_root or payout == wallet_addr, and validate checks sealed_to!
        let pass = Passphrase::new("test-passphrase-btc-swap");
        let kdf = KdfParams::fast_for_tests();
        let w_secret = Secret::from_bytes(htlc_harness::seq_bytes(0x99));
        let w_addr = w_secret.authority(Variant::Stock);
        let pub_w = BtcSwapPublic::build(BtcSwapBuildArgs {
            secret: &secret,
            profile: BtcProfileName::BtcRegtest,
            variant: Variant::Raw,
            contract_version: ContractVersion::V1,
            alice_noid: &w_addr,
            bob_noid: &cast.bob,
            amount_micronoid: 10_000_000,
            fee_estimate_1_1: 5_800,
            h_create: 300_000,
            sats: 100_000,
            locktime: 250_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        })
        .unwrap();
        let mut alice_w = BtcSwapFile::new_alice(pub_w, &secret, &pass, &kdf, 1_700_000_000).unwrap();
        let cr_addr = Address::parse(&alice_w.public.contract_root).unwrap();
        assert!(alice_w.attach_wallet(&w_secret, Some(&cr_addr), &pass, &kdf).is_err());
        assert!(alice_w.attach_wallet(&w_secret, Some(&w_addr), &pass, &kdf).is_err());
        alice_w.attach_wallet(&w_secret, None, &pass, &kdf).unwrap();
        alice_w.wallet.as_mut().unwrap().secret.sealed_to[0] ^= 0xff;
        assert!(matches!(alice_w.validate(), Err(SwapFileError::PublicSectionModified)));
    }

    #[test]
    fn v082_p0_2_and_p1_5_last_verdict_compat_and_refund_intent_in_btc_claimed() {
        let cast = htlc_harness::Cast::new();
        let (alice_base, _) = sample_alice(BtcProfileName::BtcSignet);
        let terms = BtcBobTerms {
            profile: BtcProfileName::BtcSignet,
            variant: Some(Variant::Raw),
            contract_version: Some(ContractVersion::V1),
            bob_noid: cast.bob,
            amount_micronoid: 10_000_000,
            sats: 100_000,
            locktime: 250_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        };
        let pinned = hex::encode(crate::params::EQUIV_IMAGE_ID);
        let mut bob = BtcSwapFile::new_bob(
            alice_base.public.clone(),
            &terms,
            Some("aa".repeat(32)),
            Some(pinned),
            true,
            1_700_000_000,
        )
        .unwrap();

        // v0.8.1 swap JSON without `last_verdict` loads cleanly and digest is unchanged.
        let digest_before = bob.public.digest();
        let raw_v081 = serde_json::to_string(&bob).unwrap();
        assert!(!raw_v081.contains("last_verdict"));
        let parsed_v081: BtcSwapFile = serde_json::from_str(&raw_v081).unwrap();
        assert_eq!(parsed_v081.last_verdict, None);
        assert_eq!(parsed_v081.public.digest(), digest_before);

        // P0-2: Valid `last_verdict` validates and roundtrips; bogus action kind is rejected.
        bob.last_verdict = Some(BtcLastVerdict {
            action: "wait".into(),
            reason: Some("(I1) Bob unsafe".into()),
            blockers: vec!["(I1) Bob unsafe".into()],
            noid_tip: 300_030,
            checked_at: 1_700_000_200,
            btc_tip: Some(249_980),
        });
        assert!(bob.validate().is_ok());
        assert_eq!(bob.public.digest(), digest_before);
        bob.last_verdict.as_mut().unwrap().action = "bogus_action".into();
        assert!(bob.validate().is_err());
        bob.last_verdict = None;

        // P1-5 (`B-H2`): Bob in `BtcClaimed` MUST be allowed to set `RefundBtc` pending intent
        // (while LockBtc/RevealBtc remain refused in `BtcClaimed`, and RefundBtc refused in terminal).
        bob.phase = BtcPhase::BtcClaimed;
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::RefundBtc).is_ok());
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::LockBtc).is_err());
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::RevealBtc).is_err());
        bob.pending_intent = Some(BtcPendingIntent {
            kind: BtcPendingIntentKind::RefundBtc,
            created_at: 1_700_000_300,
            note: Some("evicted Alice claim recovery".into()),
        });
        assert!(bob.validate().is_ok());
        bob.phase = BtcPhase::Refunded;
        assert!(bob.check_intent_allowed(BtcPendingIntentKind::RefundBtc).is_err());
    }
}
