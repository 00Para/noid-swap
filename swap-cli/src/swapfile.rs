//! The persisted swap file (M2.3): everything a party needs to finish or
//! unwind a swap after a crash, written **before** any on-chain action.
//!
//! Plain words: the file holds the public facts both sides share (the contract
//! *opening*, the parameters, the hashlock), the current phase and its history,
//! any action that was about to be performed, and for Alice the secret,
//! encrypted with a passphrase. Losing the opening makes the NOID lock
//! unspendable by either side (threat T15), so the file is written first and
//! replaced atomically on every change.
//!
//! Secret at rest: Argon2id(passphrase, salt) -> 32-byte key;
//! XChaCha20-Poly1305 with a random 24-byte nonce; the associated data binds
//! the ciphertext to a digest of the public section, so a swapped public
//! section is detected before the secret is used.

use std::fmt;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectOpening;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

use crate::params::{self, ContractVersion, EthAsset, ProfileName};
use crate::secret::{sha256, LockKind, Secret, Variant};
use crate::state::{transition, Event, InvalidTransition, Phase, Role};
use crate::watch::{hexbytes, hexbytes_opt, u128dec};

pub const SWAP_FILE_VERSION: u32 = 1;
/// Files end in `.swap.json`, which the repository's `.gitignore` excludes.
pub const SWAP_FILE_SUFFIX: &str = ".swap.json";
const AAD_DOMAIN: &[u8] = b"noid-swap/swapfile/v1";
/// Associated-data label of the NOID swap wallet's master secret (swap wallet, piece 2a, amendment K): every sealed field has its own
/// label, so one sealed blob can never be moved into another field's place and still open.
pub const AAD_LABEL_WALLET: &[u8] = b"noid-swap/swapfile/v1/wallet-secret";
/// Associated-data label of a party's Ethereum swap key (swap wallet, piece 2b, amendment K): a label of its own, so that this blob cannot open as the claim
/// secret or as the NOID wallet, nor those as this.
pub const AAD_LABEL_ETH_KEY: &[u8] = b"noid-swap/swapfile/v1/eth-key";

// ---------------------------------------------------------------- errors

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwapFileError {
    Io(String),
    Json(String),
    /// The file was written by another version of this tool.
    Version(u32),
    /// The public section is inconsistent (opening, params, guard, gates).
    Invalid(String),
    /// Key derivation or AEAD failure other than a wrong key.
    Crypto(String),
    /// Decryption failed: wrong passphrase or tampered ciphertext.
    WrongPassphrase,
    /// The public section no longer matches what the secret was sealed to.
    PublicSectionModified,
    /// The secret does not belong to this swap (hashlock or authority mismatch).
    SecretMismatch,
    /// PROJECT.md hard rule 1: the public test vector must never be used.
    PublicTestVector,
    /// T9: this hashlock was already used by another swap on this machine.
    HashlockReused,
    /// Bob's file has no secret.
    NoSecret,
}

impl fmt::Display for SwapFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SwapFileError::Io(e) => write!(f, "io: {e}"),
            SwapFileError::Json(e) => write!(f, "json: {e}"),
            SwapFileError::Version(v) => write!(f, "unsupported swap file version {v}"),
            SwapFileError::Invalid(e) => write!(f, "invalid swap file: {e}"),
            SwapFileError::Crypto(e) => write!(f, "crypto: {e}"),
            SwapFileError::WrongPassphrase => write!(f, "wrong passphrase (or tampered secret blob)"),
            SwapFileError::PublicSectionModified => {
                write!(f, "the public section changed since the secret was sealed")
            }
            SwapFileError::SecretMismatch => write!(f, "secret does not match this swap's hashlock/authority"),
            SwapFileError::PublicTestVector => {
                write!(f, "refusing the public test vector secret (PROJECT.md hard rule 1)")
            }
            SwapFileError::HashlockReused => write!(f, "hashlock already used by another swap (T9)"),
            SwapFileError::NoSecret => write!(f, "this swap file holds no secret"),
        }
    }
}

impl std::error::Error for SwapFileError {}

/// Is this the answer of a file system that cannot sync a directory (so there is nothing more to do), and not a failed sync?
#[cfg(unix)]
fn dir_sync_unsupported(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::Unsupported | std::io::ErrorKind::InvalidInput)
}

/// The directory a file is in; for a bare file name (`alice.swap.json`) the current directory, not the empty path.
#[cfg(unix)]
pub(crate) fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(d) if !d.as_os_str().is_empty() => d,
        _ => Path::new("."),
    }
}

/// Sync a directory so that a rename in it survives a power cut. `Ok` also for a file system that does not support it; any other error is returned.
#[cfg(unix)]
pub(crate) fn sync_dir(dir: &Path) -> std::io::Result<()> {
    let d = std::fs::File::open(dir)?;
    match d.sync_all() {
        Err(e) if dir_sync_unsupported(&e) => Ok(()),
        other => other,
    }
}

fn io_err(e: std::io::Error) -> SwapFileError {
    SwapFileError::Io(e.to_string())
}

// ---------------------------------------------------------------- public section

/// Ethereum-side parameters pinned at negotiation (design step 0 and step 9).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EthParams {
    pub chain_id: u64,
    /// Pinned HTLC deployment address.
    #[serde(with = "hexbytes")]
    pub contract: [u8; 20],
    /// `keccak256(eth_getCode(contract))`. REVIEW-3 F1: always the constant of the file's `(lock_kind, asset)` pair
    /// (`params::HTLC_CODE_HASH` for `(sha256, eth)`, `params::HTLC_POSEIDON_V2_CODE_HASH` for `(poseidon, eth)`,
    /// `params::HTLC_POSEIDON_ERC20_CODE_HASH` for `(poseidon, usdt|usdc)`) in a file this build accepts (`check` refuses
    /// anything else, `None` included; the field stays optional only so an old file still parses).
    #[serde(default, with = "hexbytes_opt")]
    pub code_hash: Option<[u8; 32]>,
    /// Which Ethereum lock the swap uses (`secret::LockKind`): `sha256` (`HTLC.sol`, the default, not written, so a file without
    /// the field keeps its digest) or `poseidon` (`HTLCPoseidonV2.sol` / `HTLCPoseidonERC20.sol`, locked on `A = Addr(s)`; raw variant only; no equivalence
    /// proof). Part of the digested public section: changing or dropping it breaks the digest, like `contract_version`.
    #[serde(default, skip_serializing_if = "LockKind::is_sha256")]
    pub lock_kind: LockKind,
    /// Ethereum-side asset (`params::EthAsset`): `eth` (default, omitted on wire for v0.2.x backwards compatibility)
    /// or an allowlisted 6-decimal ERC-20 (`usdt`, `usdc`). Part of the digested public section.
    #[serde(default, skip_serializing_if = "EthAsset::is_eth")]
    pub asset: EthAsset,
    /// Allowlisted ERC-20 token contract address (`None` for native ETH, `Some(addr)` for `usdt`/`usdc`).
    /// Omitted on wire when `None` so native ETH swaps serialize identically to v0.2.x.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "hexbytes_opt")]
    pub token: Option<[u8; 20]>,
    /// The Ethereum-side amount Bob locks in base units (`10^-18` wei for ETH, `10^-6` micro-units for USDT/USDC; JSON: decimal string).
    #[serde(with = "u128dec")]
    pub amount_wei: u128,
    /// `A_eth`: Alice's receiving EOA.
    #[serde(with = "hexbytes")]
    pub alice_receiver: [u8; 20],
    /// `B_eth`: Bob's sending EOA (the lock's `sender`).
    #[serde(with = "hexbytes")]
    pub bob_sender: [u8; 20],
}

impl EthParams {
    /// The locked amount in base units (`10^-18` wei for ETH, `10^-6` base units for USDT/USDC).
    pub fn amount_units(&self) -> u128 {
        self.amount_wei
    }
}

/// Validate `(asset, token, lock_kind)` invariants against `profile` and the other Ethereum addresses.
fn validate_eth_asset(profile: ProfileName, eth: &EthParams) -> Result<(), SwapFileError> {
    let inv = SwapFileError::Invalid;
    match eth.asset {
        EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb => {
            eth.asset.validate_for_profile(profile).map_err(inv)?;
            if eth.token.is_some() {
                return Err(inv(format!("eth.token must not be set for native {}", eth.asset.ticker())));
            }
        }
        EthAsset::Usdt | EthAsset::Usdc => {
            if eth.lock_kind != LockKind::Poseidon {
                let contract = if profile.uses_erc20_v2() {
                    "HTLCPoseidonERC20V2"
                } else {
                    "HTLCPoseidonERC20"
                };
                return Err(inv(format!(
                    "ERC-20 asset `{}` requires --eth-lock-kind poseidon ({contract}); the sha256 lock kind supports native assets only",
                    eth.asset
                )));
            }
            let Some(tok) = eth.token else {
                return Err(inv(format!("eth.token is required for ERC-20 asset `{}`", eth.asset)));
            };
            if tok == [0u8; 20] {
                return Err(inv("eth.token is the zero address".into()));
            }
            let expected = params::allowed_token_address(profile, eth.asset);
            if expected != Some(tok) {
                return Err(inv(format!(
                    "eth.token 0x{} is not the allowlisted {} token for the {profile} profile (expected {})",
                    hex::encode(tok),
                    eth.asset.ticker(),
                    expected.map_or_else(|| "none".to_string(), |e| format!("0x{}", hex::encode(e)))
                )));
            }
            if tok == eth.contract {
                return Err(inv("eth.token equals eth.contract".into()));
            }
            if tok == eth.alice_receiver {
                return Err(inv("eth.token equals A_eth (alice_receiver)".into()));
            }
            if tok == eth.bob_sender {
                return Err(inv("eth.token equals B_eth (bob_sender)".into()));
            }
        }
    }
    Ok(())
}

/// Negotiated and derived swap parameters.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapParams {
    pub variant: Variant,
    /// The timing profile (`params::ProfileName`): every gate number is read from it. `production` is the
    /// default and is not written, so a file without the field is a production file and keeps its digest.
    #[serde(default, skip_serializing_if = "ProfileName::is_default")]
    pub profile: ProfileName,
    /// Which Parano1d contract holds the NOID (`params::ContractVersion`): `1` = `HashTimeLock`, `2` =
    /// `HashTimeLockV2` (every close pays exactly `max_fee`). `1` is the default and is not written, so a file
    /// without the field is a v1 file and keeps its digest. The opening commits to it (the code id is in the
    /// 699 bytes), so changing or dropping the field in a v2 bundle makes the rebuild mismatch.
    #[serde(default, skip_serializing_if = "ContractVersion::is_v1")]
    pub contract_version: ContractVersion,
    /// `V`, the NOID funded into the lock (micro-NOID).
    pub amount_micronoid: u64,
    /// `F_max`.
    pub max_fee_micronoid: u64,
    /// `H_create`: the Parano1d height the deadline was computed from.
    pub h_create: u64,
    /// `D`.
    pub deadline_height: u64,
    /// `D - RHS(I1)(W_A)`: Bob must lock at or before this height.
    pub lock_by_height: u64,
    /// `W_A` in seconds.
    pub w_a_s: u64,
    /// `A_noid`: Alice's stock-wallet active address (recovery authority and recipient).
    pub alice_noid: String,
    /// `B_noid`: Bob's payout address (claim recipient).
    pub bob_noid: String,
    pub eth: EthParams,
}

impl SwapParams {
    /// The fee every close pays under this contract: `Some(max_fee)` for v2, `None` for v1 (anything in
    /// `[MIN_CLOSE_FEE, max_fee]`).
    pub fn fixed_close_fee(&self) -> Option<u64> {
        self.contract_version.is_fixed_fee().then_some(self.max_fee_micronoid)
    }

    /// What Bob's claim pays him when the close fee is `fee` (`amount - fee`; never wraps).
    pub fn bob_payout_for_fee(&self, fee: u64) -> u64 {
        self.amount_micronoid.saturating_sub(fee)
    }

    /// Bob's exact payout, known up front only under v2: `amount - max_fee`.
    pub fn expected_bob_payout(&self) -> Option<u64> {
        self.fixed_close_fee().map(|f| self.bob_payout_for_fee(f))
    }
}

/// What both parties know: the a2-a7 bundle Alice sends Bob (design step 4).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapPublic {
    /// The Ethereum lock word: `SHA-256(s)` for the `sha256` lock kind, the 32 bytes of `A = Addr(s)` for `poseidon` (then it must
    /// equal the bytes of `claim_authority`). The JSON key stays `hashlock`; `params.eth.lock_kind` says what the word is.
    #[serde(with = "hexbytes")]
    pub hashlock: [u8; 32],
    /// `A`, bech32.
    pub claim_authority: String,
    /// The canonical 699-byte opening, hex (what the node RPCs take).
    pub opening_hex: String,
    /// `opening.root()`, bech32: the address the NOID is funded to.
    pub contract_root: String,
    pub params: SwapParams,
}

impl SwapPublic {
    /// Build the public section for a new swap, through the M0.6 tool guard.
    /// `fee_estimate_1_1` is `estimateFeeDetailed(1,1).fee_micronoid` at creation.
    #[allow(clippy::too_many_arguments)]
    pub fn build(
        secret: &Secret,
        variant: Variant,
        alice_noid: &Address,
        bob_noid: &Address,
        amount_micronoid: u64,
        fee_estimate_1_1: u64,
        h_create: u64,
        eth: EthParams,
    ) -> Result<Self, SwapFileError> {
        Self::build_with_profile(secret, variant, ProfileName::Production, alice_noid, bob_noid, amount_micronoid, fee_estimate_1_1, h_create, eth)
    }

    /// [`SwapPublic::build`] under a named timing profile (`production`, `rehearsal` or `sepolia`), contract v1.
    #[allow(clippy::too_many_arguments)]
    pub fn build_with_profile(
        secret: &Secret,
        variant: Variant,
        profile: ProfileName,
        alice_noid: &Address,
        bob_noid: &Address,
        amount_micronoid: u64,
        fee_estimate_1_1: u64,
        h_create: u64,
        eth: EthParams,
    ) -> Result<Self, SwapFileError> {
        Self::build_with_options(secret, variant, profile, ContractVersion::V1, alice_noid, bob_noid, amount_micronoid, fee_estimate_1_1, h_create, eth)
    }

    /// [`SwapPublic::build_with_profile`] with an explicit contract version (`new-alice --contract-version`).
    /// `fee_estimate_1_1` is the `floor_seen` of `params::fee_cap_for` (see `params::floor_seen_for`).
    #[allow(clippy::too_many_arguments)]
    pub fn build_with_options(
        secret: &Secret,
        variant: Variant,
        profile: ProfileName,
        contract_version: ContractVersion,
        alice_noid: &Address,
        bob_noid: &Address,
        amount_micronoid: u64,
        fee_estimate_1_1: u64,
        h_create: u64,
        eth: EthParams,
    ) -> Result<Self, SwapFileError> {
        let g = profile.gates();
        g.validate().map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        validate_eth_asset(profile, &eth)?;
        g.check_caps_for_asset(amount_micronoid, eth.asset, eth.amount_wei, eth.chain_id)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        if secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        // REVIEW-3 F1: the pin is the constant of this build. A caller that leaves it unset gets the constant; any other
        // value is refused (no override).
        let mut eth = eth;
        let kind = eth.lock_kind;
        if kind == LockKind::Poseidon && variant != Variant::Raw {
            return Err(SwapFileError::Invalid(poseidon_raw_only_message()));
        }
        let pin = params::code_hash_for_profile_asset(profile, kind, eth.asset).map_err(SwapFileError::Invalid)?;
        match eth.code_hash {
            None => eth.code_hash = Some(pin),
            Some(h) if h == pin => {}
            Some(h) => return Err(SwapFileError::Invalid(other_contract_message_for_profile(profile, kind, eth.asset, "eth.code_hash", &h))),
        }
        let d = g.alice_deadline_eth(h_create).map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        g.check_i5_create(h_create, d).map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        // v1: `fee_estimate_1_1` is the live estimate; v2: the caller passes the larger of the estimate and the operator's
        // highest relay floor of the last 24 h (`params::floor_seen_for`), and the 5x rule applies.
        let max_fee = params::fee_cap_for(contract_version, fee_estimate_1_1, amount_micronoid)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        let authority = secret.authority(variant);
        let opening = compile_guarded(contract_version, authority, *bob_noid, *alice_noid, d, max_fee)?;
        let bytes = opening.to_bytes().map_err(|e| SwapFileError::Invalid(format!("opening: {e:?}")))?;
        let public = SwapPublic {
            hashlock: secret.lock_word(kind),
            claim_authority: authority.to_bech32(),
            opening_hex: hex::encode(bytes),
            contract_root: opening.root().to_bech32(),
            params: SwapParams {
                variant,
                profile,
                contract_version,
                amount_micronoid,
                max_fee_micronoid: max_fee,
                h_create,
                deadline_height: d,
                lock_by_height: g.bob_lock_by(d),
                w_a_s: g.w_a_s,
                alice_noid: alice_noid.to_bech32(),
                bob_noid: bob_noid.to_bech32(),
                eth,
            },
        };
        public.check()?;
        Ok(public)
    }

