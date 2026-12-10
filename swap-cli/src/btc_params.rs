//! Bitcoin HTLC protocol profiles and `(I1)..(I5)` timing gates (`docs/protocol-design.md` sections 3 & 4).
//!
//! Plain words. Parano1d deadlines are counted in Parano1d blocks (`30 s` nominal, `20 s` planning-fast
//! `TAU_FAST_S`), while Bitcoin HTLC CLTV locktimes `T_b` are absolute Bitcoin block heights (`600 s`
//! nominal, `1,200 s` slow-block budget). Every calculation in this module uses exact integer arithmetic
//! (zero IEEE-754 floating-point math for satoshis, micro-NOID, or timing budgets).
//!
//! # Mainnet Activation Guard
//! [`BTC_MAINNET_ENABLED`] is `true` (v0.6.0, following the `risc0-zkvm 3.1.0` upgrade + 2-machine
//! reproducible Docker `EQUIV_IMAGE_ID` verification + real Bitcoin Core `v32.1.0` regtest + live
//! public Signet dual-Esplora soaks). If flipped back to `false`, every state-changing or signing
//! command (`new-alice`, `new-bob`, `tick`, `claim`) refuses `btc-mainnet` unconditionally.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::params::{
    self, auth_boundary_guard_with_blocks, blocks_until_rotation, RotationGuard, AUTH_BOUNDARIES,
    B_EPOCH, B_FINAL, NOID_FINALITY_DEPTH, TAU_FAST_S, TAU_NOM_S, TRIAL_START_HEIGHT,
    V2_1_ACTIVATION_HEIGHT,
};

/// Mainnet activation flag (v0.6.0: `true`, matching `btc/src/network.js` and `ui/app/lib/btc-invitation.js`).
/// If flipped back to `false`, `btc-mainnet` fails closed across `new-alice`, `new-bob`, `tick`, `claim`, and `maker`.
pub const BTC_MAINNET_ENABLED: bool = true;

/// Bitcoin nominal block interval (seconds).
pub const BTC_NOMINAL_BLOCK_S: u64 = 600;
/// Bitcoin slow-block planning budget (seconds, 2x nominal).
pub const BTC_SLOW_BLOCK_S: u64 = 1_200;
/// Parano1d nominal block interval (seconds).
pub const NOID_NOMINAL_BLOCK_S: u64 = TAU_NOM_S;
/// Parano1d planning-fast block interval (seconds).
pub const NOID_FAST_BLOCK_S: u64 = TAU_FAST_S;

/// Native P2WSH dust threshold at Core's default 3 sat/vB dust relay fee (matching `btc/src/htlc.js`).
pub const BTC_P2WSH_DUST_SATS: u64 = 330;
/// Maximum allowed block-height CLTV locktime (`LOCKTIME_THRESHOLD - 1`; values `>= 500_000_000` are Unix timestamps and refused).
pub const BTC_MAX_LOCKTIME_HEIGHT: u32 = 499_999_999;
/// Minimum NOID swap amount in micro-NOID.
pub const MIN_NOID_AMOUNT_MICRONOID: u64 = 10_000;

/// Pinned Bitcoin genesis block hashes (display order, lowercase hex).
pub const BTC_MAINNET_GENESIS: &str =
    "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
pub const BTC_SIGNET_GENESIS: &str =
    "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
pub const BTC_REGTEST_GENESIS: &str =
    "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";

// ---------------------------------------------------------------- network & profile

/// The Bitcoin network a swap runs on, with pinned genesis hash and Bech32 HRP.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BtcNetwork {
    Mainnet,
    Signet,
    Regtest,
}

impl BtcNetwork {
    pub const fn as_str(self) -> &'static str {
        match self {
            BtcNetwork::Mainnet => "mainnet",
            BtcNetwork::Signet => "signet",
            BtcNetwork::Regtest => "regtest",
        }
    }

    /// Pinned genesis block hash (block 0, display-order lowercase hex).
    pub const fn genesis_hash(self) -> &'static str {
        match self {
            BtcNetwork::Mainnet => BTC_MAINNET_GENESIS,
            BtcNetwork::Signet => BTC_SIGNET_GENESIS,
            BtcNetwork::Regtest => BTC_REGTEST_GENESIS,
        }
    }

    /// BIP-173 Bech32 human-readable part (`bc`, `tb`, `bcrt`).
    pub const fn bech32_hrp(self) -> &'static str {
        match self {
            BtcNetwork::Mainnet => "bc",
            BtcNetwork::Signet => "tb",
            BtcNetwork::Regtest => "bcrt",
        }
    }

    /// Witness-v0 P2WSH address prefix (`bc1q`, `tb1q`, `bcrt1q`).
    pub const fn p2wsh_prefix(self) -> &'static str {
        match self {
            BtcNetwork::Mainnet => "bc1q",
            BtcNetwork::Signet => "tb1q",
            BtcNetwork::Regtest => "bcrt1q",
        }
    }
}

impl fmt::Display for BtcNetwork {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for BtcNetwork {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "mainnet" | "bitcoin" => Ok(BtcNetwork::Mainnet),
            "signet" => Ok(BtcNetwork::Signet),
            "regtest" => Ok(BtcNetwork::Regtest),
            other => Err(format!("unknown Bitcoin network {other:?} (expected mainnet, signet, or regtest)")),
        }
    }
}

/// Named Bitcoin swap timing and cap profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BtcProfileName {
    BtcMainnet,
    BtcSignet,
    BtcRegtest,
}