    /// Decode the opening from `opening_hex`.
    pub fn opening(&self) -> Result<ObjectOpening, SwapFileError> {
        let bytes = hex::decode(&self.opening_hex)
            .map_err(|e| SwapFileError::Invalid(format!("opening_hex: {e}")))?;
        ObjectOpening::from_bytes(&bytes).map_err(|e| SwapFileError::Invalid(format!("opening: {e:?}")))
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
        let p = &self.params;
        p.profile
            .gates()
            .check_i5_load_with_boundaries(p.h_create, p.deadline_height, boundaries)
            .map_err(|e| SwapFileError::Invalid(e.to_string()))
    }

    /// Bob's pre-checks (design section 6.3 items 1-8) and Alice's self-check:
    /// the opening decodes, rebuilds byte-for-byte from the parameters, passes
    /// the tool guard, and the heights satisfy the gates.
    pub fn check(&self) -> Result<(), SwapFileError> {
        let inv = |m: String| SwapFileError::Invalid(m);
        let opening = self.opening()?;
        let p = &self.params;
        let authority = Address::parse(&self.claim_authority)
            .map_err(|e| inv(format!("claim_authority: {e}")))?;
        let alice = Address::parse(&p.alice_noid).map_err(|e| inv(format!("alice_noid: {e}")))?;
        let bob = Address::parse(&p.bob_noid).map_err(|e| inv(format!("bob_noid: {e}")))?;
        if self.hashlock == [0u8; 32] {
            return Err(inv("hashlock is zero".into()));
        }
        let kind = p.eth.lock_kind;
        if kind == LockKind::Poseidon {
            // docs/poseidon-leg.md sections 4 and 9.1: the raw variant only, and the Ethereum lock word IS the claim authority.
            if p.variant != Variant::Raw {
                return Err(inv(poseidon_raw_only_message()));
            }
            if self.hashlock != authority.0 {
                return Err(inv(
                    "the poseidon lock word (hashlock) is not the claim_authority bytes: the Ethereum lock must sit on the same A = Addr(s) as the NOID lock"
                        .into(),
                ));
            }
            if opening.claim_authority.0 != self.hashlock {
                return Err(inv("the poseidon lock word is not the claim_authority of the opening".into()));
            }
        }
        // Byte-for-byte rebuild (design step 5), which also runs the guard.
        let rebuilt = compile_guarded(p.contract_version, authority, bob, alice, p.deadline_height, p.max_fee_micronoid)
            .map_err(|e| inv(e.to_string()))?;
        if rebuilt != opening {
            return Err(inv(format!(
                "opening does not rebuild byte-for-byte from the parameters (as a contract v{} HashTimeLock{})",
                p.contract_version,
                if p.contract_version.is_fixed_fee() { " with the fixed fee" } else { "" }
            )));
        }
        htlc_harness::check_opening(&opening).map_err(|e| inv(format!("tool guard: {e}")))?;
        if opening.root().to_bech32() != self.contract_root {
            return Err(inv("contract_root does not match the opening".into()));
        }
        if opening.claim_authority != authority
            || opening.claim_recipient != bob
            || opening.recovery_authority != alice
            || opening.recovery_recipient != alice
            || opening.deadline != p.deadline_height
            || opening.rules.max_fee != p.max_fee_micronoid
        {
            return Err(inv("opening policy fields disagree with the parameters".into()));
        }
        // Every gate number comes from the profile the file names (never from a global).
        let g = p.profile.gates();
        g.validate().map_err(|e| inv(e.to_string()))?;
        validate_eth_asset(p.profile, &p.eth)?;
        g.check_caps_for_asset(p.amount_micronoid, p.eth.asset, p.eth.amount_wei, p.eth.chain_id)
            .map_err(|e| inv(e.to_string()))?;
        // REVIEW-2 F13: bundle data, so a checked add.
        if p.h_create.checked_add(g.d_offset) != Some(p.deadline_height) {
            return Err(inv(format!(
                "deadline {} != h_create {} + {} (the {} profile's D_offset)",
                p.deadline_height, p.h_create, g.d_offset, g.name
            )));
        }
        if p.lock_by_height != g.bob_lock_by(p.deadline_height) {
            return Err(inv("lock_by_height is not D - RHS(I1)".into()));
        }
        if p.w_a_s != g.w_a_s {
            return Err(inv(format!("W_A {} is not the {} profile's value {}", p.w_a_s, g.name, g.w_a_s)));
        }
        let _ = g
            .check_i5_load(p.h_create, p.deadline_height)
            .map_err(|e| inv(e.to_string()))?;
        // Checked: a huge max_fee must not wrap around the 1 % rule (T1).
        let hundred_fees = p.max_fee_micronoid.checked_mul(100).ok_or_else(|| inv("max_fee overflows".into()))?;
        let budget = p.amount_micronoid.checked_mul(params::F_MAX_MAX_PERCENT_OF_V).ok_or_else(|| inv("amount overflows".into()))?;
        if hundred_fees > budget {
            return Err(inv("max_fee exceeds 1 % of the amount".into()));
        }
        if p.max_fee_micronoid < params::F_MAX_FLOOR_MICRONOID {
            return Err(inv(format!("max_fee {} is below the F_max floor {} (T5)", p.max_fee_micronoid, params::F_MAX_FLOOR_MICRONOID)));
        }
        if authority == alice {
            return Err(inv("claim authority equals Alice's address (design 6.3 item 3)".into()));
        }
        if self.hashlock == PUBLIC_TEST_VECTOR_HASHLOCK || self.hashlock == ZERO_VECTOR_HASHLOCK {
            return Err(inv("hashlock is a public test vector: its secret is known to everyone".into()));
        }
        // The same vectors as poseidon lock words: Addr(00 01 .. 1f) and Addr(0). Their secrets are known to everyone.
        if kind == LockKind::Poseidon
            && (self.hashlock == Secret::from_bytes(htlc_harness::seq_bytes(0)).lock_word(LockKind::Poseidon)
                || self.hashlock == Secret::from_bytes([0u8; 32]).lock_word(LockKind::Poseidon))
        {
            return Err(inv("the poseidon lock word is the address of a public test vector: its secret is known to everyone".into()));
        }
        if p.eth.amount_wei == 0 || p.eth.alice_receiver == [0u8; 20] || p.eth.bob_sender == [0u8; 20] {
            return Err(inv("eth params incomplete".into()));
        }
        if p.eth.contract == [0u8; 20] {
            return Err(inv(format!(
                "all-zero HTLC contract address is refused on {} for asset `{}`",
                p.profile, p.eth.asset
            )));
        }
        if kind == LockKind::Poseidon {
            params::check_pinned_htlc_address(p.profile, p.eth.asset, p.eth.contract).map_err(inv)?;
        }
        // REVIEW-3 F1: one contract only. The pin must be the code hash compiled into this build (a missing pin included),
        // so a bundle or a file from a counterparty or another build that names a look-alike HTLC is refused here, on
        // `build`, `new-bob` and `load` alike.
        let pin = params::code_hash_for_profile_asset(p.profile, kind, p.eth.asset).map_err(inv)?;
        match p.eth.code_hash {
            Some(h) if h == pin => {}
            Some(h) => return Err(inv(other_contract_message_for_profile(p.profile, kind, p.eth.asset, "eth.code_hash", &h))),
            None => return Err(inv(format!("eth.code_hash is not pinned; this build pins 0x{} for lock kind {kind} / asset {} (REVIEW-3 F1)", hex::encode(pin), p.eth.asset))),
        }
        if p.eth.alice_receiver == p.eth.bob_sender {
            return Err(inv("A_eth equals B_eth".into()));
        }
        Ok(())
    }

    /// Bob's side of design 6.3 item 2: the terms that are HIS (his payout address,
    /// the amounts, the chain, the contract, his sending address, the variant) must
    /// equal what he agreed off-chain, not what the bundle says.
    pub fn check_bob_terms(&self, terms: &BobTerms) -> Result<(), SwapFileError> {
        let p = &self.params;
        let bad = |what: &str| SwapFileError::Invalid(format!("bundle disagrees with your terms: {what}"));
        if p.variant != terms.variant {
            return Err(bad("variant"));
        }
        if p.profile != terms.profile {
            return Err(SwapFileError::Invalid(format!(
                "bundle disagrees with your terms: the bundle is a {} swap, you asked for {} (--profile); the two profiles use different timeouts and amount caps",
                p.profile, terms.profile
            )));
        }
        if p.contract_version != terms.contract_version {
            return Err(SwapFileError::Invalid(format!(
                "bundle disagrees with your terms: the bundle locks the NOID in contract v{} ({}), you asked for v{} ({}) (--contract-version); \
                 the two contracts have different programs, close fees and addresses",
                p.contract_version,
                p.contract_version.contract_name(),
                terms.contract_version,
                terms.contract_version.contract_name()
            )));
        }
        if p.eth.lock_kind != terms.lock_kind {
            return Err(SwapFileError::Invalid(format!(
                "bundle disagrees with your terms: the bundle locks the Ethereum leg as `{}`, you asked for `{}` (--eth-lock-kind); the two use different contracts, lock words and checks",
                p.eth.lock_kind, terms.lock_kind
            )));
        }
        if p.eth.asset != terms.eth_asset {
            return Err(SwapFileError::Invalid(format!(
                "bundle disagrees with your terms: the bundle locks Ethereum asset `{}`, you asked for `{}` (--eth-asset)",
                p.eth.asset, terms.eth_asset
            )));
        }
        if p.eth.token != terms.eth_token {
            return Err(bad("eth.token (ERC-20 token contract address)"));
        }
        if terms.eth_asset.is_native() && terms.eth_token.is_some() {
            return Err(SwapFileError::Invalid(format!("your terms set eth.token for native {}", terms.eth_asset.ticker())));
        }
        terms.eth_asset.validate_for_profile(terms.profile).map_err(SwapFileError::Invalid)?;
        if terms.eth_asset.is_erc20() && terms.eth_token != params::allowed_token_address(terms.profile, terms.eth_asset) {
            return Err(SwapFileError::Invalid(format!(
                "your eth.token is not the allowlisted {} token for the {} profile",
                terms.eth_asset.ticker(),
                terms.profile
            )));
        }
        if p.eth.lock_kind == LockKind::Poseidon {
            // The word Bob will pass as `lockAddr` is the `claim_authority` of the opening HE rebuilt (docs/poseidon-leg.md section 6, step 2),
            // never a value taken on trust from the bundle's other fields.
            let opening = self.opening()?;
            if opening.claim_authority.0 != self.hashlock {
                return Err(SwapFileError::Invalid(
                    "bundle disagrees with your terms: the Ethereum lock word is not the claim authority A of the NOID opening you rebuilt; locking on it would not tie the two legs together".into(),
                ));
            }
            if terms.variant != Variant::Raw {
                return Err(SwapFileError::Invalid(poseidon_raw_only_message()));
            }
        }
        if p.bob_noid != terms.bob_noid.to_bech32() {
            return Err(bad("bob_noid (your NOID payout address)"));
        }
        if p.amount_micronoid != terms.amount_micronoid {
            return Err(bad("amount_micronoid"));
        }
        if p.eth.chain_id != terms.eth_chain_id {
            return Err(bad("eth.chain_id"));
        }
        if terms.eth_contract == [0u8; 20] {
            return Err(SwapFileError::Invalid(format!(
                "all-zero HTLC contract address is refused on {} for asset `{}`",
                terms.profile, terms.eth_asset
            )));
        }
        if terms.lock_kind == LockKind::Poseidon {
            params::check_pinned_htlc_address(terms.profile, terms.eth_asset, terms.eth_contract)
                .map_err(SwapFileError::Invalid)?;
        }
        if p.eth.contract != terms.eth_contract {
            return Err(bad("eth.contract (pinned HTLC deployment)"));
        }
        // REVIEW-3 F1: Bob's own terms must name the contract compiled into this build, and the bundle must pin the same.
        let expected_pin = params::code_hash_for_profile_asset(p.profile, p.eth.lock_kind, p.eth.asset).map_err(SwapFileError::Invalid)?;
        if terms.eth_code_hash != expected_pin {
            return Err(SwapFileError::Invalid(other_contract_message_for_profile(
                p.profile,
                p.eth.lock_kind,
                p.eth.asset,
                "your eth.code_hash",
                &terms.eth_code_hash,
            )));
        }
        if p.eth.code_hash != Some(terms.eth_code_hash) {
            return Err(bad("eth.code_hash (the bundle pins another contract than the HTLC compiled into this build)"));
        }
        if p.eth.amount_wei != terms.eth_amount_wei {
            return Err(bad("eth.amount_wei"));
        }
        if p.eth.bob_sender != terms.bob_sender {
            return Err(bad("eth.bob_sender (your Ethereum address)"));
        }
        Ok(())
    }

    /// SHA-256 of the canonical JSON of this section: what the secret is sealed to.
    pub fn digest(&self) -> [u8; 32] {
        let canonical = serde_json::to_vec(self).expect("SwapPublic serializes");
        sha256(&canonical)
    }

    pub fn authority(&self) -> Result<Address, SwapFileError> {
        Address::parse(&self.claim_authority).map_err(|e| SwapFileError::Invalid(e.to_string()))
    }

    /// The 65-byte journal the equivalence proof commits to: `variant ‖ H ‖ A`
    /// (`equiv/portable::encode_public`). Bob verifies the receipt against his
    /// own image id with `equiv-prove verify`; this is what that command checked.
    pub fn expected_equivalence_journal(&self) -> Result<[u8; 65], SwapFileError> {
        if self.params.eth.lock_kind == LockKind::Poseidon {
            return Err(SwapFileError::Invalid(
                "a poseidon swap has no equivalence proof: both locks carry the same A = Addr(s), so there is no journal to expect".into(),
            ));
        }
        let a = self.authority()?;
        let mut out = [0u8; 65];
        out[0] = self.params.variant.journal_byte();
        out[1..33].copy_from_slice(&self.hashlock);
        out[33..].copy_from_slice(&a.0);
        Ok(out)
    }
}

/// REVIEW-3 F1: the refusal for a code hash other than the one compiled into this build.
pub fn other_contract_message(what: &str, got: &[u8; 32]) -> String {
    other_contract_message_for(LockKind::Sha256, EthAsset::Eth, what, got)
}

/// [`other_contract_message`] for the code hash of a given `(profile, lock_kind, asset)` triple.
/// The contracts (`HTLC`, `HTLCPoseidonV2`, `HTLCPoseidonERC20`, `HTLCPoseidonERC20V2`) are never interchangeable.
pub fn other_contract_message_for_profile(profile: ProfileName, kind: LockKind, asset: EthAsset, what: &str, got: &[u8; 32]) -> String {
    let (name, pin) = match (kind, asset) {
        (LockKind::Sha256, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => ("HTLC", params::HTLC_CODE_HASH),
        (LockKind::Poseidon, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => ("HTLCPoseidonV2", params::HTLC_POSEIDON_V2_CODE_HASH),
        (LockKind::Poseidon, EthAsset::Usdt | EthAsset::Usdc) if profile.uses_erc20_v2() => {
            ("HTLCPoseidonERC20V2", params::HTLC_POSEIDON_ERC20_V2_CODE_HASH)
        }
        (LockKind::Poseidon, EthAsset::Usdt | EthAsset::Usdc) => ("HTLCPoseidonERC20", params::HTLC_POSEIDON_ERC20_CODE_HASH),
        (LockKind::Sha256, EthAsset::Usdt | EthAsset::Usdc) => {
            let contract = if profile.uses_erc20_v2() { "HTLCPoseidonERC20V2" } else { "HTLCPoseidonERC20" };
            return format!(
                "{what} 0x{}: ERC-20 asset `{asset}` requires --eth-lock-kind poseidon ({contract}); the sha256 lock kind supports native assets only",
                hex::encode(got)
            );
        }
    };
    if asset.is_native() {
        format!(
            "{what} 0x{} is not the {name} code hash compiled into this build, 0x{}: a different value means a different contract, and no option accepts one (REVIEW-3 F1; the lock kind of this swap is {kind})",
            hex::encode(got),
            hex::encode(pin)
        )
    } else {
        format!(
            "{what} 0x{} is not the {name} code hash compiled into this build, 0x{}: a different value means a different contract, and no option accepts one (REVIEW-3 F1; lock kind {kind}, asset {asset})",
            hex::encode(got),
            hex::encode(pin)
        )
    }
}

/// [`other_contract_message`] for the code hash of a given `(lock_kind, asset)` pair (L1/V1 default).
pub fn other_contract_message_for(kind: LockKind, asset: EthAsset, what: &str, got: &[u8; 32]) -> String {
    other_contract_message_for_profile(ProfileName::Production, kind, asset, what, got)
}

/// Why the `poseidon` kind is refused for the stock-wallet variant (docs/poseidon-leg.md section 4).
pub fn poseidon_raw_only_message() -> String {
    "the poseidon lock kind needs the raw variant: the stock-wallet variant locks on Addr(Derive(m, 0)) and reveals the master secret m, which \
     HTLCPoseidonV2 does not check (it checks Addr(preimage) only), and a stock-wallet import cannot claim a lock on Addr(s). Use --variant raw, \
     or --eth-lock-kind sha256 for the stock variant"
        .to_string()
}

/// `SHA-256(00 01 .. 1f)`: the hashlock of the public test vector (design section 0).
pub const PUBLIC_TEST_VECTOR_HASHLOCK: [u8; 32] = [
    0x63, 0x0d, 0xcd, 0x29, 0x66, 0xc4, 0x33, 0x66, 0x91, 0x12, 0x54, 0x48, 0xbb, 0xb2, 0x5b, 0x4f,
    0xf4, 0x12, 0xa4, 0x9c, 0x73, 0x2d, 0xb2, 0xc8, 0xab, 0xc1, 0xb8, 0x58, 0x1b, 0xd7, 0x10, 0xdd,
];
/// `SHA-256(32 zero bytes)`.
pub const ZERO_VECTOR_HASHLOCK: [u8; 32] = [
    0x66, 0x68, 0x7a, 0xad, 0xf8, 0x62, 0xbd, 0x77, 0x6c, 0x8f, 0xc1, 0x8b, 0x8e, 0x9f, 0x8e, 0x20,
    0x08, 0x97, 0x14, 0x85, 0x6e, 0xe2, 0x33, 0xb3, 0x90, 0x2a, 0x59, 0x1d, 0x0d, 0x5f, 0x29, 0x25,
];

/// What Bob agreed off-chain (design step 0), supplied by Bob, never read from the bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BobTerms {
    pub variant: Variant,
    /// The timing profile Bob expects (`--profile`, default production); the bundle must carry the same one.
    pub profile: ProfileName,
    /// The contract version Bob expects (`--contract-version`, default 1); the bundle must carry the same one.
    pub contract_version: ContractVersion,
    /// The Ethereum lock kind Bob expects (`--eth-lock-kind`, default `sha256`); the bundle must carry the same one.
    pub lock_kind: LockKind,
    /// The Ethereum-side asset Bob expects (`--eth-asset`, default `eth`); the bundle must carry the same one.
    pub eth_asset: EthAsset,
    /// The ERC-20 token contract address Bob expects (`None` for native ETH, `Some(addr)` for `usdt`/`usdc`).
    pub eth_token: Option<[u8; 20]>,
    pub bob_noid: Address,
    pub amount_micronoid: u64,
    pub eth_chain_id: u64,
    pub eth_contract: [u8; 20],
    /// REVIEW-3 F1: the keccak256 of the HTLC runtime code, never read from the bundle; it must equal the constant of `(lock_kind, eth_asset)`
    /// (`params::HTLC_CODE_HASH`, `params::HTLC_POSEIDON_V2_CODE_HASH`, or `params::HTLC_POSEIDON_ERC20_CODE_HASH`; the CLI fills it in when `--eth-code-hash` is omitted).
    pub eth_code_hash: [u8; 32],
    pub eth_amount_wei: u128,
    pub bob_sender: [u8; 20],
}

/// How the equivalence proof was checked (REVIEW-2 F2).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttestationSource {
    /// `new-bob --receipt P --equiv-prove BIN`: this tool ran `BIN verify <variant> <H> <A> P`
    /// itself, with H and A taken from the bundle, and parsed the image id it printed.
    Receipt,
    /// The fallback: Bob ran `equiv-prove verify` by hand and typed what it checked and printed
    /// (`--equiv-h`, `--equiv-a`, `--equiv-image-id`). The tool believes the values it is given.
    /// (The default, so a file written before F2 loads as `typed`.)
    #[default]
    Typed,
}

/// Bob's record of the equivalence proof check (`equiv-prove verify <variant> <H> <A> <receipt>`,
/// equiv/README.md section 5). With `source = receipt` this tool ran the verifier itself on the
/// receipt file and the values below come from its output; with `source = typed` they are values
/// Bob supplied. Either way the tool checks that what was verified is THIS swap's `(variant, H, A)`
/// and that the image id is the one compiled into this tool (`params::EQUIV_IMAGE_ID`, REVIEW-3 F2). A `typed` attestation is
/// accepted under the `rehearsal` profile only (`check` refuses it elsewhere, so a file written by an older build fails closed). It cannot verify a RISC Zero receipt on its own
/// (that needs the `equiv-host` workspace, i.e. the `equiv-prove` binary).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EquivalenceAttestation {
    #[serde(default)]
    pub source: AttestationSource,
    /// The 65-byte journal `variant ‖ H ‖ A` that was verified.
    pub journal: Vec<u8>,
    /// The guest image id `equiv-prove verify` printed.
    #[serde(with = "hexbytes")]
    pub image_id: [u8; 32],
    /// The image id pinned in this file; `check` requires it to equal `params::EQUIV_IMAGE_ID` (REVIEW-3 F2).
    #[serde(with = "hexbytes")]
    pub pinned_image_id: [u8; 32],
    /// `receipt` source: the receipt file that was verified, as Bob named it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt_path: Option<String>,
    /// `receipt` source: SHA-256 of that file's bytes at verification time.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "hexbytes_opt")]
    pub receipt_sha256: Option<[u8; 32]>,
    /// `receipt` source: Unix time of the verification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<u64>,
}

impl EquivalenceAttestation {
    /// An attestation of values Bob typed (rehearsal only, REVIEW-3 F2: `check` refuses it under any other profile).
    pub fn typed(journal: Vec<u8>, image_id: [u8; 32], pinned_image_id: [u8; 32]) -> Self {
        Self {
            source: AttestationSource::Typed,
            journal,
            image_id,
            pinned_image_id,
            receipt_path: None,
            receipt_sha256: None,
            verified_at: None,
        }
    }

    pub fn check(&self, public: &SwapPublic) -> Result<(), SwapFileError> {
        let inv = |m: &str| SwapFileError::Invalid(format!("equivalence proof: {m}"));
        if self.source == AttestationSource::Receipt && (self.receipt_path.is_none() || self.verified_at.is_none()) {
            return Err(inv("a receipt attestation must name the receipt file and the verification time"));
        }
        // REVIEW-3 F2: a typed attestation (nothing was verified by this tool) exists for rehearsal only.
        if self.source == AttestationSource::Typed && public.params.profile != ProfileName::Rehearsal {
            return Err(inv(&format!(
                "a typed attestation is accepted only under the rehearsal profile, not {}: the receipt must be verified by this tool (--receipt FILE --equiv-prove BIN)",
                public.params.profile
            )));
        }
        // REVIEW-3 F2: the pinned image id is the one compiled into this tool; a file pinning another id is refused.
        if self.pinned_image_id != params::EQUIV_IMAGE_ID {
            return Err(inv(&format!(
                "the pinned image id {} is not the one compiled into this tool ({}): refusing",
                hex::encode(self.pinned_image_id),
                hex::encode(params::EQUIV_IMAGE_ID)
            )));
        }
        if self.image_id != self.pinned_image_id {
            return Err(inv("the receipt was verified against an image id that is not the pinned one (T10)"));
        }
        if self.journal.as_slice() != public.expected_equivalence_journal()?.as_slice() {
            return Err(inv("the verified journal is not variant || H || A of this bundle"));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- secret at rest

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub algorithm: String,
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

impl KdfParams {
    /// 64 MiB, 3 passes: the default for real swap files.
    pub fn default_strong() -> Self {
        Self { algorithm: "argon2id".into(), m_cost_kib: 65_536, t_cost: 3, p_cost: 1 }
    }

    /// 8 MiB, 1 pass: tests only (REVIEW-2 F14: compiled only under `cfg(test)` or the `dev` feature,
    /// so a release binary has no way to ask for it).
    #[cfg(any(test, feature = "dev"))]
    pub fn fast_for_tests() -> Self {
        Self { algorithm: "argon2id".into(), m_cost_kib: 8_192, t_cost: 1, p_cost: 1 }
    }

    /// REVIEW-2 F14: the cost is read from a file, so it is bounded before it is used. The strong
    /// default (64 MiB, t=3, p=1) is far inside these limits; a crafted file cannot ask for gigabytes.
    pub const MAX_M_COST_KIB: u32 = 524_288;
    pub const MAX_T_COST: u32 = 16;
    pub const MAX_P_COST: u32 = 8;

    pub fn check_bounds(&self) -> Result<(), SwapFileError> {
        if self.algorithm != "argon2id" {
            return Err(SwapFileError::Crypto(format!("unknown kdf {}", self.algorithm)));
        }
        if self.m_cost_kib > Self::MAX_M_COST_KIB || self.t_cost > Self::MAX_T_COST || self.p_cost > Self::MAX_P_COST {
            return Err(SwapFileError::Invalid(format!(
                "kdf cost out of bounds (m={} KiB, t={}, p={}; limits {} KiB, {}, {})",
                self.m_cost_kib, self.t_cost, self.p_cost, Self::MAX_M_COST_KIB, Self::MAX_T_COST, Self::MAX_P_COST
            )));
        }
        Ok(())
    }

    fn derive(&self, pass: &Passphrase, salt: &[u8; 16]) -> Result<Zeroizing<[u8; 32]>, SwapFileError> {
        self.check_bounds()?;
        let p = Params::new(self.m_cost_kib, self.t_cost, self.p_cost, Some(32))
            .map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, p);
        let mut key = Zeroizing::new([0u8; 32]);
        argon
            .hash_password_into(pass.0.as_bytes(), salt, &mut *key)
            .map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        Ok(key)
    }
}

/// The sealed secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedSecret {
    pub kdf: KdfParams,
    #[serde(with = "hexbytes")]
    pub salt: [u8; 16],
    #[serde(with = "hexbytes")]
    pub nonce: [u8; 24],
    /// 32 bytes of secret + 16-byte tag, hex.
    pub ciphertext: String,
    /// `SwapPublic::digest()` at sealing time.
    #[serde(with = "hexbytes")]
    pub sealed_to: [u8; 32],
}

/// A passphrase, zeroized on drop.
pub struct Passphrase(Zeroizing<String>);

impl Passphrase {
    pub fn new(text: impl Into<String>) -> Self {
        Self(Zeroizing::new(text.into()))
    }
}

impl fmt::Debug for Passphrase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Passphrase(<redacted>)")
    }
}

/// `label || public digest || context`: the associated data of a sealed field. `context` binds plain fields that sit beside the blob.
fn aad_with(label: &[u8], public_digest: &[u8; 32], context: &[u8]) -> Vec<u8> {
    let mut v = label.to_vec();
    v.extend_from_slice(public_digest);
    v.extend_from_slice(context);
    v
}

impl EncryptedSecret {
    pub fn seal(
        secret: &Secret,
        pass: &Passphrase,
        kdf: &KdfParams,
        public_digest: [u8; 32],
    ) -> Result<Self, SwapFileError> {
        Self::seal_labeled(secret, pass, kdf, public_digest, AAD_DOMAIN, &[])
    }

    /// [`EncryptedSecret::seal`] for another field: the associated data is `label || public digest || context`.
    pub fn seal_labeled(
        secret: &Secret,
        pass: &Passphrase,
        kdf: &KdfParams,
        public_digest: [u8; 32],
        label: &[u8],
        context: &[u8],
    ) -> Result<Self, SwapFileError> {
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 24];
        getrandom::getrandom(&mut salt).map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        getrandom::getrandom(&mut nonce).map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        let key = kdf.derive(pass, &salt)?;
        let cipher = XChaCha20Poly1305::new(Key::from_slice(&*key));
        let ct = cipher
            .encrypt(XNonce::from_slice(&nonce), Payload { msg: secret.bytes(), aad: &aad_with(label, &public_digest, context) })
            .map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        Ok(Self { kdf: kdf.clone(), salt, nonce, ciphertext: hex::encode(ct), sealed_to: public_digest })
    }

    pub fn open(&self, pass: &Passphrase, public_digest: [u8; 32]) -> Result<Secret, SwapFileError> {
        self.open_labeled(pass, public_digest, AAD_DOMAIN, &[])
    }

    /// [`EncryptedSecret::open`] for a field sealed with [`EncryptedSecret::seal_labeled`] (same label and context, or it does not open).
    pub fn open_labeled(&self, pass: &Passphrase, public_digest: [u8; 32], label: &[u8], context: &[u8]) -> Result<Secret, SwapFileError> {
        if self.sealed_to != public_digest {
            return Err(SwapFileError::PublicSectionModified);
        }
        let ct = hex::decode(&self.ciphertext).map_err(|e| SwapFileError::Crypto(e.to_string()))?;
        let key = self.kdf.derive(pass, &self.salt)?;
        let cipher = XChaCha20Poly1305::new(Key::from_slice(&*key));
        let pt = cipher
            .decrypt(XNonce::from_slice(&self.nonce), Payload { msg: &ct, aad: &aad_with(label, &public_digest, context) })
            .map_err(|_| SwapFileError::WrongPassphrase)?;
        let pt = Zeroizing::new(pt);
        let bytes: [u8; 32] = pt
            .as_slice()
            .try_into()
            .map_err(|_| SwapFileError::Crypto("decrypted secret is not 32 bytes".into()))?;
        Ok(Secret::from_bytes(bytes))
    }
}

// ---------------------------------------------------------------- the file

/// An action the engine decided on, recorded before it is performed so a
/// restart can tell "about to do X" from "never considered X".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAction {
    pub kind: String,
    pub created_at: u64,
    pub attempt: u32,
    /// Whether the action may have reached a chain (unknown outcome). Missing in
    /// an older file means "assume yes", the safe reading.
    #[serde(default = "default_true")]
    pub maybe_sent: bool,
    #[serde(default)]
    pub detail: Value,
}

/// REVIEW-2 F3: the intent ledger. When `tick --apply` decides on a spending action
/// (`fund_noid`, `lock_eth`, `reveal_eth`, `refund_eth`, `refund_noid`) it writes this record
/// BEFORE printing the action. The operator sends the action outside this tool, so the record is
/// the only memory that "this was already decided": while it is pending and the chain does not
/// show its effect, `tick` answers `wait` with these frozen parameters and never emits the same
/// action again (a second lock or a second funding is a second loss).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingIntent {
    /// The action kind (`lock_eth`, ...).
    pub action: String,
    /// The whole action as `tick` printed it (what the operator must use: lock id, amounts,
    /// `T_reveal`, call height, fee ...).
    pub params: Value,
    /// Unix time of the decision.
    pub decided_at: u64,
    /// The phase name when it was decided (after that tick's own events); a different phase
    /// later means the chain showed the effect or something that supersedes it.
    pub phase_at_decision: String,
    /// Parano1d tip and Ethereum block observed at the decision.
    pub noid_tip: u64,
    pub eth_block: u64,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub at: u64,
    pub event: String,
    pub from: String,
    pub to: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapFile {
    pub version: u32,
    pub role: Role,
    pub created_at: u64,
    pub public: SwapPublic,
    pub phase: Phase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_action: Option<PendingAction>,
    /// REVIEW-2 F3: the spending action `tick --apply` decided on and printed, until the chain shows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_intent: Option<PendingIntent>,
    /// REVIEW-4 R4-2: every intent `intent --cancel` dropped, with its frozen parameters (oldest first). A cancel rests on one
    /// node's view of the mempool, so the dropped send may still land: a later `lock_eth` re-uses the cancelled lock's `T_reveal`
    /// (the same lock id, so a duplicate reverts on chain) instead of choosing a fresh one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cancelled_intents: Vec<PendingIntent>,
    /// REVIEW-3 F7: the first block `eth_getLogs` searches (the HTLC deployment block, or any block before this swap
    /// started). Given once with `--eth-from-block`, stored by `tick --apply` / `claim --submit`, then used without the flag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eth_from_block: Option<u64>,
    #[serde(default)]
    pub history: Vec<HistoryEntry>,
    /// Alice only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<EncryptedSecret>,
    /// Bob only: what equivalence proof was verified before this file was created. Absent in a `poseidon` file (no proof is needed, and a
    /// present one is refused so a file cannot claim a proof it does not use).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equivalence: Option<EquivalenceAttestation>,
    /// Bob, `poseidon` kind only (review V2-10): his own client R produced and self-verified an owner authorization for a throwaway
    /// instance on this machine. The engine does not offer `lock_eth` without it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_r_selftest: Option<ClientRSelfTest>,
    /// Alice only, optional (swap wallet, piece 2a): the fresh NOID wallet this swap uses, its address, and the payout address the sweep goes to.
    /// A file made before has none and loads as it always did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<WalletRecord>,
    /// Either role, optional (swap wallet, piece 2b): the fresh Ethereum key this party uses for this swap (Alice's is `alice_receiver`, Bob's is `bob_sender`), the
    /// address it is said to have, and the Ethereum address the sweep sends what is left to. A file made before has none and loads as it always did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eth_key: Option<EthKeyRecord>,
}