impl BtcProfileName {
    pub const fn as_str(self) -> &'static str {
        match self {
            BtcProfileName::BtcMainnet => "btc-mainnet",
            BtcProfileName::BtcSignet => "btc-signet",
            BtcProfileName::BtcRegtest => "btc-regtest",
        }
    }

    pub const fn is_mainnet(self) -> bool {
        matches!(self, BtcProfileName::BtcMainnet)
    }

    pub const fn network(self) -> BtcNetwork {
        match self {
            BtcProfileName::BtcMainnet => BtcNetwork::Mainnet,
            BtcProfileName::BtcSignet => BtcNetwork::Signet,
            BtcProfileName::BtcRegtest => BtcNetwork::Regtest,
        }
    }

    pub const fn gates(self) -> &'static BtcGates {
        match self {
            BtcProfileName::BtcMainnet => &BTC_MAINNET,
            BtcProfileName::BtcSignet => &BTC_SIGNET,
            BtcProfileName::BtcRegtest => &BTC_REGTEST,
        }
    }
}

impl fmt::Display for BtcProfileName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for BtcProfileName {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "btc-mainnet" => Ok(BtcProfileName::BtcMainnet),
            "btc-signet" => Ok(BtcProfileName::BtcSignet),
            "btc-regtest" => Ok(BtcProfileName::BtcRegtest),
            other => Err(format!(
                "unknown BTC profile {other:?} (expected btc-mainnet, btc-signet, or btc-regtest)"
            )),
        }
    }
}

/// Fail-closed guard refusing `btc-mainnet` while [`BTC_MAINNET_ENABLED`] is `false`.
pub fn ensure_profile_enabled(profile: BtcProfileName) -> Result<(), BtcGateError> {
    if profile.is_mainnet() && !BTC_MAINNET_ENABLED {
        return Err(BtcGateError::MainnetDisabled);
    }
    Ok(())
}

// ---------------------------------------------------------------- gates & constants

/// Bitcoin HTLC timing constants and swap amount caps for one profile.
/// All times are integer seconds; all heights/offsets are integer blocks; all amounts are integer satoshis / micro-NOID.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BtcGates {
    pub name: BtcProfileName,
    pub network: BtcNetwork,
    /// Parano1d planning-fast block interval (seconds): 20 s (`TAU_FAST_S`).
    pub tau_fast_s: u64,
    /// Parano1d nominal block interval (seconds): 30 s (`TAU_NOM_S`).
    pub tau_nom_s: u64,
    /// Bitcoin nominal block interval (seconds) for this profile (600 s mainnet/signet; 60 s regtest).
    pub btc_block_nom_s: u64,
    /// Bitcoin slow-block planning interval (seconds) for this profile (1,200 s mainnet/signet; 120 s regtest).
    pub btc_block_slow_s: u64,
    /// Reveal detection latency (seconds).
    pub delta_detect_s: u64,
    /// Parano1d authorization proving budget (seconds), spent twice in `(I1)`.
    pub p_auth_budget_s: u64,
    /// Parano1d deadline offset `D = H_create + d_offset`.
    pub d_offset: u64,
    /// Bitcoin CLTV locktime offset above tip when Bob locks (`T_b = btc_tip + t_b_offset_blocks`).
    pub t_b_offset_blocks: u64,
    /// Bitcoin refund burial budget (`k_refund`, design §4.1): blocks past `T_b` until Bob's refund is buried.
    pub k_refund: u64,
    /// Alice's reveal cutoff margin before `T_b` (`btc_tip + alice_cutoff_blocks <= T_b`).
    pub alice_cutoff_blocks: u64,
    /// Minimum BTC confirmations required before Alice reveals (`k_fund`, design step 9).
    pub min_confirmations: u64,
    /// Maximum allowed tip height skew between two BTC (or Parano1d) nodes.
    pub max_tip_skew: u64,
    /// Maximum allowed age of the BTC tip block timestamp relative to `now` (seconds).
    pub max_tip_age_s: u64,
    /// Whether a second independent node is required before spending actions.
    pub requires_second_node: bool,
    /// Minimum BTC lock amount in satoshis (must strictly exceed 330-sat P2WSH dust).
    pub min_lock_sats: u64,
    /// Maximum BTC lock amount in satoshis.
    pub max_lock_sats: u64,
    /// Maximum NOID swap amount in micro-NOID.
    pub max_noid_micro: u64,
    /// Explicit `(I1)` Parano1d block budget fields:
    /// Blocks Alice allows for her NOID funding to be included.
    pub b_fund: u64,
    /// Blocks Bob has to lock BTC after Alice's NOID funding is final.
    pub b_bob: u64,
    /// Epoch-anchor rotation budget (144 on mainnet; 0 on signet/regtest).
    pub b_epoch: u64,
    /// Relay-floor / congestion wait budget (blocks).
    pub b_fee: u64,
    /// Parano1d finality term `NF + 1 = 19` (`B_FINAL`); a profile can never shorten the chain.
    pub b_final: u64,
    /// Operational and reorg slack (blocks).
    pub b_safety: u64,
    /// Bob's `(I1)` safety budget after locking BTC (`D - H_b >= rhs_i1`; `lock_by = D - rhs_i1`).
    pub rhs_i1: u64,
}