/// The Ethereum swap key of one party: the key sealed under its own label, the address it is said to have (`0x` and 40 lower-case hex; `live.js`
/// recomputes it from the key at every use), and the user's own Ethereum payout address for the sweep. The associated data of the sealed blob covers
/// the address and the payout, so editing either in the file makes the blob refuse to open; `live.js sweep` reads `payout` from here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EthKeyRecord {
    pub address: String,
    pub secret: EncryptedSecret,
    pub payout: String,
}

impl EthKeyRecord {
    fn context(address: &[u8; 20], payout: &[u8; 20]) -> Vec<u8> {
        let mut v = Vec::with_capacity(40);
        v.extend_from_slice(address);
        v.extend_from_slice(payout);
        v
    }

    fn seal(key: &crate::ethkey::EthKey, payout: &[u8; 20], pass: &Passphrase, kdf: &KdfParams, public_digest: [u8; 32]) -> Result<Self, SwapFileError> {
        let address = key.address();
        let secret = EncryptedSecret::seal_labeled(key.secret(), pass, kdf, public_digest, AAD_LABEL_ETH_KEY, &Self::context(&address, payout))?;
        Ok(Self { address: crate::ethkey::address_hex(&address), secret, payout: crate::ethkey::address_hex(payout) })
    }

    fn open(&self, pass: &Passphrase, public_digest: [u8; 32]) -> Result<crate::ethkey::EthKey, SwapFileError> {
        let bad = |e: crate::ethkey::EthKeyError| SwapFileError::Invalid(format!("Ethereum key record: {e}"));
        let address = crate::ethkey::parse_address(&self.address).map_err(bad)?;
        let payout = crate::ethkey::parse_address(&self.payout).map_err(bad)?;
        let secret = self.secret.open_labeled(pass, public_digest, AAD_LABEL_ETH_KEY, &Self::context(&address, &payout))?;
        crate::ethkey::EthKey::new(secret, address).map_err(bad)
    }
}

/// The NOID swap wallet of one swap (Alice's file): a fresh master secret `m` sealed under its own label, the wallet's address
/// `Addr(Derive(m, 0))` (the stock wallet's first address, so `m` can be imported into the stock wallet), and the user's own NOID payout
/// address for the sweep. The associated data of the sealed blob includes the address and the payout, so editing either in the file makes the
/// blob refuse to open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalletRecord {
    /// `Addr(Derive(m, 0))`, bech32.
    pub address: String,
    pub secret: EncryptedSecret,
    /// Where a sweep sends what is left (bech32); `None` = the sweep is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payout: Option<String>,
}

impl WalletRecord {
    /// The bytes beside the blob that the associated data covers.
    fn context(address: &str, payout: Option<&str>) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&(address.len() as u32).to_le_bytes());
        v.extend_from_slice(address.as_bytes());
        match payout {
            Some(p) => {
                v.push(1);
                v.extend_from_slice(&(p.len() as u32).to_le_bytes());
                v.extend_from_slice(p.as_bytes());
            }
            None => v.push(0),
        }
        v
    }

    /// Seal `m` for the swap whose public digest is `public_digest`.
    pub fn seal(m: &Secret, address: &Address, payout: Option<&Address>, pass: &Passphrase, kdf: &KdfParams, public_digest: [u8; 32]) -> Result<Self, SwapFileError> {
        Self::seal_with_label(AAD_LABEL_WALLET, m, address, payout, pass, kdf, public_digest)
    }

    /// Seal `m` with a dedicated domain-separation label (for example [`AAD_LABEL_WALLET`] on ETH
    /// swap files vs [`crate::sol_swapfile::AAD_LABEL_SOL_WALLET`] on Solana swap files), binding
    /// the AEAD ciphertext to `(label, public_digest, address, payout)`.
    pub fn seal_with_label(
        label: &[u8],
        m: &Secret,
        address: &Address,
        payout: Option<&Address>,
        pass: &Passphrase,
        kdf: &KdfParams,
        public_digest: [u8; 32],
    ) -> Result<Self, SwapFileError> {
        let address = address.to_bech32();
        let payout = payout.map(Address::to_bech32);
        let secret = EncryptedSecret::seal_labeled(m, pass, kdf, public_digest, label, &Self::context(&address, payout.as_deref()))?;
        Ok(Self { address, secret, payout })
    }

    /// Open the wallet secret `m`; it must derive this record's address.
    pub fn open(&self, pass: &Passphrase, public_digest: [u8; 32]) -> Result<Secret, SwapFileError> {
        self.open_with_label(AAD_LABEL_WALLET, pass, public_digest)
    }

    /// Open the wallet secret `m` sealed under `label`; it must derive this record's address.
    pub fn open_with_label(&self, label: &[u8], pass: &Passphrase, public_digest: [u8; 32]) -> Result<Secret, SwapFileError> {
        let m = self.secret.open_labeled(pass, public_digest, label, &Self::context(&self.address, self.payout.as_deref()))?;
        if m.authority(Variant::Stock).to_bech32() != self.address {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(m)
    }
}

/// The record of a passed client-R self-test (`swap-cli self-test FILE`, also run by `new-bob` for the `poseidon` kind).
///
/// Plain words: with the `poseidon` lock Bob can claim the NOID only with his own small prover (client R); the stock wallet import cannot
/// open a lock on `Addr(s)`. Before he puts ETH into a lock he must therefore have SEEN this prover work on his machine: it built a
/// throwaway lock on a random secret, proved the claim, and verified its own proof. The record says when, and for which owner-authorization
/// version (the version switches at a height, and a proof of the old one would not do).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientRSelfTest {
    /// Unix time the self-test passed.
    pub passed_at: u64,
    /// The owner-authorization version the throwaway proof was made and verified for (`{:?}` of `OwnerAuthorizationVersion`, e.g. `V4`).
    pub auth_version: String,
    /// The Parano1d height the throwaway claim was built for (selects the version).
    pub call_height: u64,
    /// Wall time of build + prove + verify, milliseconds (information; compare with the `P_auth` budget of the design).
    pub proof_ms: u64,
    /// REVIEW-6 R6-4: the lock word (hex) of THE swap file the record was made for; a record copied from another file does not match.
    #[serde(default)]
    pub lock_word: String,
    /// REVIEW-6 R6-4: the contract version (1 or 2) of this swap; the throwaway used that version's opening and fee rule. `0` = an older record.
    #[serde(default)]
    pub contract_version: u8,
    /// REVIEW-6 R6-4: the build that ran the check ([`crate::build_id`]); the engine accepts a record only from the same string.
    #[serde(default)]
    pub build_id: String,
}

impl SwapFile {
    /// Alice's file: the secret is checked against the public section, then sealed.
    pub fn new_alice(
        public: SwapPublic,
        secret: &Secret,
        pass: &Passphrase,
        kdf: &KdfParams,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        public.check()?;
        if secret.is_public_test_vector() {
            return Err(SwapFileError::PublicTestVector);
        }
        if secret.lock_word(public.params.eth.lock_kind) != public.hashlock
            || secret.authority(public.params.variant).to_bech32() != public.claim_authority
        {
            return Err(SwapFileError::SecretMismatch);
        }
        let sealed = EncryptedSecret::seal(secret, pass, kdf, public.digest())?;
        Ok(Self {
            version: SWAP_FILE_VERSION,
            role: Role::Alice,
            created_at: now,
            public,
            phase: Phase::Alice(crate::state::AlicePhase::Created),
            pending_action: None,
            pending_intent: None,
            cancelled_intents: Vec::new(),
            eth_from_block: None,
            history: Vec::new(),
            secret: Some(sealed),
            equivalence: None,
            client_r_selftest: None,
            wallet: None,
            eth_key: None,
        })
    }

    /// [`SwapFile::new_alice`] for a swap that uses a fresh NOID swap wallet `m` (piece 2a): `public.params.alice_noid` must be the wallet's
    /// address `Addr(Derive(m, 0))`, so that the recovery authority and recipient of the contract is the wallet, and `m` must not be the
    /// claim secret (a second, different secret). `payout` is the user's own NOID address for the sweep (never the contract root nor the
    /// wallet itself).
    #[allow(clippy::too_many_arguments)]
    pub fn new_alice_with_wallet(
        public: SwapPublic,
        secret: &Secret,
        wallet_secret: &Secret,
        payout: Option<&Address>,
        pass: &Passphrase,
        kdf: &KdfParams,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        let address = wallet_secret.authority(Variant::Stock);
        if public.params.alice_noid != address.to_bech32() {
            return Err(SwapFileError::Invalid("the swap's recovery address (alice_noid) is not the swap wallet's address".into()));
        }
        if wallet_secret.bytes() == secret.bytes() || wallet_secret.is_public_test_vector() {
            return Err(SwapFileError::Invalid("the swap wallet secret must be a fresh secret of its own".into()));
        }
        if let Some(p) = payout {
            if p.to_bech32() == public.contract_root || *p == address {
                return Err(SwapFileError::Invalid("the payout address must be the user's own address, not the contract root nor the swap wallet".into()));
            }
        }
        let digest = public.digest();
        let record = WalletRecord::seal(wallet_secret, &address, payout, pass, kdf, digest)?;
        let mut file = Self::new_alice(public, secret, pass, kdf, now)?;
        file.wallet = Some(record);
        Ok(file)
    }

    /// Bob's file: no secret. The bundle must pass the structural checks, agree
    /// with Bob's own terms, and the equivalence proof must have been verified
    /// for exactly this bundle (design step 5, section 6.3). The `poseidon` lock kind has no equivalence
    /// proof: use [`SwapFile::new_bob_with`] with `None`.
    pub fn new_bob(
        public: SwapPublic,
        terms: &BobTerms,
        equivalence: &EquivalenceAttestation,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        Self::new_bob_with(public, terms, Some(equivalence), now)
    }

    /// [`SwapFile::new_bob`] for either lock kind. `sha256`: the attestation is required and checked. `poseidon`: the attestation must
    /// be ABSENT (a present one is refused, so a file cannot claim a proof it does not need); the lock word is compared with the
    /// claim authority of the opening Bob rebuilt in [`SwapPublic::check_bob_terms`].
    pub fn new_bob_with(
        public: SwapPublic,
        terms: &BobTerms,
        equivalence: Option<&EquivalenceAttestation>,
        now: u64,
    ) -> Result<Self, SwapFileError> {
        Self::new_bob_with_boundaries(public, terms, equivalence, now, params::AUTH_BOUNDARIES)
    }

    /// Testable variant of [`Self::new_bob_with`] accepting an explicit owner-authorization
    /// boundary list for `(I5)` creation gating on Bob's bundle import.
    pub fn new_bob_with_boundaries(
        public: SwapPublic,
        terms: &BobTerms,
        equivalence: Option<&EquivalenceAttestation>,
        now: u64,
        boundaries: &[u64],
    ) -> Result<Self, SwapFileError> {
        public.check()?;
        public
            .params
            .profile
            .gates()
            .check_i5_create_with_boundaries(
                public.params.h_create,
                public.params.deadline_height,
                boundaries,
            )
            .map_err(|e| SwapFileError::Invalid(e.to_string()))?;
        public.check_bob_terms(terms)?;
        match (public.params.eth.lock_kind, equivalence) {
            (LockKind::Sha256, Some(att)) => att.check(&public)?,
            (LockKind::Sha256, None) => return Err(SwapFileError::Invalid("Bob's file has no equivalence attestation".into())),
            (LockKind::Poseidon, None) => {}
            (LockKind::Poseidon, Some(_)) => {
                return Err(SwapFileError::Invalid(
                    "a poseidon swap needs no equivalence proof, and a file does not claim one it does not use: drop the receipt and the --equiv-* options".into(),
                ))
            }
        }
        Ok(Self {
            version: SWAP_FILE_VERSION,
            role: Role::Bob,
            created_at: now,
            public,
            phase: Phase::Bob(crate::state::BobPhase::Received),
            pending_action: None,
            pending_intent: None,
            cancelled_intents: Vec::new(),
            eth_from_block: None,
            history: Vec::new(),
            secret: None,
            equivalence: equivalence.cloned(),
            client_r_selftest: None,
            wallet: None,
            eth_key: None,
        })
    }

    /// Seal this party's Ethereum swap key into the file (swap wallet, piece 2b). The key's address must be the swap's own account for this role
    /// (Alice: `alice_receiver`, Bob: `bob_sender`, amendment A), `payout` is the user's own Ethereum address for the sweep: never the zero address, the
    /// key's own address, the HTLC contract or the other party's account. Alice's key must not be the claim secret nor the NOID wallet's master secret
    /// (a key that is revealed or exported must never be the one that is spent from): this opens those two with `pass` to compare. A file that already
    /// holds a key refuses.
    pub fn with_eth_key(mut self, key: &crate::ethkey::EthKey, payout: &[u8; 20], pass: &Passphrase, kdf: &KdfParams) -> Result<Self, SwapFileError> {
        let eth = &self.public.params.eth;
        let (own, other, who) = match self.role {
            Role::Alice => (eth.alice_receiver, eth.bob_sender, "alice_receiver"),
            Role::Bob => (eth.bob_sender, eth.alice_receiver, "bob_sender"),
        };
        if self.eth_key.is_some() {
            return Err(SwapFileError::Invalid("this swap file already holds an Ethereum key".into()));
        }
        if key.address() != own {
            return Err(SwapFileError::Invalid(format!("the Ethereum key's address is not the swap's {who}: the swap's Ethereum account for this role must be the key's own")));
        }
        if *payout == [0u8; 20] || *payout == own || *payout == other || *payout == eth.contract || Some(*payout) == eth.token {
            return Err(SwapFileError::Invalid("the Ethereum payout address must be the user's own address: not the zero address, not this key's address, not the other party's account, not the HTLC contract, and not the ERC-20 token contract".into()));
        }
        if self.role == Role::Alice {
            let claim = self.decrypt_secret(pass)?;
            if claim.bytes() == key.secret().bytes() {
                return Err(SwapFileError::Invalid("the Ethereum key must not be the claim secret".into()));
            }
            if self.wallet.is_some() && self.decrypt_wallet(pass)?.bytes() == key.secret().bytes() {
                return Err(SwapFileError::Invalid("the Ethereum key must not be the NOID wallet's master secret".into()));
            }
        }
        let record = EthKeyRecord::seal(key, payout, pass, kdf, self.public.digest())?;
        self.eth_key = Some(record);
        Ok(self)
    }

    /// The Ethereum swap key (a file with one only). It is bound to the file's public section, its address and its payout.
    pub fn decrypt_eth_key(&self, pass: &Passphrase) -> Result<crate::ethkey::EthKey, SwapFileError> {
        let r = self.eth_key.as_ref().ok_or_else(|| SwapFileError::Invalid("this swap file has no Ethereum swap key".into()))?;
        let key = r.open(pass, self.public.digest())?;
        if key.address() != self.eth_account() {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(key)
    }

    /// This role's own Ethereum account in the terms: `alice_receiver` for Alice, `bob_sender` for Bob.
    pub fn eth_account(&self) -> [u8; 20] {
        match self.role {
            Role::Alice => self.public.params.eth.alice_receiver,
            Role::Bob => self.public.params.eth.bob_sender,
        }
    }

    /// `dir/<first 16 hex of the hashlock>.swap.json`.
    pub fn path_for(dir: &Path, hashlock: &[u8; 32]) -> PathBuf {
        dir.join(format!("{}{}", &hex::encode(hashlock)[..16], SWAP_FILE_SUFFIX))
    }

    /// Atomic replace: write a uniquely named temporary file (`<path>.<pid>.<random>.tmp`, created
    /// new, so two writers can never share one), fsync, rename over `path`. REVIEW-2 F8.
    pub fn save(&self, path: &Path) -> Result<(), SwapFileError> {
        let text = serde_json::to_vec_pretty(self).map_err(|e| SwapFileError::Json(e.to_string()))?;
        let tmp = tmp_path(path)?;
        let written = (|| -> Result<(), SwapFileError> {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp).map_err(io_err)?;
            f.write_all(&text).map_err(io_err)?;
            f.sync_all().map_err(io_err)?;
            Ok(())
        })();
        if let Err(e) = written.and_then(|()| std::fs::rename(&tmp, path).map_err(io_err)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        // The rename is only durable once the directory entry is: a pending action or an intent saved before a send must survive a power cut. A
        // failure is an error (the caller does not go on to send). A file system that cannot sync a directory at all says so with
        // `Unsupported`/`InvalidInput`; that alone is let through.
        #[cfg(unix)]
        sync_dir(parent_dir(path)).map_err(|e| SwapFileError::Io(format!("the swap file was written but its directory could not be synced: {e}")))?;
        Ok(())
    }

    pub fn load(path: &Path) -> Result<Self, SwapFileError> {
        let text = std::fs::read(path).map_err(io_err)?;
        let file: SwapFile = serde_json::from_slice(&text).map_err(|e| SwapFileError::Json(e.to_string()))?;
        if file.version != SWAP_FILE_VERSION {
            return Err(SwapFileError::Version(file.version));
        }
        if file.phase.role() != file.role {
            return Err(SwapFileError::Invalid("phase role does not match file role".into()));
        }
        file.public.check()?;
        if let Some(sealed) = &file.secret {
            sealed.kdf.check_bounds()?;
        }
        if file.role == Role::Bob {
            match (file.public.params.eth.lock_kind, &file.equivalence) {
                (LockKind::Sha256, Some(att)) => att.check(&file.public)?,
                (LockKind::Sha256, None) => return Err(SwapFileError::Invalid("Bob's file has no equivalence attestation".into())),
                (LockKind::Poseidon, None) => {}
                (LockKind::Poseidon, Some(_)) => {
                    return Err(SwapFileError::Invalid(
                        "a poseidon swap file must not carry an equivalence attestation: no proof is used, and a file does not claim one it does not need".into(),
                    ))
                }
            }
        }
        if let Some(w) = &file.wallet {
            if file.role != Role::Alice {
                return Err(SwapFileError::Invalid("a NOID swap wallet belongs in Alice's file only".into()));
            }
            w.secret.kdf.check_bounds()?;
            if w.address != file.public.params.alice_noid {
                return Err(SwapFileError::Invalid("the swap wallet's address is not the swap's recovery address".into()));
            }
            Address::parse(&w.address).map_err(|e| SwapFileError::Invalid(format!("wallet address: {e}")))?;
            if let Some(p) = &w.payout {
                Address::parse(p).map_err(|e| SwapFileError::Invalid(format!("wallet payout address: {e}")))?;
            }
        }
        if let Some(k) = &file.eth_key {
            k.secret.kdf.check_bounds()?;
            let bad = |e: crate::ethkey::EthKeyError| SwapFileError::Invalid(format!("Ethereum key record: {e}"));
            let address = crate::ethkey::parse_address(&k.address).map_err(bad)?;
            let payout = crate::ethkey::parse_address(&k.payout).map_err(bad)?;
            if address != file.eth_account() {
                return Err(SwapFileError::Invalid("the Ethereum key's address is not this role's account in the swap's terms (alice_receiver for Alice, bob_sender for Bob)".into()));
            }
            let eth = &file.public.params.eth;
            if payout == [0u8; 20] || payout == address || payout == eth.contract || Some(payout) == eth.token {
                return Err(SwapFileError::Invalid("the Ethereum payout address is the zero address, the key's own address, the HTLC contract, or the ERC-20 token contract".into()));
            }
        }
        if file.client_r_selftest.is_some() && !(file.role == Role::Bob && file.public.params.eth.lock_kind == LockKind::Poseidon) {
            return Err(SwapFileError::Invalid("a client R self-test record belongs in Bob's poseidon file only".into()));
        }
        Ok(file)
    }

    /// The swap wallet's master secret `m` (Alice's file with a wallet only).
    pub fn decrypt_wallet(&self, pass: &Passphrase) -> Result<Secret, SwapFileError> {
        let w = self.wallet.as_ref().ok_or_else(|| SwapFileError::Invalid("this swap file has no NOID swap wallet".into()))?;
        w.open(pass, self.public.digest())
    }

    pub fn decrypt_secret(&self, pass: &Passphrase) -> Result<Secret, SwapFileError> {
        let sealed = self.secret.as_ref().ok_or(SwapFileError::NoSecret)?;
        let secret = sealed.open(pass, self.public.digest())?;
        if secret.lock_word(self.public.params.eth.lock_kind) != self.public.hashlock {
            return Err(SwapFileError::SecretMismatch);
        }
        Ok(secret)
    }

    /// Apply one event and append it to the history.
    pub fn apply(&mut self, event: &Event, now: u64) -> Result<(), InvalidTransition> {
        let next = transition(&self.phase, event)?;
        self.history.push(HistoryEntry {
            at: now,
            event: event.name(),
            from: self.phase.name(),
            to: next.name(),
        });
        self.phase = next;
        // CHAOS M3: the two log-only events of `tick --closed-by` carry the transaction and the height, which the name alone loses; the engine names them
        // in the abort reason it gives. A second entry, so that the first one keeps the plain event name every reader keys on.
        match event {
            Event::NoidClosedAfterDeadline { txid, height } => self.log(format!("noid_closed_after_deadline:{txid}:{height}"), now),
            Event::NoidClosedBeforeDeadline { txid, height } => self.log(format!("noid_closed_before_deadline:{txid}:{height}"), now),
            _ => {}
        }
        Ok(())
    }

    /// REVIEW-3 F7: remember `block` as the log-scan start. Returns `true` (and logs `eth_from_block_set:N`) only if it changed.
    pub fn set_eth_from_block(&mut self, block: u64, now: u64) -> bool {
        if self.eth_from_block == Some(block) {
            return false;
        }
        self.eth_from_block = Some(block);
        self.log(format!("eth_from_block_set:{block}"), now);
        true
    }

    /// Record a passed client R self-test (Bob, `poseidon` kind only; any other file refuses it).
    pub fn record_client_r_selftest(&mut self, record: ClientRSelfTest, now: u64) -> Result<(), SwapFileError> {
        if !(self.role == Role::Bob && self.public.params.eth.lock_kind == LockKind::Poseidon) {
            return Err(SwapFileError::Invalid("the client R self-test belongs to Bob's file of a poseidon swap".into()));
        }
        // REVIEW-6 R6-4: a record is kept only for the swap it was made for (the engine checks the same fields again at the lock decision).
        if record.lock_word != hex::encode(self.public.hashlock) || record.contract_version != self.public.params.contract_version.number() {
            return Err(SwapFileError::Invalid("the client R self-test record is for another lock word or contract version than this file's".into()));
        }
        self.client_r_selftest = Some(record);
        self.log("client_r_selftest_passed", now);
        Ok(())
    }

    /// REVIEW-7 R7-2: forget the self-test record. `swap-cli self-test` calls this and SAVES before it proves anything, so a run that fails
    /// (or is killed halfway) leaves no valid record behind: an earlier pass must not vouch for a client R the operator has just seen fail.
    /// Returns whether a record was removed (that is logged as `client_r_selftest_cleared`).
    pub fn clear_client_r_selftest(&mut self, now: u64) -> bool {
        if self.client_r_selftest.take().is_some() {
            self.log("client_r_selftest_cleared", now);
            true
        } else {
            false
        }
    }

    pub fn set_pending(&mut self, action: PendingAction) {
        self.pending_action = Some(action);
    }

    pub fn clear_pending(&mut self) {
        self.pending_action = None;
    }

    /// Append a log-only history entry (no phase change), e.g. `intent_decided:lock_eth`.
    pub fn log(&mut self, event: impl Into<String>, now: u64) {
        let name = self.phase.name();
        self.history.push(HistoryEntry { at: now, event: event.into(), from: name.clone(), to: name });
    }
}

/// Replace `path` atomically with `bytes`, the way [`SwapFile::save`] does: a uniquely named temporary file (created new, mode 600 on Unix),
/// `fsync`, rename, then a sync of the directory. A failed directory sync is an error: the caller does not go on to send.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), SwapFileError> {
    let tmp = tmp_path(path)?;
    let written = (|| -> Result<(), SwapFileError> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(io_err)?;
        f.write_all(bytes).map_err(io_err)?;
        f.sync_all().map_err(io_err)?;
        Ok(())
    })();
    if let Err(e) = written.and_then(|()| std::fs::rename(&tmp, path).map_err(io_err)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    #[cfg(unix)]
    sync_dir(parent_dir(path)).map_err(|e| SwapFileError::Io(format!("{} was written but its directory could not be synced: {e}", path.display())))?;
    Ok(())
}