/// Bitcoin mainnet profile (enabled in v0.6.0 via [`BTC_MAINNET_ENABLED`]; fails closed if switched to `false`).
///
/// Aligned with `docs/protocol-design.md` §4.1 & §4.4: `N_btc = t_b_offset_blocks = 24` (~4 h nominal),
/// `k_refund = 5` (29 BTC blocks total at slow `1,200 s` = `34,800 s`, strictly more conservative than
/// Gamma(29, 660 s) p99.9 = `32,023 s`). At `TAU_FAST_S = 20 s`:
/// `rhs_i1 = ceil((29 * 1,200 + 300 + 40) / 20) + B_post(254) = 1,757 + 254 = 2,011`,
/// `d_offset = 2,150` (`B_fund(10) + B_final(19) + B_bob(60) + rhs_i1(2,011) = 2,100 <= 2,150`, 50 blocks margin).
pub const BTC_MAINNET: BtcGates = BtcGates {
    name: BtcProfileName::BtcMainnet,
    network: BtcNetwork::Mainnet,
    tau_fast_s: NOID_FAST_BLOCK_S,
    tau_nom_s: NOID_NOMINAL_BLOCK_S,
    btc_block_nom_s: BTC_NOMINAL_BLOCK_S,
    btc_block_slow_s: BTC_SLOW_BLOCK_S,
    delta_detect_s: 300,
    p_auth_budget_s: 20,
    d_offset: 2_150,
    t_b_offset_blocks: 24,
    k_refund: 5,
    alice_cutoff_blocks: 6,
    min_confirmations: 3,
    max_tip_skew: 2,
    max_tip_age_s: 3_600,
    requires_second_node: true,
    min_lock_sats: 10_000,
    max_lock_sats: 25_000_000,
    max_noid_micro: 500_000_000,
    b_fund: 10,
    b_bob: 60,
    b_epoch: B_EPOCH,
    b_fee: 60,
    b_final: B_FINAL,
    b_safety: 31,
    rhs_i1: 2_011,
};

/// Bitcoin signet profile (public signet rehearsals with two independent explorers/nodes).
///
/// `t_b_offset_blocks = 18` (~3 h nominal), `k_refund = 5` (23 BTC blocks at slow `1,200 s` = `27,600 s`).
/// At `TAU_FAST_S = 20 s`: `rhs_i1 = ceil((23 * 1,200 + 120 + 40) / 20) + B_post(34) = 1,388 + 34 = 1,422`,
/// `d_offset = 1,500` (`B_fund(5) + B_final(19) + B_bob(20) + rhs_i1(1,422) = 1,466 <= 1,500`, 34 blocks margin).
pub const BTC_SIGNET: BtcGates = BtcGates {
    name: BtcProfileName::BtcSignet,
    network: BtcNetwork::Signet,
    tau_fast_s: NOID_FAST_BLOCK_S,
    tau_nom_s: NOID_NOMINAL_BLOCK_S,
    btc_block_nom_s: BTC_NOMINAL_BLOCK_S,
    btc_block_slow_s: BTC_SLOW_BLOCK_S,
    delta_detect_s: 120,
    p_auth_budget_s: 20,
    d_offset: 1_500,
    t_b_offset_blocks: 18,
    k_refund: 5,
    alice_cutoff_blocks: 6,
    min_confirmations: 3,
    max_tip_skew: 2,
    max_tip_age_s: 3_600,
    requires_second_node: true,
    min_lock_sats: 5_000,
    max_lock_sats: 2_000_000,
    max_noid_micro: 20_000_000,
    b_fund: 5,
    b_bob: 20,
    b_epoch: 0,
    b_fee: 10,
    b_final: B_FINAL,
    b_safety: 5,
    rhs_i1: 1_422,
};

/// Bitcoin regtest profile (local on-demand chain for automated integration testing).
///
/// `t_b_offset_blocks = 12`, `k_refund = 5` (17 BTC blocks at `120 s` = `2,040 s`), `alice_cutoff_blocks = 3`,
/// `min_confirmations = 1`. At `TAU_FAST_S = 20 s`:
/// `rhs_i1 = ceil((17 * 120 + 60 + 40) / 20) + B_post(34) = 107 + 34 = 141`,
/// `d_offset = 200` (`B_fund(5) + B_final(19) + B_bob(20) + rhs_i1(141) = 185 <= 200`, 15 blocks margin).
pub const BTC_REGTEST: BtcGates = BtcGates {
    name: BtcProfileName::BtcRegtest,
    network: BtcNetwork::Regtest,
    tau_fast_s: NOID_FAST_BLOCK_S,
    tau_nom_s: NOID_NOMINAL_BLOCK_S,
    btc_block_nom_s: 60,
    btc_block_slow_s: 120,
    delta_detect_s: 60,
    p_auth_budget_s: 20,
    d_offset: 200,
    t_b_offset_blocks: 12,
    k_refund: 5,
    alice_cutoff_blocks: 3,
    min_confirmations: 1,
    max_tip_skew: 2,
    max_tip_age_s: 3_600,
    requires_second_node: false,
    min_lock_sats: 5_000,
    max_lock_sats: 50_000_000,
    max_noid_micro: 20_000_000,
    b_fund: 5,
    b_bob: 20,
    b_epoch: 0,
    b_fee: 10,
    b_final: B_FINAL,
    b_safety: 5,
    rhs_i1: 141,
};

// ---------------------------------------------------------------- errors

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BtcGateError {
    /// Fail-closed guard: `btc-mainnet` is disabled until zkVM security upgrade and signet/regtest verification complete.
    MainnetDisabled,
    /// A profile's constants violate one of the `(I1)..(I5)` or cap invariants.
    BadProfile(String),
    /// `(I1)` fails: `D - H_b < rhs_i1`.
    BobUnsafe { d: u64, h_b: u64, needed: u64, available: u64 },
    /// `(I2)` fails: `btc_tip + alice_cutoff_blocks > locktime` (`btc_tip > locktime - alice_cutoff_blocks`).
    RevealCutoffPassed { btc_tip: u64, cutoff_blocks: u64, locktime: u32 },
    /// `(I2)` fails: BTC funding has fewer than `min_confirmations`.
    InsufficientConfirmations { confirmations: u64, required: u64 },
    /// `(I3)` fails: BTC locktime does not leave Alice enough blocks above tip.
    LocktimeWindowTooShort { btc_tip: u64, locktime: u32, min_blocks: u64 },
    /// `(I5)` fails: owner-authorization version boundary inside `[h_create, d + b_post]`.
    VersionBoundaryInWindow { h_create: u64, d: u64, window_end: u64, boundary: u64 },
    /// Creation height is before `TRIAL_START_HEIGHT` (`activation + 18`).
    BeforeTrialStart { h_create: u64, start: u64 },
    /// Satoshi lock amount is below `min_lock_sats` or above `max_lock_sats`.
    SatsOutOfRange { profile: BtcProfileName, sats: u64, min: u64, max: u64 },
    /// NOID amount is below `MIN_NOID_AMOUNT_MICRONOID` or above `max_noid_micro`.
    NoidOutOfRange { profile: BtcProfileName, amount: u64, min: u64, max: u64 },
    /// Locktime is not a valid Bitcoin block height in `1..=499_999_999`.
    InvalidLocktime(u32),
    /// Integer arithmetic overflow.
    Overflow,
}