/// [`atomic_write`] that never replaces a file: the bytes are written and synced under a temporary name, then linked to `path`, which fails when
/// `path` exists (also when it appeared after the caller looked). Where the file system has no hard links, the final name is created exclusively
/// and written in place.
pub(crate) fn atomic_write_new(path: &Path, bytes: &[u8]) -> Result<(), SwapFileError> {
    let exists = || SwapFileError::Io(format!("{} already exists; it is never overwritten", path.display()));
    let tmp = tmp_path(path)?;
    let open_new = |p: &Path| -> Result<std::fs::File, std::io::Error> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        opts.open(p)
    };
    // A temporary name that cannot be removed is never ignored: it is a second name of the same bytes (a key or a wallet file).
    let left_over = |what: &str| -> String {
        match std::fs::remove_file(&tmp) {
            Ok(()) => String::new(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => format!("; {what} {} could not be removed ({e}): remove it by hand", tmp.display()),
        }
    };
    let written = (|| -> Result<(), std::io::Error> {
        let mut f = open_new(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        return Err(SwapFileError::Io(format!("{}: {e}{}", path.display(), left_over("the temporary file"))));
    }
    let linked = std::fs::hard_link(&tmp, path);
    let removal = left_over("the temporary name");
    match linked {
        Ok(()) => {
            if !removal.is_empty() {
                // the file exists under both names: say so, so that nobody keeps a second copy of a key by accident
                return Err(SwapFileError::Io(format!("{} was written{removal}", path.display())));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(SwapFileError::Io(format!("{}{removal}", exists()))),
        Err(_) => {
            if !removal.is_empty() {
                return Err(SwapFileError::Io(format!("{} was not written{removal}", path.display())));
            }
            let mut f = open_new(path).map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { exists() } else { io_err(e) })?;
            if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
                drop(f);
                let _ = std::fs::remove_file(path);
                return Err(io_err(e));
            }
        }
    }
    #[cfg(unix)]
    sync_dir(parent_dir(path)).map_err(|e| SwapFileError::Io(format!("{} was written but its directory could not be synced: {e}", path.display())))?;
    Ok(())
}

/// `<path>.<pid>.<8 random hex>.tmp`: unique per writer (REVIEW-2 F8).
fn tmp_path(path: &Path) -> Result<PathBuf, SwapFileError> {
    let mut rnd = [0u8; 4];
    getrandom::getrandom(&mut rnd).map_err(|e| SwapFileError::Crypto(e.to_string()))?;
    let mut s = path.as_os_str().to_os_string();
    s.push(format!(".{}.{}.tmp", std::process::id(), hex::encode(rnd)));
    Ok(PathBuf::from(s))
}

/// An exclusive advisory lock on one swap file for the duration of a command (REVIEW-2 F8):
/// `<swap file>.lock` is opened (created if needed) and locked with the operating system's
/// file lock (`File::try_lock`: `flock` on Unix, `LockFileEx` on Windows). The lock dies with
/// the process, so a crash leaves no stale lock; the `.lock` file itself is harmless and stays.
/// Taken by every command that may save the file (`tick --apply`, `claim`, `intent --cancel`).
#[derive(Debug)]
pub struct SwapLock {
    _file: std::fs::File,
    path: PathBuf,
}

impl SwapLock {
    /// Wait up to `wait` for the lock, then fail with a plain message.
    pub fn acquire(swap_file: &Path, wait: std::time::Duration) -> Result<Self, SwapFileError> {
        let mut s = swap_file.as_os_str().to_os_string();
        s.push(".lock");
        let path = PathBuf::from(s);
        let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(io_err)?;
        let start = std::time::Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { _file: file, path }),
                Err(std::fs::TryLockError::WouldBlock) => {
                    if start.elapsed() >= wait {
                        return Err(SwapFileError::Io(format!(
                            "{} is in use by another swap-cli command (lock file {}); wait for it to finish, then run this again",
                            swap_file.display(),
                            path.display()
                        )));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                Err(std::fs::TryLockError::Error(e)) => return Err(io_err(e)),
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// `try_compile_htlc` (v1) or `try_compile_htlc_v2` (v2) with a panic turned into an error (REVIEW-2 F13).
/// The harness (outside this crate) still has an `expect` on the Pruv compile; parameters here come from a
/// bundle, so a panic there must never take the tool down mid-command.
pub(crate) fn compile_guarded(
    version: ContractVersion,
    hashlock: Address,
    receiver: Address,
    sender: Address,
    deadline: u64,
    max_fee: u64,
) -> Result<ObjectOpening, SwapFileError> {
    let r = std::panic::catch_unwind(|| match version {
        ContractVersion::V1 => htlc_harness::try_compile_htlc(hashlock, receiver, sender, deadline, max_fee),
        ContractVersion::V2 => htlc_harness::try_compile_htlc_v2(hashlock, receiver, sender, deadline, max_fee),
    });
    match r {
        Ok(Ok(opening)) => Ok(opening),
        Ok(Err(e)) => Err(SwapFileError::Invalid(format!("tool guard: {e}"))),
        Err(_) => Err(SwapFileError::Invalid("the contract compiler panicked on these parameters".into())),
    }
}

/// Which of the two contracts `opening` is: rebuilt from its own policy fields (claim authority, claim
/// recipient, recovery authority, deadline, `max_fee`) with each version's program and compared whole.
/// `None` when it is neither (a foreign program, or a policy that does not fit the swap shape). The
/// client builders use this so that a caller who hands them a bare opening still gets the right fee rule.
pub fn detect_contract_version(opening: &ObjectOpening) -> Option<ContractVersion> {
    [ContractVersion::V1, ContractVersion::V2].into_iter().find(|v| {
        opening.recovery_recipient == opening.recovery_authority
            && compile_guarded(*v, opening.claim_authority, opening.claim_recipient, opening.recovery_authority, opening.deadline, opening.rules.max_fee)
                .is_ok_and(|rebuilt| &rebuilt == opening)
    })
}

/// T9: a registry of hashlocks already used, so a secret is never reused across swaps. A line is a hex hashlock,
/// optionally followed by a role (`alice` or `bob`); nothing else is stored (never a secret, a path or an address). A third field
/// (written by an earlier build) is read and ignored.
///
/// Two kinds of file use this type. The run folder's own `hashlocks.txt` (and a file given with `--registry`) is
/// role-blind: a hashlock on any line refuses. The per-machine file (G5, see [`machine_registry_path`]) is written with a
/// role: Alice's file and Bob's file for one swap may share a machine (a single-machine rehearsal), so a hashlock recorded
/// for `alice` does not refuse `bob`, but a second `alice` or a second `bob` on the same hashlock is refused (a line
/// without a role refuses either). There is no retry allowance: any hit refuses.
pub struct HashlockRegistry {
    path: PathBuf,
    role: Option<String>,
    /// Create the directory of the file (mode 700 on Unix) on the first write: the per-machine file only.
    create_dir: bool,
}

impl HashlockRegistry {
    pub fn new(path: PathBuf) -> Self {
        Self { path, role: None, create_dir: false }
    }

    /// The per-machine registry at `path`, for `role` (`alice` or `bob`).
    pub fn for_machine(path: PathBuf, role: &str) -> Self {
        Self { path, role: Some(role.to_string()), create_dir: true }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Is this the per-machine registry (the one that carries roles)?
    pub fn is_machine(&self) -> bool {
        self.role.is_some()
    }

    pub fn contains(&self, hashlock: &[u8; 32]) -> Result<bool, SwapFileError> {
        let h = hex::encode(hashlock);
        match std::fs::read_to_string(&self.path) {
            Ok(text) => Ok(text.lines().any(|l| {
                let mut t = l.split_whitespace();
                t.next() == Some(h.as_str()) && match (&self.role, t.next()) {
                    (Some(mine), Some(theirs)) => mine == theirs,
                    _ => true,
                }
            })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_err(e)),
        }
    }

    /// Record the hashlock, refusing if it is already there (under a sibling lock file to prevent concurrent lost updates).
    pub fn register(&self, hashlock: &[u8; 32]) -> Result<(), SwapFileError> {
        self.ensure_dir()?;
        let _lock = SwapLock::acquire(&self.path, std::time::Duration::from_secs(5))?;
        if self.contains(hashlock)? {
            return Err(SwapFileError::HashlockReused);
        }
        self.append_unlocked(hashlock)
    }

    /// M-10: atomically check and record `hashlock` across all `registries` while holding
    /// canonical-path-ordered `SwapLock`s on every distinct registry path, preventing TOCTOU
    /// races across concurrent runs. Returns `Err((index, err))` identifying the failing registry.
    pub fn register_all(registries: &[&HashlockRegistry], hashlock: &[u8; 32]) -> Result<(), (usize, SwapFileError)> {
        if registries.is_empty() {
            return Ok(());
        }
        for (i, reg) in registries.iter().enumerate() {
            reg.ensure_dir().map_err(|e| (i, e))?;
        }
        let canonical_key = |p: &Path| -> PathBuf {
            let parent = p.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
            let canon_parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            match p.file_name() {
                Some(name) => canon_parent.join(name),
                None => std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()),
            }
        };
        let mut keyed: Vec<(PathBuf, usize)> = registries
            .iter()
            .enumerate()
            .map(|(i, reg)| (canonical_key(&reg.path), i))
            .collect();
        keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let mut locks: Vec<SwapLock> = Vec::with_capacity(keyed.len());
        let mut last_key: Option<PathBuf> = None;
        for (key, idx) in &keyed {
            if last_key.as_ref() == Some(key) {
                continue;
            }
            let lock = SwapLock::acquire(&registries[*idx].path, std::time::Duration::from_secs(5))
                .map_err(|e| (*idx, e))?;
            locks.push(lock);
            last_key = Some(key.clone());
        }
        for (i, reg) in registries.iter().enumerate() {
            if reg.contains(hashlock).map_err(|e| (i, e))? {
                return Err((i, SwapFileError::HashlockReused));
            }
        }
        for (i, reg) in registries.iter().enumerate() {
            reg.append_unlocked(hashlock).map_err(|e| (i, e))?;
        }
        drop(locks);
        Ok(())
    }

    fn ensure_dir(&self) -> Result<(), SwapFileError> {
        if self.create_dir {
            if let Some(dir) = self.path.parent().filter(|d| !d.as_os_str().is_empty() && !d.exists()) {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt as _;
                    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(io_err)?;
                }
                #[cfg(not(unix))]
                std::fs::create_dir_all(dir).map_err(io_err)?;
            }
        }
        Ok(())
    }

    /// Write the line without the reuse check (the caller has checked every registry it uses before writing any of them). The whole new
    /// content goes to a temporary file in the same directory (mode 600 on Unix, synced) and is renamed over the registry under a sibling
    /// lock file, then the parent directory is synced so a crash never loses the entry.
    pub fn append(&self, hashlock: &[u8; 32]) -> Result<(), SwapFileError> {
        self.ensure_dir()?;
        let _lock = SwapLock::acquire(&self.path, std::time::Duration::from_secs(5))?;
        self.append_unlocked(hashlock)
    }

    fn append_unlocked(&self, hashlock: &[u8; 32]) -> Result<(), SwapFileError> {
        let mut text = match std::fs::read_to_string(&self.path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(io_err(e)),
        };
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        match &self.role {
            Some(role) => text.push_str(&format!("{} {role}\n", hex::encode(hashlock))),
            None => text.push_str(&format!("{}\n", hex::encode(hashlock))),
        }
        let tmp = tmp_path(&self.path)?;
        let written = (|| -> Result<(), SwapFileError> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                options.mode(0o600);
            }
            let mut f = options.open(&tmp).map_err(io_err)?;
            f.write_all(text.as_bytes()).map_err(io_err)?;
            f.sync_all().map_err(io_err)?;
            drop(f);
            std::fs::rename(&tmp, &self.path).map_err(io_err)?;
            // the directory entry is only durable once the directory is synced (the function exists on unix only, as at the other renames)
            #[cfg(unix)]
            sync_dir(parent_dir(&self.path)).map_err(io_err)?;
            Ok(())
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written
    }
}

/// G5: where the per-machine hashlock registry lives, from the environment: `$NOID_SWAP_HOME/hashlocks.txt` when `NOID_SWAP_HOME` is set
/// (the override the tests use so they never touch a real home; it names the directory itself), else `$HOME/.noid-swap/hashlocks.txt`
/// (`%USERPROFILE%` on Windows when `HOME` is unset). `None` when there is no home: the caller falls back to the run folder and says so.
pub fn machine_registry_path() -> Option<PathBuf> {
    machine_registry_path_from(std::env::var_os("NOID_SWAP_HOME"), std::env::var_os("HOME"), std::env::var_os("USERPROFILE"))
}

/// [`machine_registry_path`] on given values (an empty value counts as unset).
pub fn machine_registry_path_from(swap_home: Option<std::ffi::OsString>, home: Option<std::ffi::OsString>, userprofile: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let non_empty = |v: Option<std::ffi::OsString>| v.filter(|v| !v.is_empty());
    if let Some(dir) = non_empty(swap_home) {
        return Some(PathBuf::from(dir).join("hashlocks.txt"));
    }
    let home = non_empty(home).or_else(|| if cfg!(windows) { non_empty(userprofile) } else { None })?;
    Some(PathBuf::from(home).join(".noid-swap").join("hashlocks.txt"))
}

/// G5: how the per-machine registry is named in anything printed (stderr ends up in log files that are shared): the literal
/// `$NOID_SWAP_HOME/hashlocks.txt` when that override is set, else `~/.noid-swap/hashlocks.txt`. Never the expanded path, which holds the user name.
pub fn machine_registry_display() -> &'static str {
    if std::env::var_os("NOID_SWAP_HOME").is_some_and(|v| !v.is_empty()) {
        "$NOID_SWAP_HOME/hashlocks.txt"
    } else {
        "~/.noid-swap/hashlocks.txt"
    }
}

// ---------------------------------------------------------------- test support

/// A complete, guard-passing public section for tests: fresh secret, Alice
/// and Bob addresses from the harness cast, `h_create` after the trial start.
pub fn example_public(secret: &Secret, variant: Variant) -> SwapPublic {
    example_public_with(secret, variant, ProfileName::Production)
}

/// [`example_public`] under a named profile. The rehearsal one runs on chain id 31337 (the only chain
/// that profile allows), production on 1 and sepolia on 11155111 (the only chains those profiles allow); all use
/// 10 NOID and 0.01 ETH, which the caps accept.
pub fn example_public_with(secret: &Secret, variant: Variant, profile: ProfileName) -> SwapPublic {
    let lock_kind = LockKind::Sha256;
    let asset = profile.native_asset();
    let cast = htlc_harness::Cast::new();
    SwapPublic::build_with_profile(
        secret,
        variant,
        profile,
        &cast.alice,
        &cast.bob,
        10_000_000,
        5_800,
        300_000,
        EthParams {
            chain_id: profile.default_chain_id(),
            contract: if lock_kind == LockKind::Poseidon && profile.is_mainnet() {
                params::pinned_htlc_address(profile, asset).expect("mainnet poseidon pinned contract")
            } else {
                [0x11; 20]
            },
            code_hash: Some(params::code_hash_for_profile_asset(profile, lock_kind, asset).expect("native code hash")),
            lock_kind,
            asset,
            token: None,
            amount_wei: 10u128.pow(16),
            alice_receiver: [0xa1; 20],
            bob_sender: [0xb0; 20],
        },
    )
    .expect("example public section builds")
}

/// [`example_public_with`] for a given contract version (production profile unless `profile` says otherwise).
pub fn example_public_v(secret: &Secret, variant: Variant, contract_version: ContractVersion) -> SwapPublic {
    example_public_opts(secret, variant, ProfileName::Production, contract_version)
}

/// [`example_public`] under a named profile and contract version.
pub fn example_public_opts(secret: &Secret, variant: Variant, profile: ProfileName, contract_version: ContractVersion) -> SwapPublic {
    example_public_kind(secret, variant, profile, contract_version, LockKind::Sha256)
}

/// [`example_public_opts`] for a given Ethereum lock kind (`poseidon`: raw variant only, the lock word is `Addr(s)`, the pin is the V2 code hash).
pub fn example_public_kind(secret: &Secret, variant: Variant, profile: ProfileName, contract_version: ContractVersion, lock_kind: LockKind) -> SwapPublic {
    let cast = htlc_harness::Cast::new();
    let asset = profile.native_asset();
    SwapPublic::build_with_options(
        secret,
        variant,
        profile,
        contract_version,
        &cast.alice,
        &cast.bob,
        10_000_000,
        5_800,
        300_000,
        EthParams {
            chain_id: profile.default_chain_id(),
            contract: if lock_kind == LockKind::Poseidon && profile.is_mainnet() {
                params::pinned_htlc_address(profile, asset).expect("mainnet poseidon pinned contract")
            } else {
                [0x11; 20]
            },
            code_hash: Some(params::code_hash_for_profile_asset(profile, lock_kind, asset).expect("native code hash")),
            lock_kind,
            asset,
            token: None,
            amount_wei: 10u128.pow(16),
            alice_receiver: [0xa1; 20],
            bob_sender: [0xb0; 20],
        },
    )
    .expect("example public section builds")
}

/// Example ERC-20 (`usdt` or `usdc`, `poseidon` lock kind, raw variant) public section for tests: 10 USDT/USDC in profile-native base units.
pub fn example_public_erc20(secret: &Secret, profile: ProfileName, contract_version: ContractVersion, asset: EthAsset) -> SwapPublic {
    let cast = htlc_harness::Cast::new();
    let token = params::allowed_token_address(profile, asset);
    let decimals = asset.decimals_for_profile(profile);
    SwapPublic::build_with_options(
        secret,
        Variant::Raw,
        profile,
        contract_version,
        &cast.alice,
        &cast.bob,
        10_000_000,
        5_800,
        300_000,
        EthParams {
            chain_id: profile.default_chain_id(),
            contract: if profile.is_mainnet() {
                params::pinned_htlc_address(profile, asset).expect("mainnet erc20 pinned contract")
            } else {
                [0x11; 20]
            },
            code_hash: Some(params::code_hash_for_profile_asset(profile, LockKind::Poseidon, asset).expect("erc20 poseidon code hash")),
            lock_kind: LockKind::Poseidon,
            asset,
            token,
            amount_wei: 10u128 * 10u128.pow(u32::from(decimals)),
            alice_receiver: [0xa1; 20],
            bob_sender: [0xb0; 20],
        },
    )
    .expect("example ERC-20 public section builds")
}

/// Bob's terms matching [`example_public`].
pub fn example_bob_terms(public: &SwapPublic) -> BobTerms {
    BobTerms {
        variant: public.params.variant,
        profile: public.params.profile,
        contract_version: public.params.contract_version,
        lock_kind: public.params.eth.lock_kind,
        eth_asset: public.params.eth.asset,
        eth_token: public.params.eth.token,
        bob_noid: Address::parse(&public.params.bob_noid).expect("bob address"),
        amount_micronoid: public.params.amount_micronoid,
        eth_chain_id: public.params.eth.chain_id,
        eth_contract: public.params.eth.contract,
        eth_code_hash: public.params.eth.code_hash.expect("example_public pins a code hash"),
        eth_amount_wei: public.params.eth.amount_wei,
        bob_sender: public.params.eth.bob_sender,
    }
}

/// An attestation that matches [`example_public`] (tests only: no receipt was really verified; it is shaped like the
/// `receipt` one so it passes `check` under every profile, REVIEW-3 F2).
pub fn example_attestation(public: &SwapPublic) -> EquivalenceAttestation {
    let journal = public.expected_equivalence_journal().expect("journal").to_vec();
    EquivalenceAttestation {
        source: AttestationSource::Receipt,
        journal,
        image_id: params::EQUIV_IMAGE_ID,
        pinned_image_id: params::EQUIV_IMAGE_ID,
        receipt_path: Some("example.receipt".into()),
        receipt_sha256: Some([0x5a; 32]),
        verified_at: Some(1_794_312_000),
    }
}

/// Bob's file for tests: terms and attestation derived from the bundle itself.
/// A `poseidon` bundle has no attestation, and the file carries a client R self-test record (tests only: nothing was proved).
pub fn example_bob_file(public: SwapPublic, now: u64) -> Result<SwapFile, SwapFileError> {
    let terms = example_bob_terms(&public);
    if public.params.eth.lock_kind == LockKind::Poseidon {
        let selftest = example_selftest(&public, now);
        let mut file = SwapFile::new_bob_with(public, &terms, None, now)?;
        file.client_r_selftest = Some(selftest);
        return Ok(file);
    }
    let att = example_attestation(&public);
    SwapFile::new_bob(public, &terms, &att, now)
}

/// A self-test record as a passed `swap-cli self-test` would write it for the current owner-authorization version (tests only).
pub fn example_selftest(public: &SwapPublic, now: u64) -> ClientRSelfTest {
    let call_height = params::V2_1_ACTIVATION_HEIGHT + 1_000;
    ClientRSelfTest {
        passed_at: now,
        auth_version: format!("{:?}", params::auth_version_at(call_height)),
        call_height,
        proof_ms: 1_500,
        lock_word: hex::encode(public.hashlock),
        contract_version: public.params.contract_version.number(),
        build_id: crate::build_id(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_new_file_is_never_written_over_an_existing_one_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key.json");
        atomic_write_new(&path, b"first").unwrap();
        let err = atomic_write_new(&path, b"second").unwrap_err().to_string();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        let names: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec!["key.json".to_string()], "no temporary file is left behind");
    }

    use super::*;
    use crate::state::{AlicePhase, BobPhase};
    use crate::watch::NoidInstance;

    #[cfg(unix)]
    #[test]
    fn a_failed_directory_sync_is_an_error_and_only_an_unsupported_one_is_let_through() {
        use std::io::{Error, ErrorKind};
        // A directory that exists syncs; one that does not is an error (the save must fail, not pretend the rename is durable).
        let dir = tempfile::tempdir().unwrap();
        sync_dir(dir.path()).unwrap();
        let gone = dir.path().join("not-there");
        assert_eq!(sync_dir(&gone).unwrap_err().kind(), ErrorKind::NotFound);
        // A bare file name (`swap-cli claim bob.swap.json`) has the empty path as its parent, which cannot be opened: the current directory is meant.
        assert_eq!(parent_dir(Path::new("alice.swap.json")), Path::new("."));
        assert_eq!(parent_dir(Path::new("./alice.swap.json")), Path::new("."));
        assert_eq!(parent_dir(Path::new("runs/alice.swap.json")), Path::new("runs"));
        assert_eq!(parent_dir(Path::new("/alice.swap.json")), Path::new("/"));
        sync_dir(parent_dir(Path::new("alice.swap.json"))).unwrap();
        // The classification: a file system that cannot sync a directory says Unsupported or InvalidInput; an I/O error does not.
        assert!(dir_sync_unsupported(&Error::from(ErrorKind::Unsupported)));
        assert!(dir_sync_unsupported(&Error::from(ErrorKind::InvalidInput)));
        for kind in [ErrorKind::Other, ErrorKind::PermissionDenied, ErrorKind::NotFound, ErrorKind::OutOfMemory, ErrorKind::BrokenPipe] {
            assert!(!dir_sync_unsupported(&Error::from(kind)), "{kind:?}");
        }
    }

    fn fresh() -> Secret {
        Secret::generate().unwrap()
    }

    #[test]
    fn build_and_check_public_section() {
        let s = fresh();
        let p = example_public(&s, Variant::Raw);
        assert_eq!(p.params.deadline_height, 300_738);
        assert_eq!(p.params.lock_by_height, 300_107);
        assert_eq!(p.params.max_fee_micronoid, 50_000);
        assert_eq!(p.opening_hex.len(), 2 * noid_tx::experimental_object::OPENING_BYTES);
        assert_eq!(p.claim_authority, s.authority(Variant::Raw).to_bech32());
        assert_eq!(p.check(), Ok(()));
        // Stock variant: the authority is Addr(Derive(m, 0)).
        let ps = example_public(&s, Variant::Stock);
        assert_eq!(ps.claim_authority, s.authority(Variant::Stock).to_bech32());
        assert_ne!(ps.opening_hex, p.opening_hex);
        // Tampering with a committed field is caught by the byte-for-byte rebuild.
        let mut bad = p.clone();
        bad.params.max_fee_micronoid = 60_000;
        assert!(matches!(bad.check(), Err(SwapFileError::Invalid(_))));
        let mut bad = p.clone();
        bad.params.bob_noid = p.params.alice_noid.clone();
        assert!(matches!(bad.check(), Err(SwapFileError::Invalid(_))));
        // The public test vector is refused at build time.
        let cast = htlc_harness::Cast::new();
        let r = SwapPublic::build(
            &Secret::from_bytes(htlc_harness::seq_bytes(0)),
            Variant::Raw,
            &cast.alice,
            &cast.bob,
            10_000_000,
            5_800,
            300_000,
            p.params.eth.clone(),
        );
        assert_eq!(r.unwrap_err(), SwapFileError::PublicTestVector);
        // A creation height before the trial start is refused (I5).
        let r = SwapPublic::build(&s, Variant::Raw, &cast.alice, &cast.bob, 10_000_000, 5_800, 279_000, p.params.eth.clone());
        assert!(matches!(r, Err(SwapFileError::Invalid(_))));
    }

    #[test]
    fn secret_seals_and_opens_only_with_the_right_passphrase_and_public_section() {
        let s = fresh();
        let p = example_public(&s, Variant::Raw);
        let pass = Passphrase::new("correct horse");
        let kdf = KdfParams::fast_for_tests();
        let file = SwapFile::new_alice(p.clone(), &s, &pass, &kdf, 1).unwrap();
        assert_eq!(file.decrypt_secret(&pass).unwrap(), s);
        assert_eq!(file.decrypt_secret(&Passphrase::new("wrong")).unwrap_err(), SwapFileError::WrongPassphrase);
        // A different (valid) public section under the same ciphertext is refused.
        let mut swapped = file.clone();
        swapped.public = example_public(&fresh(), Variant::Raw);
        assert_eq!(swapped.decrypt_secret(&pass).unwrap_err(), SwapFileError::PublicSectionModified);
        // A flipped ciphertext byte fails authentication.
        let mut tampered = file.clone();
        let sealed = tampered.secret.as_mut().unwrap();
        let mut ct = hex::decode(&sealed.ciphertext).unwrap();
        ct[3] ^= 1;
        sealed.ciphertext = hex::encode(ct);
        assert_eq!(tampered.decrypt_secret(&pass).unwrap_err(), SwapFileError::WrongPassphrase);
        // The wrong secret for this public section is refused at creation.
        let other = fresh();
        assert_eq!(
            SwapFile::new_alice(p, &other, &pass, &kdf, 1).unwrap_err(),
            SwapFileError::SecretMismatch
        );
        // The file text never contains the secret in clear.
        let text = serde_json::to_string(&file).unwrap();
        assert!(!text.contains(&hex::encode(s.bytes())));
    }

    #[test]
    fn save_is_atomic_and_load_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let s = fresh();
        let p = example_public(&s, Variant::Raw);
        let pass = Passphrase::new("pw");
        let mut file = SwapFile::new_alice(p, &s, &pass, &KdfParams::fast_for_tests(), 1).unwrap();
        let path = SwapFile::path_for(dir.path(), &file.public.hashlock);
        assert!(path.to_string_lossy().ends_with(".swap.json"));
        file.save(&path).unwrap();
        let leftovers = std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).count();
        assert_eq!(leftovers, 0, "no temp file left behind");
        let loaded = SwapFile::load(&path).unwrap();
        assert_eq!(loaded, file);
        assert_eq!(loaded.decrypt_secret(&pass).unwrap(), s);
        // Phase changes are persisted with their history.
        let inst = NoidInstance { slot_index: 1, creation_id: 1, amount_micronoid: 10_000_000 };
        file.apply(&Event::NoidInstanceSeen { instance: inst.clone(), tip: 300_005 }, 2).unwrap();
        file.set_pending(PendingAction { kind: "wait".into(), created_at: 2, attempt: 1, maybe_sent: true, detail: Value::Null });
        file.save(&path).unwrap();
        let loaded = SwapFile::load(&path).unwrap();
        assert_eq!(loaded.phase, Phase::Alice(AlicePhase::Funded { instance: inst, seen_at_tip: 300_005 }));
        assert_eq!(loaded.history.len(), 1);
        assert_eq!(loaded.history[0].to, "funded");
        assert_eq!(loaded.pending_action.as_ref().unwrap().kind, "wait");
        // An unsupported version is refused.
        let mut v = serde_json::to_value(&loaded).unwrap();
        v["version"] = Value::from(99);
        std::fs::write(&path, serde_json::to_vec(&v).unwrap()).unwrap();
        assert_eq!(SwapFile::load(&path).unwrap_err(), SwapFileError::Version(99));
    }

    #[test]
    fn bob_file_has_no_secret_and_checks_the_bundle() {
        let s = fresh();
        let p = example_public(&s, Variant::Raw);
        let file = example_bob_file(p.clone(), 5).unwrap();
        assert_eq!(file.phase, Phase::Bob(BobPhase::Received));
        assert_eq!(file.decrypt_secret(&Passphrase::new("x")).unwrap_err(), SwapFileError::NoSecret);
        assert!(file.equivalence.is_some());
        let mut bad = p.clone();
        bad.contract_root = "o1qqqq".into();
        assert!(matches!(example_bob_file(bad, 5), Err(SwapFileError::Invalid(_))));
        // A file saved without the attestation is refused on load.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("b.swap.json");
        let mut stripped = file.clone();
        stripped.equivalence = None;
        stripped.save(&path).unwrap();
        assert!(matches!(SwapFile::load(&path), Err(SwapFileError::Invalid(_))));
    }

    #[test]
    fn bob_refuses_a_bundle_that_disagrees_with_his_terms() {
        let s = fresh();
        let p = example_public(&s, Variant::Raw);
        let att = example_attestation(&p);
        let ok = example_bob_terms(&p);
        assert!(SwapFile::new_bob(p.clone(), &ok, &att, 1).is_ok());
        // Alice swapped the payout address for her own: the bundle is self-consistent but not Bob's deal.
        let cast = htlc_harness::Cast::new();
        let mut terms = ok.clone();
        terms.bob_noid = cast.alice;
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("bob_noid")));
        let mut terms = ok.clone();
        terms.eth_amount_wei += 1;
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("amount_wei")));
        let mut terms = ok.clone();
        terms.eth_contract = [0xdd; 20];
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("contract")));
        let mut terms = ok.clone();
        terms.bob_sender = [0xdd; 20];
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("bob_sender")));
        let mut terms = ok.clone();
        terms.variant = Variant::Stock;
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("variant")));
        let mut terms = ok.clone();
        terms.eth_chain_id = 11_155_111;
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &att, 1), Err(SwapFileError::Invalid(m)) if m.contains("chain_id")));
        // The equivalence attestation must be for THIS bundle and the pinned image id.
        let mut wrong_journal = att.clone();
        wrong_journal.journal[1] ^= 1;
        assert!(matches!(SwapFile::new_bob(p.clone(), &ok, &wrong_journal, 1), Err(SwapFileError::Invalid(m)) if m.contains("journal")));
        let mut wrong_image = att.clone();
        wrong_image.image_id = [0x11; 32];
        assert!(matches!(SwapFile::new_bob(p.clone(), &ok, &wrong_image, 1), Err(SwapFileError::Invalid(m)) if m.contains("image id")));
        // The journal is variant || H || A.
        let j = p.expected_equivalence_journal().unwrap();
        assert_eq!(j[0], 0);
        assert_eq!(&j[1..33], &p.hashlock);
        assert_eq!(&j[33..], &p.authority().unwrap().0);
    }


    #[test]
    fn check_refuses_a_typed_attestation_outside_rehearsal_and_a_pin_that_is_not_the_constant() {
        // REVIEW-3 F2.
        for profile in [ProfileName::Production, ProfileName::Sepolia, ProfileName::Rehearsal] {
            let p = example_public_with(&fresh(), Variant::Raw, profile);
            let journal = p.expected_equivalence_journal().unwrap().to_vec();
            let typed = EquivalenceAttestation::typed(journal, params::EQUIV_IMAGE_ID, params::EQUIV_IMAGE_ID);
            match profile {
                ProfileName::Rehearsal => typed.check(&p).unwrap(),
                _ => assert!(
                    matches!(typed.check(&p), Err(SwapFileError::Invalid(m)) if m.contains("rehearsal profile") && m.contains("--receipt")),
                    "{profile}"
                ),
            }
            // The receipt-shaped example passes under every profile, with the constant image id.
            let receipt = example_attestation(&p);
            assert_eq!(receipt.pinned_image_id, params::EQUIV_IMAGE_ID);
            receipt.check(&p).unwrap();
            // A pin that is not the constant is refused even when image_id == pinned (a file from another build).
            let mut other = receipt.clone();
            other.image_id = [0x11; 32];
            other.pinned_image_id = [0x11; 32];
            assert!(
                matches!(other.check(&p), Err(SwapFileError::Invalid(m)) if m.contains("pinned image id") && m.contains("compiled into this tool")),
                "{profile}"
            );
            // ... and so is `new_bob` and a Bob file on disk carrying it.
            assert!(SwapFile::new_bob(p.clone(), &example_bob_terms(&p), &other, 1).is_err());
        }
    }

    #[test]
    fn load_refuses_a_bob_file_with_a_typed_attestation_outside_rehearsal() {
        // REVIEW-3 F2: a file written by an older build (typed, production) fails closed on load.
        let dir = tempfile::tempdir().unwrap();
        let p = example_public(&fresh(), Variant::Raw);
        let mut file = example_bob_file(p.clone(), 5).unwrap();
        file.equivalence = Some(EquivalenceAttestation::typed(
            p.expected_equivalence_journal().unwrap().to_vec(),
            params::EQUIV_IMAGE_ID,
            params::EQUIV_IMAGE_ID,
        ));
        let path = dir.path().join("old.swap.json");
        file.save(&path).unwrap();
        assert!(matches!(SwapFile::load(&path), Err(SwapFileError::Invalid(m)) if m.contains("rehearsal profile")));
        // The same file under the 7e..7e pin of the old tests is refused for its pin too.
        file.equivalence = Some(example_attestation(&p));
        file.equivalence.as_mut().unwrap().image_id = [0x7e; 32];
        file.equivalence.as_mut().unwrap().pinned_image_id = [0x7e; 32];
        file.save(&path).unwrap();
        assert!(matches!(SwapFile::load(&path), Err(SwapFileError::Invalid(m)) if m.contains("compiled into this tool")));
    }
    #[test]
    fn check_refuses_test_vector_hashlocks_and_fee_overflow() {
        let s = fresh();
        let mut p = example_public(&s, Variant::Raw);
        p.hashlock = PUBLIC_TEST_VECTOR_HASHLOCK;
        assert!(matches!(p.check(), Err(SwapFileError::Invalid(m)) if m.contains("test vector")));
        let mut p = example_public(&s, Variant::Raw);
        p.params.max_fee_micronoid = u64::MAX / 100 + 1;
        assert!(matches!(p.check(), Err(SwapFileError::Invalid(_))));
    }


    #[test]
    fn swap_lock_is_exclusive_and_temp_names_are_unique() {
        // REVIEW-2 F8.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.swap.json");
        let first = SwapLock::acquire(&path, std::time::Duration::from_millis(0)).unwrap();
        let err = SwapLock::acquire(&path, std::time::Duration::from_millis(200)).unwrap_err();
        assert!(matches!(&err, SwapFileError::Io(m) if m.contains("in use by another swap-cli command")), "{err}");
        assert!(first.path().to_string_lossy().ends_with("x.swap.json.lock"));
        drop(first);
        let _again = SwapLock::acquire(&path, std::time::Duration::from_millis(0)).unwrap();
        let (a, b) = (tmp_path(&path).unwrap(), tmp_path(&path).unwrap());
        assert_ne!(a, b);
        assert!(a.to_string_lossy().contains(&format!(".{}.", std::process::id())));
    }

    #[test]
    fn kdf_cost_read_from_a_file_is_bounded() {
        // REVIEW-2 F14.
        let dir = tempfile::tempdir().unwrap();
        let s = fresh();
        let mut file = SwapFile::new_alice(example_public(&s, Variant::Raw), &s, &Passphrase::new("pw"), &KdfParams::fast_for_tests(), 1).unwrap();
        let path = dir.path().join("a.swap.json");
        file.save(&path).unwrap();
        assert!(SwapFile::load(&path).is_ok());
        file.secret.as_mut().unwrap().kdf.m_cost_kib = 4_000_000; // ~4 GiB
        file.save(&path).unwrap();
        assert!(matches!(SwapFile::load(&path), Err(SwapFileError::Invalid(m)) if m.contains("out of bounds")));
        assert!(matches!(file.decrypt_secret(&Passphrase::new("pw")), Err(SwapFileError::Invalid(_))));
        let mut kdf = KdfParams::default_strong();
        assert!(kdf.check_bounds().is_ok());
        kdf.t_cost = 1_000;
        assert!(kdf.check_bounds().is_err());
    }

    #[test]
    fn bundle_arithmetic_is_checked_and_the_code_hash_is_the_compiled_in_constant() {
        // REVIEW-2 F13: a huge h_create must be an error, not a wrap or a panic.
        let s = fresh();
        let mut p = example_public(&s, Variant::Raw);
        p.params.h_create = u64::MAX - 10;
        assert!(matches!(p.check(), Err(SwapFileError::Invalid(_))));
        // REVIEW-3 F1: the pin is the constant of this build. Unset -> the constant; another value -> refused.
        let cast = htlc_harness::Cast::new();
        let mut eth = example_public(&s, Variant::Raw).params.eth;
        eth.code_hash = None;
        let built = SwapPublic::build(&s, Variant::Raw, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, eth.clone()).unwrap();
        assert_eq!(built.params.eth.code_hash, Some(params::HTLC_CODE_HASH));
        eth.code_hash = Some([0x22; 32]);
        let r = SwapPublic::build(&s, Variant::Raw, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, eth);
        assert!(matches!(r, Err(SwapFileError::Invalid(m)) if m.contains("eth.code_hash") && m.contains("different contract")));
        // A bundle that pins another contract (or none) is refused by `check`, by `new_bob` and, as a file, by `load`.
        let p = example_public(&s, Variant::Raw);
        let mut other = p.clone();
        other.params.eth.code_hash = Some([0x22; 32]);
        assert!(matches!(other.check(), Err(SwapFileError::Invalid(m)) if m.contains("eth.code_hash") && m.contains(&hex::encode(params::HTLC_CODE_HASH))));
        let mut terms = example_bob_terms(&other);
        assert!(matches!(SwapFile::new_bob(other.clone(), &terms, &example_attestation(&other), 1), Err(SwapFileError::Invalid(m)) if m.contains("eth.code_hash")));
        let mut unpinned = p.clone();
        unpinned.params.eth.code_hash = None;
        assert!(matches!(unpinned.check(), Err(SwapFileError::Invalid(m)) if m.contains("code_hash")));
        assert!(matches!(unpinned.check_bob_terms(&example_bob_terms(&p)), Err(SwapFileError::Invalid(m)) if m.contains("code_hash")));
        // Bob's own terms must name the compiled-in contract too, even against a bundle that pins the same other hash.
        terms = example_bob_terms(&p);
        terms.eth_code_hash = [0x99; 32];
        assert!(matches!(SwapFile::new_bob(p.clone(), &terms, &example_attestation(&p), 1), Err(SwapFileError::Invalid(m)) if m.contains("code_hash") && m.contains("different contract")));
        let mut same_other = other.clone();
        same_other.params.eth.code_hash = Some([0x99; 32]);
        assert!(same_other.check_bob_terms(&terms).is_err());
    }

    #[test]
    fn a_saved_file_pinning_another_contract_does_not_load() {
        // REVIEW-3 F1: fail closed. A file written by another build (a different pin) cannot be used by this one.
        let dir = tempfile::tempdir().unwrap();
        let s = fresh();
        let mut file = example_bob_file(example_public(&s, Variant::Raw), 1).unwrap();
        let ok = dir.path().join("ok.swap.json");
        file.save(&ok).unwrap();
        assert!(SwapFile::load(&ok).is_ok());
        file.public.params.eth.code_hash = Some([0x22; 32]);
        let bad = dir.path().join("bad.swap.json");
        file.save(&bad).unwrap();
        assert!(matches!(SwapFile::load(&bad), Err(SwapFileError::Invalid(m)) if m.contains("eth.code_hash") && m.contains("different contract")));
        file.public.params.eth.code_hash = None;
        let none = dir.path().join("none.swap.json");
        file.save(&none).unwrap();
        assert!(SwapFile::load(&none).is_err());
    }
    #[test]
    fn hashlock_registry_refuses_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let reg = HashlockRegistry::new(dir.path().join("hashlocks.txt"));
        let h = fresh().hashlock();
        assert!(!reg.contains(&h).unwrap());
        reg.register(&h).unwrap();
        assert!(reg.contains(&h).unwrap());
        assert_eq!(reg.register(&h).unwrap_err(), SwapFileError::HashlockReused);
        reg.register(&fresh().hashlock()).unwrap();
    }

    #[test]
    fn machine_registry_is_role_aware_private_and_holds_only_hashlock_and_role() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("home").join("hashlocks.txt");
        let h = fresh().hashlock();
        let alice = HashlockRegistry::for_machine(path.clone(), "alice");
        let bob = HashlockRegistry::for_machine(path.clone(), "bob");
        alice.register(&h).unwrap();
        // One machine may hold Alice's file and Bob's file for the same swap; a second file of the same role may not.
        assert!(alice.contains(&h).unwrap() && !bob.contains(&h).unwrap());
        bob.register(&h).unwrap();
        assert_eq!(alice.register(&h).unwrap_err(), SwapFileError::HashlockReused);
        assert_eq!(bob.register(&h).unwrap_err(), SwapFileError::HashlockReused);
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text, format!("{0} alice\n{0} bob\n", hex::encode(h)));
        // A role-blind registry (the run folder's file, or --registry) refuses a hashlock whatever role its line carries.
        assert!(HashlockRegistry::new(path.clone()).contains(&h).unwrap());
        // A line without a role (an older file) refuses either role.
        let other = fresh().hashlock();
        std::fs::write(dir.path().join("old.txt"), format!("{}\n", hex::encode(other))).unwrap();
        assert!(HashlockRegistry::for_machine(dir.path().join("old.txt"), "bob").contains(&other).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn machine_registry_path_follows_the_override_then_home() {
        use std::ffi::OsString;
        let s = |v: &str| Some(OsString::from(v));
        assert_eq!(machine_registry_path_from(s("/x/y"), s("/home/u"), None), Some(PathBuf::from("/x/y").join("hashlocks.txt")));
        assert_eq!(machine_registry_path_from(None, s("/home/u"), None), Some(PathBuf::from("/home/u").join(".noid-swap").join("hashlocks.txt")));
        // An empty value is unset; with no home at all there is no machine registry.
        assert_eq!(machine_registry_path_from(s(""), s("/home/u"), None), Some(PathBuf::from("/home/u").join(".noid-swap").join("hashlocks.txt")));
        assert_eq!(machine_registry_path_from(None, s(""), None), None);
        assert_eq!(machine_registry_path_from(None, None, None), None);
    }

    #[test]
    fn machine_registry_write_goes_through_a_temporary_file_and_a_failed_write_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hashlocks.txt");
        let (first, second) = (fresh().hashlock(), fresh().hashlock());
        let reg = HashlockRegistry::for_machine(path.clone(), "bob");
        reg.register(&first).unwrap();
        let before = std::fs::read(&path).unwrap();
        // Only the registry (and its sibling advisory lock file) is left in the directory after a successful write (no stray temp files).
        let names = |d: &Path| {
            let mut v = std::fs::read_dir(d)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
                .filter(|n| n != "hashlocks.txt.lock")
                .collect::<Vec<_>>();
            v.sort();
            v
        };
        assert_eq!(names(dir.path()), vec!["hashlocks.txt".to_string()]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            // A directory that cannot be written: the new line is refused, the old content stays byte for byte, and no temporary file is left.
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
            let root = std::fs::File::create(dir.path().join("probe")).is_ok();
            if !root {
                assert!(reg.append(&second).is_err());
                assert_eq!(std::fs::read(&path).unwrap(), before);
            }
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
            let _ = std::fs::remove_file(dir.path().join("probe"));
            assert_eq!(names(dir.path()), vec!["hashlocks.txt".to_string()]);
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A line that was not newline-terminated gets its terminator; the earlier lines are kept.
        std::fs::write(&path, format!("{} bob", hex::encode(first))).unwrap();
        reg.append(&second).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), format!("{0} bob\n{1} bob\n", hex::encode(first), hex::encode(second)));
    }

    #[test]
    fn a_third_field_of_an_older_build_is_ignored_and_never_allows_a_retry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hashlocks.txt");
        let h = fresh().hashlock();
        std::fs::write(&path, format!("{} bob {}\n", hex::encode(h), "ab".repeat(32))).unwrap();
        let bob = HashlockRegistry::for_machine(path.clone(), "bob");
        assert!(bob.contains(&h).unwrap());
        assert!(!HashlockRegistry::for_machine(path.clone(), "alice").contains(&h).unwrap());
        assert_eq!(bob.register(&h).unwrap_err(), SwapFileError::HashlockReused);
        assert!(HashlockRegistry::new(path).contains(&h).unwrap());
    }

    /// M-10: `HashlockRegistry::register_all` holds canonical-path-ordered `SwapLock`s across all registries
    /// so concurrent callers racing on the same hashlock (even with opposite registry orderings) never both
    /// succeed and never deadlock, and identical canonical paths never self-deadlock.
    #[test]
    fn register_all_prevents_toctou_race_and_canonical_order_prevents_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("machine").join("hashlocks.txt");
        let p2 = dir.path().join("run").join("hashlocks.txt");
        std::fs::create_dir_all(p2.parent().unwrap()).unwrap();
        let h = fresh().hashlock();

        // Same canonical path twice does not self-deadlock.
        let dup_a = HashlockRegistry::for_machine(p1.clone(), "alice");
        let dup_b = HashlockRegistry::new(p1.clone());
        let h_dup = fresh().hashlock();
        HashlockRegistry::register_all(&[&dup_a, &dup_b], &h_dup).unwrap();
        assert!(dup_a.contains(&h_dup).unwrap());

        // 8 threads racing on the same hashlock across two registries in alternating order.
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for i in 0..8usize {
            let b = barrier.clone();
            let p1 = p1.clone();
            let p2 = p2.clone();
            handles.push(std::thread::spawn(move || {
                let r1 = HashlockRegistry::for_machine(p1, "alice");
                let r2 = HashlockRegistry::new(p2);
                b.wait();
                if i % 2 == 0 {
                    HashlockRegistry::register_all(&[&r1, &r2], &h)
                } else {
                    HashlockRegistry::register_all(&[&r2, &r1], &h)
                }
            }));
        }
        let mut ok_count = 0usize;
        let mut reused_count = 0usize;
        for handle in handles {
            match handle.join().unwrap() {
                Ok(()) => ok_count += 1,
                Err((_, SwapFileError::HashlockReused)) => reused_count += 1,
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert_eq!(ok_count, 1, "exactly one concurrent caller must win");
        assert_eq!(reused_count, 7, "all other callers must see HashlockReused");
        let hex_h = hex::encode(h);
        let c1 = std::fs::read_to_string(&p1).unwrap().lines().filter(|l| l.starts_with(&hex_h)).count();
        let c2 = std::fs::read_to_string(&p2).unwrap().lines().filter(|l| l.starts_with(&hex_h)).count();
        assert_eq!((c1, c2), (1, 1), "each registry must contain exactly one entry for the hashlock");
    }

    #[test]
    fn multi_evm_swapfiles_serialize_profile_asset_and_enforce_cross_profile_rules() {
        let s = fresh();
        let cast = htlc_harness::Cast::new();

        // 1. All new mainnet profiles ALWAYS serialize `profile` explicitly (never omitted like `production`),
        //    and `pol`/`bnb` ALWAYS serialize `asset` explicitly (never omitted like `eth`).
        for profile in [
            ProfileName::Base,
            ProfileName::Optimism,
            ProfileName::Arbitrum,
            ProfileName::Polygon,
            ProfileName::Bsc,
        ] {
            let p = example_public_kind(&s, Variant::Raw, profile, ContractVersion::V2, LockKind::Poseidon);
            let json = serde_json::to_string(&p).unwrap();
            assert!(json.contains(&format!("\"profile\":\"{}\"", profile.as_str())), "{profile}: {json}");
            if matches!(profile, ProfileName::Polygon | ProfileName::Bsc) {
                assert!(json.contains(&format!("\"asset\":\"{}\"", profile.native_asset().as_str())), "{profile}: {json}");
            }
            let back: SwapPublic = serde_json::from_str(&json).unwrap();
            assert_eq!(back, p);
            back.check().unwrap();
        }

        // 2. ERC-20 swaps on multi-EVM profiles pin HTLC_POSEIDON_ERC20_V2_CODE_HASH (not V1).
        for (profile, asset) in [
            (ProfileName::Base, EthAsset::Usdc),
            (ProfileName::Optimism, EthAsset::Usdt),
            (ProfileName::Arbitrum, EthAsset::Usdc),
            (ProfileName::Polygon, EthAsset::Usdt),
            (ProfileName::Bsc, EthAsset::Usdt),
            (ProfileName::Bsc, EthAsset::Usdc),
        ] {
            let p = example_public_erc20(&s, profile, ContractVersion::V2, asset);
            assert_eq!(p.params.eth.code_hash, Some(params::HTLC_POSEIDON_ERC20_V2_CODE_HASH));
            let json = serde_json::to_string(&p).unwrap();
            let back: SwapPublic = serde_json::from_str(&json).unwrap();
            assert_eq!(back, p);
            back.check().unwrap();
            // Swapping V1 code hash into a multi-EVM ERC-20 file must fail check().
            let mut wrong_v1 = p.clone();
            wrong_v1.params.eth.code_hash = Some(params::HTLC_POSEIDON_ERC20_CODE_HASH);
            assert!(wrong_v1.check().is_err(), "{profile} {asset} must refuse V1 ERC-20 code hash");
        }

        // 3. Cross-profile asset refusals: Pol on Base, Bnb on Production, Eth on Polygon, Usdt on Base.
        let build_bad = |profile: ProfileName, asset: EthAsset, token: Option<[u8; 20]>| {
            SwapPublic::build_with_options(
                &s,
                Variant::Raw,
                profile,
                ContractVersion::V2,
                &cast.alice,
                &cast.bob,
                10_000_000,
                5_800,
                300_000,
                EthParams {
                    chain_id: profile.default_chain_id(),
                    contract: [0x11; 20],
                    code_hash: None,
                    lock_kind: LockKind::Poseidon,
                    asset,
                    token,
                    amount_wei: 1_000_000,
                    alice_receiver: [0xa1; 20],
                    bob_sender: [0xb0; 20],
                },
            )
        };
        assert!(build_bad(ProfileName::Base, EthAsset::Pol, None).is_err());
        assert!(build_bad(ProfileName::Production, EthAsset::Bnb, None).is_err());
        assert!(build_bad(ProfileName::Polygon, EthAsset::Eth, None).is_err());
        assert!(build_bad(ProfileName::Bsc, EthAsset::Eth, None).is_err());
        assert!(build_bad(ProfileName::Base, EthAsset::Usdt, Some(params::MAINNET_USDT)).is_err());
        assert!(build_bad(ProfileName::BscTestnet, EthAsset::Usdt, Some(params::BSC_USDT)).is_err());

        // 4. BSC 18-decimal USDT cap enforcement in SwapPublic::build_with_options.
        let bsc_cap = 2_500u128 * 10u128.pow(18);
        let mk_bsc_usdt = |amount: u128| {
            SwapPublic::build_with_options(
                &s,
                Variant::Raw,
                ProfileName::Bsc,
                ContractVersion::V2,
                &cast.alice,
                &cast.bob,
                10_000_000,
                5_800,
                300_000,
                EthParams {
                    chain_id: 56,
                    contract: params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2,
                    code_hash: Some(params::HTLC_POSEIDON_ERC20_V2_CODE_HASH),
                    lock_kind: LockKind::Poseidon,
                    asset: EthAsset::Usdt,
                    token: Some(params::BSC_USDT),
                    amount_wei: amount,
                    alice_receiver: [0xa1; 20],
                    bob_sender: [0xb0; 20],
                },
            )
        };
        mk_bsc_usdt(bsc_cap).expect("2,500 18-dec USDT on BSC passes");
        let err = mk_bsc_usdt(bsc_cap + 1).unwrap_err().to_string();
        assert!(err.contains("2500 USDT"), "unexpected BSC cap error: {err}");
    }

    #[test]
    fn check_and_check_bob_terms_enforce_pinned_mainnet_htlc_addresses_and_refuse_zero() {
        let s = fresh();
        let attacker = [0xde; 20];

        // (a) All-zero contract address is ALWAYS refused (mainnet, testnet, rehearsal; Poseidon & Sha256).
        for (profile, kind) in [
            (ProfileName::Production, LockKind::Sha256),
            (ProfileName::Production, LockKind::Poseidon),
            (ProfileName::Rehearsal, LockKind::Sha256),
            (ProfileName::Rehearsal, LockKind::Poseidon),
            (ProfileName::Sepolia, LockKind::Poseidon),
            (ProfileName::Base, LockKind::Poseidon),
        ] {
            let mut p = example_public_kind(&s, Variant::Raw, profile, ContractVersion::V2, kind);
            let mut terms = example_bob_terms(&p);
            p.params.eth.contract = [0u8; 20];
            terms.eth_contract = [0u8; 20];
            let err = p.check().unwrap_err().to_string();
            assert!(err.contains("all-zero"), "{profile} {kind}: {err}");
            let err_bob = p.check_bob_terms(&terms).unwrap_err().to_string();
            assert!(err_bob.contains("all-zero"), "{profile} {kind} bob: {err_bob}");
        }

        // (b) Every mainnet profile (Production, Base, Optimism, Arbitrum, Polygon, Bsc) for LockKind::Poseidon
        //     ACCEPTS the exact pinned address and REFUSES any attacker override or swapped native/ERC-20 pin.
        let mainnets: &[(ProfileName, EthAsset, [u8; 20], [u8; 20])] = &[
            (ProfileName::Production, EthAsset::Usdc, params::MAINNET_HTLC_POSEIDON_V2, params::MAINNET_HTLC_POSEIDON_ERC20),
            (ProfileName::Base, EthAsset::Usdc, params::MULTI_EVM_HTLC_POSEIDON_V2, params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
            (ProfileName::Optimism, EthAsset::Usdc, params::MULTI_EVM_HTLC_POSEIDON_V2, params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
            (ProfileName::Arbitrum, EthAsset::Usdc, params::MULTI_EVM_HTLC_POSEIDON_V2, params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
            (ProfileName::Polygon, EthAsset::Usdc, params::MULTI_EVM_HTLC_POSEIDON_V2, params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
            (ProfileName::Bsc, EthAsset::Usdt, params::MULTI_EVM_HTLC_POSEIDON_V2, params::MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
        ];

        for &(profile, erc20_asset, pinned_native, pinned_erc20) in mainnets {
            // Native Poseidon swap: pinned accepted; attacker & ERC-20 pin refused.
            let native_pub = example_public_kind(&s, Variant::Raw, profile, ContractVersion::V2, LockKind::Poseidon);
            assert_eq!(native_pub.params.eth.contract, pinned_native);
            let native_terms = example_bob_terms(&native_pub);
            native_pub.check().expect("pinned native contract accepted");
            native_pub.check_bob_terms(&native_terms).expect("pinned native bob terms accepted");

            for (label, bad_addr) in [
                ("attacker", attacker),
                ("swapped-erc20-pin", pinned_erc20),
            ] {
                let mut bad_pub = native_pub.clone();
                bad_pub.params.eth.contract = bad_addr;
                let mut bad_terms = native_terms.clone();
                bad_terms.eth_contract = bad_addr;

                let err = bad_pub.check().unwrap_err().to_string();
                assert!(err.contains("mainnet overrides are refused"), "{profile} native {label}: {err}");
                let err_bob = bad_pub.check_bob_terms(&bad_terms).unwrap_err().to_string();
                assert!(err_bob.contains("mainnet overrides are refused"), "{profile} native {label} bob: {err_bob}");
                // Also refused if bundle has bad_addr while Bob's terms have the pinned address.
                assert!(bad_pub.check_bob_terms(&native_terms).is_err(), "{profile} native {label} mismatch");
            }

            // ERC-20 Poseidon swap: pinned accepted; attacker & native pin refused.
            let erc20_pub = example_public_erc20(&s, profile, ContractVersion::V2, erc20_asset);
            assert_eq!(erc20_pub.params.eth.contract, pinned_erc20);
            let erc20_terms = example_bob_terms(&erc20_pub);
            erc20_pub.check().expect("pinned erc20 contract accepted");
            erc20_pub.check_bob_terms(&erc20_terms).expect("pinned erc20 bob terms accepted");

            for (label, bad_addr) in [
                ("attacker", attacker),
                ("swapped-native-pin", pinned_native),
            ] {
                let mut bad_pub = erc20_pub.clone();
                bad_pub.params.eth.contract = bad_addr;
                let mut bad_terms = erc20_terms.clone();
                bad_terms.eth_contract = bad_addr;

                let err = bad_pub.check().unwrap_err().to_string();
                assert!(err.contains("mainnet overrides are refused"), "{profile} erc20 {label}: {err}");
                let err_bob = bad_pub.check_bob_terms(&bad_terms).unwrap_err().to_string();
                assert!(err_bob.contains("mainnet overrides are refused"), "{profile} erc20 {label} bob: {err_bob}");
                assert!(bad_pub.check_bob_terms(&erc20_terms).is_err(), "{profile} erc20 {label} mismatch");
            }
        }

        // (c) Non-mainnet testnets & rehearsal still accept custom non-zero deployments, and legacy Sha256
        //     accepts non-zero contracts.
        for profile in [ProfileName::Rehearsal, ProfileName::Sepolia, ProfileName::BaseSepolia] {
            let mut p = example_public_kind(&s, Variant::Raw, profile, ContractVersion::V2, LockKind::Poseidon);
            p.params.eth.contract = attacker;
            let terms = example_bob_terms(&p);
            p.check().expect("testnet/rehearsal custom non-zero contract allowed");
            p.check_bob_terms(&terms).expect("testnet/rehearsal custom bob terms allowed");
        }
        let mut sha_prod = example_public_kind(&s, Variant::Raw, ProfileName::Production, ContractVersion::V1, LockKind::Sha256);
        sha_prod.params.eth.contract = attacker;
        let sha_terms = example_bob_terms(&sha_prod);
        sha_prod.check().expect("legacy sha256 non-zero contract allowed");
        sha_prod.check_bob_terms(&sha_terms).expect("legacy sha256 bob terms allowed");
    }
}