impl fmt::Display for BtcGateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BtcGateError::MainnetDisabled => write!(
                f,
                "btc-mainnet is disabled (BTC_MAINNET_ENABLED = false): refusing fail-closed until equiv/zkvm is upgraded past GHSA-g6qg-9j8p-7j87 and live regtest/signet verification completes"
            ),
            BtcGateError::BadProfile(why) => write!(f, "BTC profile numbers are inconsistent: {why}"),
            BtcGateError::BobUnsafe { d, h_b, needed, available } => write!(
                f,
                "(I1) Bob unsafe: D - H_b = {d} - {h_b} = {available} Parano1d blocks, needs >= {needed}"
            ),
            BtcGateError::RevealCutoffPassed { btc_tip, cutoff_blocks, locktime } => write!(
                f,
                "(I2) BTC reveal cutoff passed: tip {btc_tip} + cutoff {cutoff_blocks} > locktime {locktime}"
            ),
            BtcGateError::InsufficientConfirmations { confirmations, required } => write!(
                f,
                "(I2) BTC funding has {confirmations} confirmation(s), needs >= {required}"
            ),
            BtcGateError::LocktimeWindowTooShort { btc_tip, locktime, min_blocks } => write!(
                f,
                "(I3) BTC locktime {locktime} leaves only {} block(s) above tip {btc_tip}, needs > {min_blocks}",
                u64::from(*locktime).saturating_sub(*btc_tip)
            ),
            BtcGateError::VersionBoundaryInWindow { h_create, d, window_end, boundary } => write!(
                f,
                "(I5) authorization version changes at {boundary}, inside [{h_create}, {window_end}] (D = {d} + B_post)"
            ),
            BtcGateError::BeforeTrialStart { h_create, start } => {
                write!(f, "height {h_create} is before the trial start {start}")
            }
            BtcGateError::SatsOutOfRange { profile, sats, min, max } => write!(
                f,
                "the {profile} profile refuses {sats} sats: allowed range is [{min}, {max}] sats"
            ),
            BtcGateError::NoidOutOfRange { profile, amount, min, max } => write!(
                f,
                "the {profile} profile refuses {amount} micro-NOID: allowed range is [{min}, {max}] micro-NOID"
            ),
            BtcGateError::InvalidLocktime(lt) => write!(
                f,
                "invalid BTC block-height locktime {lt}: must be in 1..={BTC_MAX_LOCKTIME_HEIGHT} (timestamps >= 500_000_000 are refused)"
            ),
            BtcGateError::Overflow => write!(f, "height/time arithmetic overflow"),
        }
    }
}

impl std::error::Error for BtcGateError {}

// ---------------------------------------------------------------- gate methods

impl BtcGates {
    /// Post-reveal Parano1d block budget: `b_epoch + b_fee + b_final + b_safety`.
    pub const fn b_post(&self) -> u64 {
        self.b_epoch + self.b_fee + self.b_final + self.b_safety
    }

    /// T6 rotation guard in Parano1d blocks: `ceil(p_auth_budget_s / tau_fast_s) + 3`.
    pub const fn rotation_guard_blocks(&self) -> u64 {
        self.p_auth_budget_s.div_ceil(self.tau_fast_s) + 3
    }

    /// Margin blocks in `d_offset` beyond `b_fund + b_final + b_bob + rhs_i1`.
    pub const fn d_margin(&self) -> u64 {
        self.d_offset
            .saturating_sub(self.b_fund + self.b_final + self.b_bob + self.rhs_i1)
    }

    /// Exact integer `(I1)` RHS for a given BTC locktime span `btc_span = T_b - h_btc_now` using this profile's
    /// pessimistic slow Bitcoin block budget (`btc_block_slow_s`), refund burial (`k_refund`), and planning-fast
    /// Parano1d block time (`tau_fast_s = 20 s`):
    /// `ceil(((btc_span + k_refund) * btc_block_slow_s + delta_detect_s + 2 * p_auth_budget_s) / tau_fast_s) + b_post()`.
    pub fn rhs_i1_for_btc_span(&self, btc_span: u64) -> Result<u64, BtcGateError> {
        let total_btc_blocks = btc_span
            .checked_add(self.k_refund)
            .ok_or(BtcGateError::Overflow)?;
        self.rhs_i1_for_span(total_btc_blocks, self.btc_block_slow_s, self.tau_fast_s)
    }

    /// Exact integer `(I1)` RHS for an arbitrary Bitcoin block span `btc_blocks`, Bitcoin seconds/block, and Parano1d seconds/block.
    pub fn rhs_i1_for_span(
        &self,
        btc_blocks: u64,
        btc_block_s: u64,
        noid_block_s: u64,
    ) -> Result<u64, BtcGateError> {
        if noid_block_s == 0 {
            return Err(BtcGateError::BadProfile("noid_block_s must be non-zero".into()));
        }
        let btc_s = btc_blocks.checked_mul(btc_block_s).ok_or(BtcGateError::Overflow)?;
        let span_s = btc_s
            .checked_add(self.delta_detect_s)
            .and_then(|v| v.checked_add(2u64.checked_mul(self.p_auth_budget_s)?))
            .ok_or(BtcGateError::Overflow)?;
        span_s
            .div_ceil(noid_block_s)
            .checked_add(self.b_post())
            .ok_or(BtcGateError::Overflow)
    }

    /// Alice's Parano1d deadline `D = H_create + d_offset`.
    pub fn alice_deadline(&self, h_create: u64) -> Result<u64, BtcGateError> {
        h_create.checked_add(self.d_offset).ok_or(BtcGateError::Overflow)
    }

    /// Bob's lock-by height on Parano1d: `D - rhs_i1`.
    pub const fn bob_lock_by(&self, d: u64) -> u64 {
        d.saturating_sub(self.rhs_i1)
    }

    /// `(I1)` Bob safety check at Parano1d lock height `h_b`: `D - h_b >= rhs_i1`.
    pub fn check_i1(&self, d: u64, h_b: u64) -> Result<u64, BtcGateError> {
        let available = d.saturating_sub(h_b);
        if available < self.rhs_i1 {
            return Err(BtcGateError::BobUnsafe {
                d,
                h_b,
                needed: self.rhs_i1,
                available,
            });
        }
        Ok(available - self.rhs_i1)
    }

    /// `(I2)` Alice BTC reveal safety check: confirmations `>= min_confirmations` AND
    /// `btc_tip + alice_cutoff_blocks <= locktime` (`h_btc <= T_b - cutoff`, aligned with
    /// `docs/protocol-design.md` §3.3 step 10' & §4.2 and `btc/scripts/live.js`).
    pub fn check_i2_btc(
        &self,
        btc_tip: u64,
        locktime: u32,
        confirmations: u64,
    ) -> Result<(), BtcGateError> {
        if locktime == 0 || locktime > BTC_MAX_LOCKTIME_HEIGHT {
            return Err(BtcGateError::InvalidLocktime(locktime));
        }
        if confirmations < self.min_confirmations {
            return Err(BtcGateError::InsufficientConfirmations {
                confirmations,
                required: self.min_confirmations,
            });
        }
        if btc_tip.saturating_add(self.alice_cutoff_blocks) > u64::from(locktime) {
            return Err(BtcGateError::RevealCutoffPassed {
                btc_tip,
                cutoff_blocks: self.alice_cutoff_blocks,
                locktime,
            });
        }
        Ok(())
    }

    /// `(I3)` Alice liveness check when Bob locks: `locktime > btc_tip + alice_cutoff_blocks + min_confirmations`.
    pub fn check_i3_btc(&self, btc_tip: u64, locktime: u32) -> Result<(), BtcGateError> {
        if locktime == 0 || locktime > BTC_MAX_LOCKTIME_HEIGHT {
            return Err(BtcGateError::InvalidLocktime(locktime));
        }
        let min_blocks = self
            .alice_cutoff_blocks
            .saturating_add(self.min_confirmations);
        if u64::from(locktime) <= btc_tip.saturating_add(min_blocks) {
            return Err(BtcGateError::LocktimeWindowTooShort {
                btc_tip,
                locktime,
                min_blocks,
            });
        }
        Ok(())
    }

    /// `(I5)` creation gate against an explicit boundary list: no scheduled owner-authorization
    /// version boundary in `[h_create, d + b_post]`, and `h_create >= TRIAL_START_HEIGHT`.
    pub fn check_i5_create_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<(), BtcGateError> {
        let end = d.checked_add(self.b_post()).ok_or(BtcGateError::Overflow)?;
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                return Err(BtcGateError::VersionBoundaryInWindow {
                    h_create,
                    d,
                    window_end: end,
                    boundary,
                });
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(BtcGateError::BeforeTrialStart {
                h_create,
                start: TRIAL_START_HEIGHT,
            });
        }
        Ok(())
    }

    /// Backwards-compatible alias for [`Self::check_i5_create_with_boundaries`].
    pub fn check_i5_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<(), BtcGateError> {
        self.check_i5_create_with_boundaries(h_create, d, boundaries)
    }

    /// `(I5)` creation gate against [`AUTH_BOUNDARIES`].
    pub fn check_i5_create(&self, h_create: u64, d: u64) -> Result<(), BtcGateError> {
        self.check_i5_create_with_boundaries(h_create, d, AUTH_BOUNDARIES)
    }

    /// `(I5)` No scheduled owner-authorization version boundary in `[h_create, d + b_post]`,
    /// and `h_create >= TRIAL_START_HEIGHT` (`activation + 18`). Delegates to [`Self::check_i5_create`].
    pub fn check_i5(&self, h_create: u64, d: u64) -> Result<(), BtcGateError> {
        self.check_i5_create(h_create, d)
    }

    /// `(I5)` load gate against an explicit boundary list (prevents Trap R2):
    /// hard-refuses `h_create < TRIAL_START_HEIGHT` and boundaries `<= V2_1_ACTIVATION_HEIGHT`,
    /// while returning `Ok(Some(warning))` for any future boundary `b > V2_1_ACTIVATION_HEIGHT`.
    pub fn check_i5_load_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<Option<String>, BtcGateError> {
        let end = d.checked_add(self.b_post()).ok_or(BtcGateError::Overflow)?;
        let mut crossed_future: Vec<u64> = Vec::new();
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                if boundary <= V2_1_ACTIVATION_HEIGHT {
                    return Err(BtcGateError::VersionBoundaryInWindow {
                        h_create,
                        d,
                        window_end: end,
                        boundary,
                    });
                }
                crossed_future.push(boundary);
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(BtcGateError::BeforeTrialStart {
                h_create,
                start: TRIAL_START_HEIGHT,
            });
        }
        if crossed_future.is_empty() {
            Ok(None)
        } else {
            crossed_future.sort_unstable();
            crossed_future.dedup();
            let list = crossed_future
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            Ok(Some(format!(
                "(I5 load warning) BTC swap window [{h_create}, {end}] (D={d}) spans future owner-authorization version boundary {list}; keeping swap loadable for claim/refund"
            )))
        }
    }

    /// `(I5)` load gate against [`AUTH_BOUNDARIES`].
    pub fn check_i5_load(&self, h_create: u64, d: u64) -> Result<Option<String>, BtcGateError> {
        self.check_i5_load_with_boundaries(h_create, d, AUTH_BOUNDARIES)
    }

    /// T6 epoch rotation guard for a Parano1d child height.
    pub fn rotation_guard(&self, child_height: u64) -> RotationGuard {
        let left = blocks_until_rotation(child_height);
        if left <= self.rotation_guard_blocks() {
            RotationGuard::WaitForBoundary { blocks: left }
        } else {
            RotationGuard::ProveNow
        }
    }

    /// H-guard against an explicit boundary list for a Parano1d child height.
    pub fn auth_boundary_guard_in(&self, child_height: u64, boundaries: &[u64]) -> RotationGuard {
        auth_boundary_guard_with_blocks(child_height, self.rotation_guard_blocks(), boundaries)
    }

    /// H-guard against [`AUTH_BOUNDARIES`] for a Parano1d child height.
    pub fn auth_boundary_guard(&self, child_height: u64) -> RotationGuard {
        self.auth_boundary_guard_in(child_height, AUTH_BOUNDARIES)
    }

    /// Enforce satoshi and micro-NOID swap caps for this profile.
    pub fn check_caps(&self, sats: u64, amount_micronoid: u64) -> Result<(), BtcGateError> {
        if sats < self.min_lock_sats || sats > self.max_lock_sats {
            return Err(BtcGateError::SatsOutOfRange {
                profile: self.name,
                sats,
                min: self.min_lock_sats,
                max: self.max_lock_sats,
            });
        }
        if amount_micronoid < MIN_NOID_AMOUNT_MICRONOID || amount_micronoid > self.max_noid_micro {
            return Err(BtcGateError::NoidOutOfRange {
                profile: self.name,
                amount: amount_micronoid,
                min: MIN_NOID_AMOUNT_MICRONOID,
                max: self.max_noid_micro,
            });
        }
        Ok(())
    }

    /// Validate all `(I1)..(I5)` structural relations and caps for a Bitcoin swap profile.
    pub fn validate(&self) -> Result<(), BtcGateError> {
        let bad = |why: String| Err(BtcGateError::BadProfile(format!("{}: {why}", self.name)));
        if self.network != self.name.network() {
            return bad(format!(
                "network {} does not match profile {}",
                self.network, self.name
            ));
        }
        if self.tau_fast_s == 0
            || self.tau_nom_s < self.tau_fast_s
            || self.btc_block_nom_s == 0
            || self.btc_block_slow_s < self.btc_block_nom_s
            || self.p_auth_budget_s == 0
        {
            return bad("block intervals and P_auth must be non-zero with nominal >= fast / slow >= nominal".into());
        }
        if self.b_final != B_FINAL {
            return bad(format!(
                "b_final {} != Parano1d finality NF + 1 = {B_FINAL} (NF = {NOID_FINALITY_DEPTH})",
                self.b_final
            ));
        }
        if self.rotation_guard_blocks() > self.b_safety {
            return bad(format!(
                "T6 rotation guard ({} blocks) exceeds b_safety ({})",
                self.rotation_guard_blocks(),
                self.b_safety
            ));
        }
        if self.min_confirmations == 0 || self.alice_cutoff_blocks == 0 || self.k_refund == 0 {
            return bad("min_confirmations, alice_cutoff_blocks, and k_refund must be >= 1".into());
        }
        let min_tb = self
            .alice_cutoff_blocks
            .checked_add(self.min_confirmations)
            .ok_or(BtcGateError::Overflow)?;
        if self.t_b_offset_blocks <= min_tb {
            return bad(format!(
                "(I2)/(I3) t_b_offset_blocks {} must strictly exceed alice_cutoff_blocks {} + min_confirmations {} = {min_tb}",
                self.t_b_offset_blocks, self.alice_cutoff_blocks, self.min_confirmations
            ));
        }
        let b_post = self
            .b_epoch
            .checked_add(self.b_fee)
            .and_then(|v| v.checked_add(self.b_final))
            .and_then(|v| v.checked_add(self.b_safety))
            .ok_or(BtcGateError::Overflow)?;
        if self.rhs_i1 <= b_post {
            return bad(format!(
                "(I1) rhs_i1 {} must strictly exceed b_post {b_post}",
                self.rhs_i1
            ));
        }
        // CRITICAL-2: Enforce exact pessimistic (I1) lower bound using slow BTC blocks, k_refund, and TAU_FAST_S!
        let min_rhs_slow = self.rhs_i1_for_btc_span(self.t_b_offset_blocks)?;
        if self.rhs_i1 < min_rhs_slow {
            return bad(format!(
                "(I1) rhs_i1 {} is below pessimistic slow-BTC/fast-NOID floor {min_rhs_slow} (t_b_offset={} + k_refund={} at {} s / tau_fast={} s + b_post={b_post})",
                self.rhs_i1, self.t_b_offset_blocks, self.k_refund, self.btc_block_slow_s, self.tau_fast_s
            ));
        }
        let total_needed = self
            .b_fund
            .checked_add(self.b_final)
            .and_then(|v| v.checked_add(self.b_bob))
            .and_then(|v| v.checked_add(self.rhs_i1))
            .ok_or(BtcGateError::Overflow)?;
        if self.d_offset < total_needed {
            return bad(format!(
                "(I1) d_offset {} < b_fund {} + b_final {} + b_bob {} + rhs_i1 {} = {total_needed}",
                self.d_offset, self.b_fund, self.b_final, self.b_bob, self.rhs_i1
            ));
        }
        if self.min_lock_sats <= BTC_P2WSH_DUST_SATS {
            return bad(format!(
                "min_lock_sats {} must strictly exceed P2WSH dust threshold {BTC_P2WSH_DUST_SATS}",
                self.min_lock_sats
            ));
        }
        if self.min_lock_sats > self.max_lock_sats {
            return bad(format!(
                "min_lock_sats {} > max_lock_sats {}",
                self.min_lock_sats, self.max_lock_sats
            ));
        }
        if self.max_noid_micro < MIN_NOID_AMOUNT_MICRONOID {
            return bad(format!(
                "max_noid_micro {} < minimum {MIN_NOID_AMOUNT_MICRONOID}",
                self.max_noid_micro
            ));
        }
        if self.max_tip_skew == 0 || self.max_tip_age_s == 0 {
            return bad("max_tip_skew and max_tip_age_s must be non-zero".into());
        }
        if self.name == BtcProfileName::BtcMainnet {
            if !self.requires_second_node {
                return bad("btc-mainnet must require a second independent node".into());
            }
            if self.b_epoch < B_EPOCH {
                return bad(format!(
                    "btc-mainnet must budget at least one full epoch rotation ({B_EPOCH} blocks)"
                ));
            }
        }
        Ok(())
    }

    /// Parano1d `F_max` fee cap for a BTC swap: enforces `params::fee_cap_for` on mainnet and all swaps
    /// `>= 5_000_000` micro-NOID (5 NOID), and allows smaller signet/regtest swaps down to `10_000` micro-NOID
    /// as long as `max_fee >= MIN_CLOSE_FEE` and `max_fee < amount_micronoid`.
    pub fn compute_max_fee(
        &self,
        contract_version: params::ContractVersion,
        fee_estimate_1_1: u64,
        amount_micronoid: u64,
    ) -> Result<u64, String> {
        if self.name == BtcProfileName::BtcMainnet || amount_micronoid >= 5_000_000 {
            params::fee_cap_for(contract_version, fee_estimate_1_1, amount_micronoid)
                .map_err(|e| e.to_string())
        } else {
            if amount_micronoid < MIN_NOID_AMOUNT_MICRONOID {
                return Err(format!(
                    "amount_micronoid {amount_micronoid} is below minimum {MIN_NOID_AMOUNT_MICRONOID}"
                ));
            }
            let mult = contract_version.f_max_multiplier();
            let scaled = fee_estimate_1_1
                .checked_mul(mult)
                .ok_or_else(|| "fee estimate overflow".to_string())?;
            let f_max = scaled.max(params::MIN_CLOSE_FEE);
            if f_max >= amount_micronoid {
                return Err(format!(
                    "computed max_fee {f_max} is not strictly less than amount_micronoid {amount_micronoid}"
                ));
            }
            Ok(f_max)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_three_btc_profiles_validate_and_pin_exact_constants() {
        for p in [
            BtcProfileName::BtcMainnet,
            BtcProfileName::BtcSignet,
            BtcProfileName::BtcRegtest,
        ] {
            p.gates().validate().unwrap_or_else(|e| panic!("{p}: {e}"));
        }

        // Exact pinned constants (aligned with docs/protocol-design.md §4.1 & §4.4 and slow-BTC / tau_fast_s (I1))
        assert!(BTC_MAINNET_ENABLED);
        assert_eq!(BTC_MAINNET.d_offset, 2_150);
        assert_eq!(BTC_MAINNET.t_b_offset_blocks, 24);
        assert_eq!(BTC_MAINNET.k_refund, 5);
        assert_eq!(BTC_MAINNET.alice_cutoff_blocks, 6);
        assert_eq!(BTC_MAINNET.min_confirmations, 3);
        assert_eq!(BTC_MAINNET.max_tip_skew, 2);
        assert_eq!(BTC_MAINNET.max_tip_age_s, 3_600);
        assert!(BTC_MAINNET.requires_second_node);
        assert_eq!(BTC_MAINNET.min_lock_sats, 10_000);
        assert_eq!(BTC_MAINNET.max_lock_sats, 25_000_000);
        assert_eq!(BTC_MAINNET.max_noid_micro, 500_000_000);
        assert_eq!(BTC_MAINNET.b_post(), 254);
        assert_eq!(BTC_MAINNET.rhs_i1, 2_011);
        assert_eq!(BTC_MAINNET.rhs_i1_for_btc_span(24).unwrap(), 2_011);

        assert_eq!(BTC_SIGNET.d_offset, 1_500);
        assert_eq!(BTC_SIGNET.t_b_offset_blocks, 18);
        assert_eq!(BTC_SIGNET.k_refund, 5);
        assert_eq!(BTC_SIGNET.alice_cutoff_blocks, 6);
        assert_eq!(BTC_SIGNET.min_confirmations, 3);
        assert_eq!(BTC_SIGNET.max_tip_skew, 2);
        assert_eq!(BTC_SIGNET.max_tip_age_s, 3_600);
        assert!(BTC_SIGNET.requires_second_node);
        assert_eq!(BTC_SIGNET.min_lock_sats, 5_000);
        assert_eq!(BTC_SIGNET.max_lock_sats, 2_000_000);
        assert_eq!(BTC_SIGNET.max_noid_micro, 20_000_000);
        assert_eq!(BTC_SIGNET.rhs_i1, 1_422);
        assert_eq!(BTC_SIGNET.rhs_i1_for_btc_span(18).unwrap(), 1_422);

        assert_eq!(BTC_REGTEST.d_offset, 200);
        assert_eq!(BTC_REGTEST.t_b_offset_blocks, 12);
        assert_eq!(BTC_REGTEST.k_refund, 5);
        assert_eq!(BTC_REGTEST.alice_cutoff_blocks, 3);
        assert_eq!(BTC_REGTEST.min_confirmations, 1);
        assert_eq!(BTC_REGTEST.max_tip_skew, 2);
        assert_eq!(BTC_REGTEST.max_tip_age_s, 3_600);
        assert!(!BTC_REGTEST.requires_second_node);
        assert_eq!(BTC_REGTEST.min_lock_sats, 5_000);
        assert_eq!(BTC_REGTEST.max_lock_sats, 50_000_000);
        assert_eq!(BTC_REGTEST.max_noid_micro, 20_000_000);
        assert_eq!(BTC_REGTEST.rhs_i1, 141);
        assert_eq!(BTC_REGTEST.rhs_i1_for_btc_span(12).unwrap(), 141);
    }

    #[test]
    fn genesis_hashes_and_bech32_hrps_are_pinned() {
        assert_eq!(
            BtcNetwork::Mainnet.genesis_hash(),
            "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"
        );
        assert_eq!(BtcNetwork::Mainnet.p2wsh_prefix(), "bc1q");
        assert_eq!(
            BtcNetwork::Signet.genesis_hash(),
            "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6"
        );
        assert_eq!(BtcNetwork::Signet.p2wsh_prefix(), "tb1q");
        assert_eq!(
            BtcNetwork::Regtest.genesis_hash(),
            "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206"
        );
        assert_eq!(BtcNetwork::Regtest.p2wsh_prefix(), "bcrt1q");
    }

    #[test]
    fn all_profiles_enabled_with_mainnet_v060_guardrails() {
        assert!(BTC_MAINNET_ENABLED);
        assert!(ensure_profile_enabled(BtcProfileName::BtcMainnet).is_ok());
        assert!(ensure_profile_enabled(BtcProfileName::BtcSignet).is_ok());
        assert!(ensure_profile_enabled(BtcProfileName::BtcRegtest).is_ok());
        // Mainnet guardrails remain strictly pinned
        assert!(BTC_MAINNET.requires_second_node);
        assert_eq!(BTC_MAINNET.min_confirmations, 3);
        assert_eq!(BTC_MAINNET.min_lock_sats, 10_000);
        assert_eq!(BTC_MAINNET.max_lock_sats, 25_000_000);
        assert_eq!(BTC_MAINNET.max_noid_micro, 500_000_000);
    }

    #[test]
    fn validate_rejects_broken_profiles() {
        // t_b_offset <= cutoff + min_conf
        let mut g = BTC_SIGNET;
        g.t_b_offset_blocks = g.alice_cutoff_blocks + g.min_confirmations;
        assert!(g.validate().is_err());

        // d_offset too small for (I1)
        let mut g = BTC_MAINNET;
        g.d_offset = g.b_fund + g.b_final + g.b_bob + g.rhs_i1 - 1;
        assert!(g.validate().is_err());

        // CRITICAL-2 regression: rhs_i1 under slow-BTC / tau_fast_s floor must fail validate()!
        let mut g = BTC_SIGNET;
        g.rhs_i1 = g.rhs_i1_for_btc_span(g.t_b_offset_blocks).unwrap() - 1;
        assert!(g.validate().is_err());

        // dust min_lock_sats
        let mut g = BTC_REGTEST;
        g.min_lock_sats = BTC_P2WSH_DUST_SATS;
        assert!(g.validate().is_err());

        // shortened b_final
        let mut g = BTC_REGTEST;
        g.b_final = 18;
        assert!(g.validate().is_err());

        // mainnet without second node
        let mut g = BTC_MAINNET;
        g.requires_second_node = false;
        assert!(g.validate().is_err());
    }

    #[test]
    fn i1_i2_i3_i5_gates_enforce_exact_boundaries() {
        let g = &BTC_SIGNET;
        let d = g.alice_deadline(300_000).unwrap();
        assert_eq!(d, 301_500);
        assert_eq!(g.bob_lock_by(d), 300_078);
        assert!(g.check_i1(d, 300_078).is_ok());
        assert!(matches!(g.check_i1(d, 300_079), Err(BtcGateError::BobUnsafe { .. })));

        // (I2) INFO-1: btc_tip + cutoff <= locktime (inclusive at T_b - 6, matching design §3.3 step 10' & live.js)
        assert!(g.check_i2_btc(994, 1_000, 3).is_ok());
        assert!(matches!(
            g.check_i2_btc(995, 1_000, 3),
            Err(BtcGateError::RevealCutoffPassed { .. })
        ));
        assert!(matches!(
            g.check_i2_btc(994, 1_000, 2),
            Err(BtcGateError::InsufficientConfirmations { .. })
        ));
        assert!(matches!(
            g.check_i2_btc(100, 500_000_000, 3),
            Err(BtcGateError::InvalidLocktime(500_000_000))
        ));

        // (I5)
        assert!(g.check_i5(300_000, d).is_ok());
        assert!(matches!(
            g.check_i5(V2_1_ACTIVATION_HEIGHT, V2_1_ACTIVATION_HEIGHT + g.d_offset),
            Err(BtcGateError::VersionBoundaryInWindow { .. })
        ));
        assert!(matches!(
            g.check_i5(TRIAL_START_HEIGHT - 1, TRIAL_START_HEIGHT - 1 + g.d_offset),
            Err(BtcGateError::BeforeTrialStart { .. })
        ));
    }
}
