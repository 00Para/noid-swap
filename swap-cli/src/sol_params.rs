//! Solana (`SOL`, SPL `USDT`, SPL `USDC`) pair parameters, cluster allowlists,
//! and `(I1)..(I5)` cross-chain timing & safety gates.
//!
//! Completely separate from Ethereum [`crate::params`] so all existing ETH swapfile
//! digests and tests remain 100% unchanged.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
pub use sol_htlc::constants::{
    ASSOCIATED_TOKEN_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID, COMPUTE_BUDGET_PROGRAM_ID,
};
use sol_htlc::constants::{
    DEVNET_USDC_MINT, MAINNET_USDC_MINT, MAINNET_USDT_MINT, NATIVE_SOL_MINT,
    SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
};

use crate::params::{
    auth_boundary_guard_with_blocks, blocks_until_rotation, I1Report, RotationGuard,
    AUTH_BOUNDARIES, B_EPOCH, B_FINAL, NOID_FINALITY_DEPTH, TAU_FAST_S, TRIAL_START_HEIGHT,
    V2_1_ACTIVATION_HEIGHT,
};

// ------------------------------------------------------------------ Pinned Solana constants

/// Pinned Solana Mainnet-Beta genesis hash (Base58).
pub const MAINNET_GENESIS_HASH: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/// Pinned Solana Devnet genesis hash (Base58).
pub const DEVNET_GENESIS_HASH: &str = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/// Solana BPF Loader Upgradeable program ID (`BPFLoaderUpgradeab1e11111111111111111111111`).
pub const BPF_LOADER_UPGRADEABLE_ID_B58: &str = "BPFLoaderUpgradeab1e11111111111111111111111";

/// Solana Associated Token Account Program ID (`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`).
pub const ASSOCIATED_TOKEN_PROGRAM_ID_B58: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/// Solana Compute Budget Program ID (`ComputeBudget111111111111111111111111111111`).
pub const COMPUTE_BUDGET_PROGRAM_ID_B58: &str = "ComputeBudget111111111111111111111111111111";

/// Solana 0-byte account rent-exemption floor (lamports).
pub const SOLANA_RENT_EXEMPT_ZERO_BYTES: u64 = 890_880;

/// Rent-exempt minimum lamports for the 228-byte `LockAccount` `escrow_pda`.
pub const ESCROW_RENT_LAMPORTS: u64 = 2_477_760;

/// Rent-exempt minimum lamports for the 165-byte SPL Token v1 `vault_pda` (or ATA).
pub const VAULT_RENT_LAMPORTS: u64 = 2_039_280;

/// Combined rent reclaimed by Bob on SPL `Close` (`escrow_pda` + closed `vault_pda`).
pub const SPL_TOTAL_RENT_LAMPORTS: u64 = ESCROW_RENT_LAMPORTS + VAULT_RENT_LAMPORTS;

// ------------------------------------------------------------------ Cluster & Asset

/// Solana cluster identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SolCluster {
    Mainnet,
    Devnet,
    Localnet,
}

impl SolCluster {
    pub fn as_str(self) -> &'static str {
        match self {
            SolCluster::Mainnet => "mainnet",
            SolCluster::Devnet => "devnet",
            SolCluster::Localnet => "localnet",
        }
    }

    /// Exact pinned Base58 genesis hash for `Mainnet` and `Devnet`; `None` for `Localnet`.
    pub const fn genesis_hash(self) -> Option<&'static str> {
        match self {
            SolCluster::Mainnet => Some(MAINNET_GENESIS_HASH),
            SolCluster::Devnet => Some(DEVNET_GENESIS_HASH),
            SolCluster::Localnet => None,
        }
    }
}

impl fmt::Display for SolCluster {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SolCluster {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim() {
            "mainnet" | "mainnet-beta" => Ok(SolCluster::Mainnet),
            "devnet" => Ok(SolCluster::Devnet),
            "localnet" => Ok(SolCluster::Localnet),
            other => Err(format!(
                "unknown Solana cluster {other:?} (expected mainnet, devnet, or localnet)"
            )),
        }
    }
}

/// Supported Solana swap leg assets: Native SOL and allowlisted SPL Token v1 stablecoins.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SolAsset {
    Sol,
    Usdt,
    Usdc,
}

impl SolAsset {
    pub const fn as_str(self) -> &'static str {
        match self {
            SolAsset::Sol => "sol",
            SolAsset::Usdt => "usdt",
            SolAsset::Usdc => "usdc",
        }
    }

    pub const fn symbol(self) -> &'static str {
        match self {
            SolAsset::Sol => "SOL",
            SolAsset::Usdt => "USDT",
            SolAsset::Usdc => "USDC",
        }
    }

    pub const fn is_native(self) -> bool {
        matches!(self, SolAsset::Sol)
    }

    /// Token decimals: `9` for native SOL lamports, `6` for SPL USDT/USDC.
    pub const fn decimals(self) -> u8 {
        match self {
            SolAsset::Sol => 9,
            SolAsset::Usdt | SolAsset::Usdc => 6,
        }
    }

    /// Fail-closed mint allowlist per cluster:
    /// - `Mainnet`: `SOL`, `USDT` (`Es9vMF...`), `USDC` (`EPjFWd...`).
    /// - `Devnet`: `SOL`, `USDC` (`4zMMC9...`) ONLY — fails closed on Devnet `USDT`.
    /// - `Localnet`: `SOL`, `USDC` (`4zMMC9...`) ONLY — fails closed on Localnet `USDT`.
    pub fn mint_for_cluster(self, cluster: SolCluster) -> Result<[u8; 32], String> {
        match (self, cluster) {
            (SolAsset::Sol, _) => Ok(NATIVE_SOL_MINT),
            (SolAsset::Usdt, SolCluster::Mainnet) => Ok(MAINNET_USDT_MINT),
            (SolAsset::Usdc, SolCluster::Mainnet) => Ok(MAINNET_USDC_MINT),
            (SolAsset::Usdc, SolCluster::Devnet | SolCluster::Localnet) => Ok(DEVNET_USDC_MINT),
            (SolAsset::Usdt, SolCluster::Devnet) => Err(
                "USDT is not allowlisted on Solana devnet (fail-closed: devnet allows SOL and USDC only)"
                    .into(),
            ),
            (SolAsset::Usdt, SolCluster::Localnet) => Err(
                "USDT is not allowlisted on Solana localnet (fail-closed: localnet allows SOL and USDC only)"
                    .into(),
            ),
        }
    }
}

impl fmt::Display for SolAsset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SolAsset {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim() {
            "sol" => Ok(SolAsset::Sol),
            "usdt" => Ok(SolAsset::Usdt),
            "usdc" => Ok(SolAsset::Usdc),
            other => Err(format!("unknown Solana asset {other:?} (expected sol, usdt, or usdc)")),
        }
    }
}

// ------------------------------------------------------------------ Profile & Gates

/// Named timing, cap, and safety profiles for Solana swaps.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SolProfileName {
    SolMainnet,
    SolDevnet,
    SolRehearsal,
}

impl SolProfileName {
    pub const fn as_str(self) -> &'static str {
        match self {
            SolProfileName::SolMainnet => "sol-mainnet",
            SolProfileName::SolDevnet => "sol-devnet",
            SolProfileName::SolRehearsal => "sol-rehearsal",
        }
    }

    pub const fn cluster(self) -> SolCluster {
        match self {
            SolProfileName::SolMainnet => SolCluster::Mainnet,
            SolProfileName::SolDevnet => SolCluster::Devnet,
            // MEDIUM-2: Pin SolRehearsal to Devnet (`DEVNET_GENESIS_HASH`), aligned with `sol/scripts/live.js`,
            // so a rehearsal swap can NEVER accidentally run against Mainnet.
            SolProfileName::SolRehearsal => SolCluster::Devnet,
        }
    }

    pub const fn gates(self) -> &'static SolGates {
        match self {
            SolProfileName::SolMainnet => &SOL_MAINNET,
            SolProfileName::SolDevnet => &SOL_DEVNET,
            SolProfileName::SolRehearsal => &SOL_REHEARSAL,
        }
    }
}

impl fmt::Display for SolProfileName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SolProfileName {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim() {
            "sol-mainnet" => Ok(SolProfileName::SolMainnet),
            "sol-devnet" => Ok(SolProfileName::SolDevnet),
            "sol-rehearsal" => Ok(SolProfileName::SolRehearsal),
            other => Err(format!(
                "unknown Solana profile {other:?} (expected sol-mainnet, sol-devnet, or sol-rehearsal)"
            )),
        }
    }
}

/// All `(I1)..(I5)` timing budgets, caps, dual-RPC skew bounds, and program pins for one Solana profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SolGates {
    pub name: SolProfileName,
    pub cluster: SolCluster,
    /// Parano1d planning-fast block interval (seconds).
    pub tau_fast_s: u64,
    /// Alice's nominal reveal window on Solana (`W_A`, seconds).
    pub w_a_s: u64,
    /// Alice's minimum acceptable reveal window (`W_A_min`, seconds, `(I3)`).
    pub w_a_min_s: u64,
    /// Alice's reveal cutoff margin before `timelock` (`M_A`, seconds, `(I2)`).
    pub m_a_s: u64,
    /// Solana finalized-commitment latency budget (seconds).
    pub sol_finality_s: u64,
    /// Solana inclusion-delay budget `DE` (seconds).
    pub de_s: u64,
    /// Alice's rebroadcast interval `RA` (seconds).
    pub ra_s: u64,
    /// Reveal detection latency `Delta_detect` (seconds).
    pub delta_detect_s: u64,
    /// Twice the Parano1d proving budget `2 * P_auth` (seconds).
    pub two_p_auth_s: u64,
    /// Parano1d epoch-anchor rotation budget (blocks).
    pub b_epoch: u64,
    /// Parano1d relay-floor / congestion wait budget (blocks).
    pub b_fee: u64,
    /// Parano1d inclusion + finality depth (`NF + 1 = 19` blocks, chain fact).
    pub b_final: u64,
    /// Parano1d operational/reorg slack (blocks).
    pub b_safety: u64,
    /// Precomputed `RHS(I1)` for `w_a_s` (verified by [`SolGates::validate`]).
    pub rhs_i1: u64,
    /// Parano1d blocks allocated for Alice's funding inclusion.
    pub b_fund: u64,
    /// Parano1d blocks allocated for Bob to lock after funding finality.
    pub b_bob: u64,
    /// Explicit safety/rounding margin added into `d_offset`.
    pub margin: u64,
    /// Parano1d deadline offset: `D = H_create + d_offset`.
    pub d_offset: u64,
    /// Require two independent Solana RPCs agreeing before committing funds/revealing.
    pub requires_second_node: bool,
    /// Fail closed if the Solana HTLC program still has a non-null upgrade authority.
    pub requires_immutable_program: bool,
    /// Pinned Solana HTLC program ID (`None` on Mainnet = FAIL-CLOSED until deployed & pinned!).
    pub pinned_program_id: Option<[u8; 32]>,
    /// Maximum NOID swap size in micro-NOID.
    pub max_noid_micro: u64,
    /// Maximum Native SOL swap size in lamports.
    pub max_sol_lamports: u64,
    /// Maximum SPL stablecoin swap size in base units (6 decimals).
    pub max_spl_units: u64,
    /// Solana 0-byte rent-exemption minimum for Native SOL payouts to fresh receivers.
    pub min_native_sol_lamports: u64,
    /// Maximum allowed finalized slot skew between two Solana RPCs.
    pub max_slot_skew: u64,
    /// Maximum allowed finalized `blockTime` skew (seconds) between two Solana RPCs.
    pub max_time_skew_s: u64,
}

/// Mainnet Solana profile (~4h34m nominal Parano1d deadline, immutable program required,
/// pinned to live immutable Mainnet-Beta HTLC program `28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW`).
pub const SOL_MAINNET: SolGates = SolGates {
    name: SolProfileName::SolMainnet,
    cluster: SolCluster::Mainnet,
    tau_fast_s: TAU_FAST_S,
    w_a_s: 3_600,
    w_a_min_s: 2_880,
    m_a_s: 300,
    sol_finality_s: 30,
    de_s: 30,
    ra_s: 60,
    delta_detect_s: 120,
    two_p_auth_s: 40,
    b_epoch: B_EPOCH,
    b_fee: 60,
    b_final: B_FINAL,
    b_safety: 31,
    rhs_i1: 442,
    b_fund: 10,
    b_bob: 60,
    margin: 17,
    d_offset: 548,
    requires_second_node: true,
    requires_immutable_program: true,
    pinned_program_id: Some([
        0x10, 0xe2, 0x24, 0x58, 0xa1, 0xcd, 0x18, 0xfc,
        0x4b, 0xfd, 0x7a, 0xdb, 0x2c, 0x5d, 0x88, 0xfc,
        0xab, 0x70, 0x0b, 0xa4, 0x08, 0x83, 0x1d, 0x46,
        0x9b, 0x08, 0x61, 0xe7, 0x2d, 0x9e, 0xbd, 0x69,
    ]),
    max_noid_micro: 500_000_000,
    max_sol_lamports: 25_000_000_000,
    max_spl_units: 2_500_000_000,
    min_native_sol_lamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
    max_slot_skew: 50,
    max_time_skew_s: 30,
};

/// Devnet Solana profile (SOL + Devnet USDC only, 2-RPC default, mutable program warned).
pub const SOL_DEVNET: SolGates = SolGates {
    name: SolProfileName::SolDevnet,
    cluster: SolCluster::Devnet,
    tau_fast_s: TAU_FAST_S,
    w_a_s: 1_200,
    w_a_min_s: 960,
    m_a_s: 300,
    sol_finality_s: 30,
    de_s: 30,
    ra_s: 60,
    delta_detect_s: 60,
    two_p_auth_s: 40,
    b_epoch: 0,
    b_fee: 10,
    b_final: B_FINAL,
    b_safety: 5,
    rhs_i1: 99,
    b_fund: 5,
    b_bob: 20,
    margin: 7,
    d_offset: 150,
    requires_second_node: true,
    requires_immutable_program: false,
    pinned_program_id: None,
    max_noid_micro: 20_000_000,
    max_sol_lamports: 500_000_000,
    max_spl_units: 25_000_000,
    min_native_sol_lamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
    max_slot_skew: 50,
    max_time_skew_s: 30,
};

/// Devnet rehearsal Solana profile (short windows, single node permitted, pinned to `DEVNET_GENESIS_HASH`).
pub const SOL_REHEARSAL: SolGates = SolGates {
    name: SolProfileName::SolRehearsal,
    cluster: SolCluster::Devnet,
    tau_fast_s: TAU_FAST_S,
    w_a_s: 600,
    w_a_min_s: 480,
    m_a_s: 180,
    sol_finality_s: 0,
    de_s: 15,
    ra_s: 30,
    delta_detect_s: 60,
    two_p_auth_s: 40,
    b_epoch: 0,
    b_fee: 10,
    b_final: B_FINAL,
    b_safety: 5,
    rhs_i1: 69,
    b_fund: 5,
    b_bob: 20,
    margin: 9,
    d_offset: 122,
    requires_second_node: false,
    requires_immutable_program: false,
    pinned_program_id: None,
    max_noid_micro: 20_000_000,
    max_sol_lamports: 500_000_000,
    max_spl_units: 25_000_000,
    min_native_sol_lamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
    max_slot_skew: 50,
    max_time_skew_s: 30,
};

// ------------------------------------------------------------------ Errors

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SolGateError {
    BadProfile(String),
    BobUnsafe {
        deadline: u64,
        h_now: u64,
        needed: u64,
        available: u64,
    },
    TimelockNotInFuture {
        now: i64,
        timelock: i64,
    },
    RevealWindowTooShort {
        window_s: u64,
        minimum_s: u64,
    },
    LockExpired {
        max_sol_time: i64,
        timelock: i64,
    },
    RevealCutoffPassed {
        max_sol_time: i64,
        cutoff: i64,
    },
    VersionBoundaryInWindow {
        h_create: u64,
        deadline: u64,
        window_end: u64,
        boundary: u64,
    },
    BeforeTrialStart {
        h_create: u64,
        start: u64,
    },
    ZeroAmount,
    NoidAmountAboveCap {
        profile: SolProfileName,
        amount: u64,
        cap: u64,
    },
    SolAmountAboveCap {
        profile: SolProfileName,
        asset: SolAsset,
        amount: u64,
        cap: u64,
    },
    NativeSolBelowRentFloor {
        receiver_balance: u64,
        amount: u64,
        min_floor: u64,
    },
    MainnetProgramNotPinned,
    ProgramIdMismatch {
        expected: String,
        got: String,
    },
    ReservedProgramId(String),
    Overflow,
}

impl fmt::Display for SolGateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SolGateError::BadProfile(why) => write!(f, "invalid Solana profile: {why}"),
            SolGateError::BobUnsafe { deadline, h_now, needed, available } => write!(
                f,
                "(I1) Bob unsafe: D - H_now = {deadline} - {h_now} = {available} blocks, needs >= {needed}"
            ),
            SolGateError::TimelockNotInFuture { now, timelock } => {
                write!(f, "Solana timelock {timelock} is not strictly after cluster time {now}")
            }
            SolGateError::RevealWindowTooShort { window_s, minimum_s } => {
                write!(f, "(I3) Solana reveal window {window_s} s < W_A_min {minimum_s} s")
            }
            SolGateError::LockExpired { max_sol_time, timelock } => write!(
                f,
                "(I2) Solana lock expired: conservative max_block_time {max_sol_time} >= timelock {timelock}"
            ),
            SolGateError::RevealCutoffPassed { max_sol_time, cutoff } => write!(
                f,
                "(I2) Solana claim cutoff passed: conservative max_block_time {max_sol_time} > timelock - M_A = {cutoff}"
            ),
            SolGateError::VersionBoundaryInWindow { h_create, deadline, window_end, boundary } => {
                write!(
                    f,
                    "(I5) Parano1d authorization version changes at {boundary}, inside [{h_create}, {window_end}] (D = {deadline} + B_post)"
                )
            }
            SolGateError::BeforeTrialStart { h_create, start } => {
                write!(f, "(I5) height {h_create} is before trial start {start}")
            }
            SolGateError::ZeroAmount => write!(f, "swap amount must be strictly greater than zero"),
            SolGateError::NoidAmountAboveCap { profile, amount, cap } => write!(
                f,
                "profile {profile} refuses {amount} micro-NOID (cap {cap})"
            ),
            SolGateError::SolAmountAboveCap { profile, asset, amount, cap } => write!(
                f,
                "profile {profile} refuses {amount} base units of {asset} (cap {cap})"
            ),
            SolGateError::NativeSolBelowRentFloor { receiver_balance, amount, min_floor } => write!(
                f,
                "Native SOL post-claim receiver balance ({receiver_balance} + {amount}) is below Solana 0-byte rent-exemption floor {min_floor} lamports"
            ),
            SolGateError::MainnetProgramNotPinned => write!(
                f,
                "sol-mainnet is FAIL-CLOSED: HTLC program ID has not been deployed and pinned yet (pinned_program_id = None)"
            ),
            SolGateError::ProgramIdMismatch { expected, got } => write!(
                f,
                "program ID {got} does not match pinned Solana HTLC program ID {expected}"
            ),
            SolGateError::ReservedProgramId(pk) => {
                write!(f, "refusing reserved Solana system/token/mint pubkey as HTLC program ID: {pk}")
            }
            SolGateError::Overflow => write!(f, "Solana gate arithmetic overflow"),
        }
    }
}

impl std::error::Error for SolGateError {}

// ------------------------------------------------------------------ Gate calculations

/// Returns `true` if `pk` is a well-known reserved Solana program or pinned token mint ID.
pub fn is_reserved_program_id(pk: &[u8; 32]) -> bool {
    *pk == SYSTEM_PROGRAM_ID
        || *pk == SPL_TOKEN_PROGRAM_ID
        || *pk == SPL_TOKEN_2022_PROGRAM_ID
        || *pk == ASSOCIATED_TOKEN_PROGRAM_ID
        || *pk == COMPUTE_BUDGET_PROGRAM_ID
        || *pk == BPF_LOADER_UPGRADEABLE_ID
        || *pk == MAINNET_USDT_MINT
        || *pk == MAINNET_USDC_MINT
        || *pk == DEVNET_USDC_MINT
}

impl SolGates {
    /// `B_post = B_epoch + B_fee + B_final + B_safety`.
    pub const fn b_post(&self) -> u64 {
        self.b_epoch + self.b_fee + self.b_final + self.b_safety
    }

    /// T6 epoch-rotation guard: `ceil(P_auth / tau_fast) + 3` where `P_auth = ceil(two_p_auth_s / 2)`.
    pub const fn rotation_guard_blocks(&self) -> u64 {
        let p_auth = self.two_p_auth_s.div_ceil(2);
        p_auth.div_ceil(self.tau_fast_s) + 3
    }

    /// T6: avoid starting a NOID claim proof in the last `rotation_guard_blocks` blocks of an epoch.
    pub fn rotation_guard(&self, child_height: u64) -> RotationGuard {
        let left = blocks_until_rotation(child_height);
        if left <= self.rotation_guard_blocks() {
            RotationGuard::WaitForBoundary { blocks: left }
        } else {
            RotationGuard::ProveNow
        }
    }

    /// H-guard against an explicit boundary list: avoid proving in the last `rotation_guard_blocks`
    /// blocks before an owner-authorization version boundary.
    pub fn auth_boundary_guard_in(&self, child_height: u64, boundaries: &[u64]) -> RotationGuard {
        auth_boundary_guard_with_blocks(child_height, self.rotation_guard_blocks(), boundaries)
    }

    /// H-guard against [`AUTH_BOUNDARIES`]: avoid proving in the last `rotation_guard_blocks`
    /// blocks before an owner-authorization version boundary.
    pub fn auth_boundary_guard(&self, child_height: u64) -> RotationGuard {
        self.auth_boundary_guard_in(child_height, AUTH_BOUNDARIES)
    }

    /// Checked right-hand side of `(I1)` for a Solana reveal window `w_a_s` (`MEDIUM-7`):
    /// `ceil((w_a_s + delta_detect_s + two_p_auth_s) / tau_fast_s) + B_post`.
    pub fn checked_rhs_i1(&self, w_a_s: u64) -> Result<u64, SolGateError> {
        if self.tau_fast_s == 0 {
            return Err(SolGateError::BadProfile(format!(
                "{}: tau_fast_s must be non-zero",
                self.name
            )));
        }
        let num = w_a_s
            .checked_add(self.delta_detect_s)
            .and_then(|v| v.checked_add(self.two_p_auth_s))
            .ok_or(SolGateError::Overflow)?;
        let blocks = num.div_ceil(self.tau_fast_s);
        let b_post = self
            .b_epoch
            .checked_add(self.b_fee)
            .and_then(|v| v.checked_add(self.b_final))
            .and_then(|v| v.checked_add(self.b_safety))
            .ok_or(SolGateError::Overflow)?;
        blocks.checked_add(b_post).ok_or(SolGateError::Overflow)
    }

    /// Right-hand side of `(I1)` for a Solana reveal window `w_a_s`:
    /// `ceil((w_a_s + delta_detect_s + two_p_auth_s) / tau_fast_s) + B_post`.
    pub const fn rhs_i1(&self, w_a_s: u64) -> u64 {
        (w_a_s + self.delta_detect_s + self.two_p_auth_s).div_ceil(self.tau_fast_s) + self.b_post()
    }

    /// Bob's lock-by Parano1d height for reveal window `w_a_s`: `D - RHS(I1)(w_a_s)`.
    pub const fn lock_by_height(&self, deadline: u64, w_a_s: u64) -> u64 {
        deadline.saturating_sub(self.rhs_i1(w_a_s))
    }

    /// Alice's Parano1d deadline: `D = H_create + d_offset`.
    pub fn alice_deadline(&self, h_create: u64) -> Result<u64, SolGateError> {
        h_create.checked_add(self.d_offset).ok_or(SolGateError::Overflow)
    }

    /// `(I1)` Bob's safety inequality: `D - H_now >= RHS(I1)(timelock - now_sol_time)`.
    pub fn check_i1(
        &self,
        deadline: u64,
        h_now: u64,
        timelock: i64,
        now_sol_time: i64,
    ) -> Result<I1Report, SolGateError> {
        if timelock <= now_sol_time {
            return Err(SolGateError::TimelockNotInFuture { now: now_sol_time, timelock });
        }
        let diff = timelock.checked_sub(now_sol_time).ok_or(SolGateError::Overflow)?;
        let window_s = u64::try_from(diff).map_err(|_| SolGateError::Overflow)?;
        let needed = self.checked_rhs_i1(window_s)?;
        let available = deadline.saturating_sub(h_now);
        if available < needed {
            return Err(SolGateError::BobUnsafe { deadline, h_now, needed, available });
        }
        Ok(I1Report { needed, available, slack: available - needed })
    }

    /// `(I3)` Alice's liveness floor: `timelock - now_sol_time >= W_A_min`.
    pub fn check_i3(&self, timelock: i64, now_sol_time: i64) -> Result<(), SolGateError> {
        if timelock <= now_sol_time {
            return Err(SolGateError::TimelockNotInFuture { now: now_sol_time, timelock });
        }
        let diff = timelock.checked_sub(now_sol_time).ok_or(SolGateError::Overflow)?;
        let window_s = u64::try_from(diff).map_err(|_| SolGateError::Overflow)?;
        if window_s < self.w_a_min_s {
            return Err(SolGateError::RevealWindowTooShort {
                window_s,
                minimum_s: self.w_a_min_s,
            });
        }
        Ok(())
    }

    /// `(I2)` Alice's pre-reveal claim cutoff using the **conservative upper bound**
    /// `max_sol_time` across RPCs (audit CRITICAL-3):
    /// requires BOTH `max_sol_time < timelock` AND `max_sol_time <= timelock - M_A`.
    pub fn check_i2_claim_cutoff(
        &self,
        max_sol_time: i64,
        timelock: i64,
    ) -> Result<(), SolGateError> {
        if max_sol_time >= timelock {
            return Err(SolGateError::LockExpired { max_sol_time, timelock });
        }
        let m_a = i64::try_from(self.m_a_s).map_err(|_| SolGateError::Overflow)?;
        let cutoff = timelock.checked_sub(m_a).ok_or(SolGateError::Overflow)?;
        if max_sol_time > cutoff {
            return Err(SolGateError::RevealCutoffPassed { max_sol_time, cutoff });
        }
        Ok(())
    }

    /// Bob's refund maturity check using the **conservative lower bound** `min_sol_time`
    /// across RPCs (audit CRITICAL-3): `min_sol_time >= timelock`.
    pub const fn check_refund_ready(&self, min_sol_time: i64, timelock: i64) -> bool {
        min_sol_time >= timelock
    }

    /// `(I5)` creation gate against an explicit boundary list across `[H_create, D + B_post]`.
    pub fn check_i5_create_with_boundaries(
        &self,
        h_create: u64,
        deadline: u64,
        boundaries: &[u64],
    ) -> Result<(), SolGateError> {
        let end = deadline.checked_add(self.b_post()).ok_or(SolGateError::Overflow)?;
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                return Err(SolGateError::VersionBoundaryInWindow {
                    h_create,
                    deadline,
                    window_end: end,
                    boundary,
                });
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(SolGateError::BeforeTrialStart { h_create, start: TRIAL_START_HEIGHT });
        }
        Ok(())
    }

    /// Backwards-compatible alias for [`Self::check_i5_create_with_boundaries`].
    pub fn check_i5_with_boundaries(
        &self,
        h_create: u64,
        deadline: u64,
        boundaries: &[u64],
    ) -> Result<(), SolGateError> {
        self.check_i5_create_with_boundaries(h_create, deadline, boundaries)
    }

    /// `(I5)` creation gate against [`AUTH_BOUNDARIES`].
    pub fn check_i5_create(&self, h_create: u64, deadline: u64) -> Result<(), SolGateError> {
        self.check_i5_create_with_boundaries(h_create, deadline, AUTH_BOUNDARIES)
    }

    /// `(I5)` Parano1d owner-authorization version boundary check across `[H_create, D + B_post]`.
    /// Delegates to [`Self::check_i5_create`].
    pub fn check_i5(&self, h_create: u64, deadline: u64) -> Result<(), SolGateError> {
        self.check_i5_create(h_create, deadline)
    }

    /// `(I5)` load gate against an explicit boundary list (prevents Trap R2):
    /// hard-refuses `h_create < TRIAL_START_HEIGHT` and boundaries `<= V2_1_ACTIVATION_HEIGHT`,
    /// while returning `Ok(Some(warning))` for any future boundary `b > V2_1_ACTIVATION_HEIGHT`.
    pub fn check_i5_load_with_boundaries(
        &self,
        h_create: u64,
        deadline: u64,
        boundaries: &[u64],
    ) -> Result<Option<String>, SolGateError> {
        let end = deadline.checked_add(self.b_post()).ok_or(SolGateError::Overflow)?;
        let mut crossed_future: Vec<u64> = Vec::new();
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                if boundary <= V2_1_ACTIVATION_HEIGHT {
                    return Err(SolGateError::VersionBoundaryInWindow {
                        h_create,
                        deadline,
                        window_end: end,
                        boundary,
                    });
                }
                crossed_future.push(boundary);
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(SolGateError::BeforeTrialStart { h_create, start: TRIAL_START_HEIGHT });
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
                "(I5 load warning) SOL swap window [{h_create}, {end}] (D={deadline}) spans future owner-authorization version boundary {list}; keeping swap loadable for claim/refund"
            )))
        }
    }

    /// `(I5)` load gate against [`AUTH_BOUNDARIES`].
    pub fn check_i5_load(
        &self,
        h_create: u64,
        deadline: u64,
    ) -> Result<Option<String>, SolGateError> {
        self.check_i5_load_with_boundaries(h_create, deadline, AUTH_BOUNDARIES)
    }

    /// Verify NOID amount is strictly positive and within profile cap.
    pub fn check_noid_cap(&self, amount_micronoid: u64) -> Result<(), SolGateError> {
        if amount_micronoid == 0 {
            return Err(SolGateError::ZeroAmount);
        }
        if amount_micronoid > self.max_noid_micro {
            return Err(SolGateError::NoidAmountAboveCap {
                profile: self.name,
                amount: amount_micronoid,
                cap: self.max_noid_micro,
            });
        }
        Ok(())
    }

    /// Verify Solana asset amount is strictly positive and within the profile's asset cap.
    pub fn check_amount_cap(&self, asset: SolAsset, amount: u64) -> Result<(), SolGateError> {
        if amount == 0 {
            return Err(SolGateError::ZeroAmount);
        }
        let cap = match asset {
            SolAsset::Sol => self.max_sol_lamports,
            SolAsset::Usdt | SolAsset::Usdc => self.max_spl_units,
        };
        if amount > cap {
            return Err(SolGateError::SolAmountAboveCap {
                profile: self.name,
                asset,
                amount,
                cap,
            });
        }
        Ok(())
    }

    /// Verify Native SOL payout leaves the receiver at or above the 0-byte rent-exemption floor (`890,880`).
    pub fn check_native_sol_rent_floor(
        &self,
        receiver_balance: u64,
        amount: u64,
    ) -> Result<(), SolGateError> {
        if receiver_balance.saturating_add(amount) < self.min_native_sol_lamports {
            return Err(SolGateError::NativeSolBelowRentFloor {
                receiver_balance,
                amount,
                min_floor: self.min_native_sol_lamports,
            });
        }
        Ok(())
    }

    /// Validate HTLC program ID against reserved IDs and profile pin policy.
    /// `SolMainnet` FAILS CLOSED while `pinned_program_id` is `None`.
    pub fn check_program_id(&self, program_id: &[u8; 32]) -> Result<(), SolGateError> {
        if is_reserved_program_id(program_id) {
            return Err(SolGateError::ReservedProgramId(
                sol_htlc::encode_base58_32(program_id).as_str().to_string(),
            ));
        }
        match (self.name, self.pinned_program_id) {
            (SolProfileName::SolMainnet, None) => Err(SolGateError::MainnetProgramNotPinned),
            (_, Some(pin)) if *program_id != pin => Err(SolGateError::ProgramIdMismatch {
                expected: sol_htlc::encode_base58_32(&pin).as_str().to_string(),
                got: sol_htlc::encode_base58_32(program_id).as_str().to_string(),
            }),
            _ => Ok(()),
        }
    }

    /// Verify all internal `(I1)..(I5)` algebraic & safety invariants of this profile.
    pub fn validate(&self) -> Result<(), SolGateError> {
        let bad = |why: String| Err(SolGateError::BadProfile(format!("{}: {why}", self.name)));
        if self.tau_fast_s == 0
            || self.w_a_s == 0
            || self.w_a_min_s == 0
            || self.m_a_s == 0
            || self.two_p_auth_s == 0
        {
            return bad("tau_fast, W_A, W_A_min, M_A, and 2*P_auth must be non-zero".into());
        }
        if self.w_a_min_s > self.w_a_s {
            return bad(format!("(I3) W_A_min {} > W_A {}", self.w_a_min_s, self.w_a_s));
        }
        if self.b_final != B_FINAL {
            return bad(format!(
                "B_final {} != Parano1d finality NF + 1 = {B_FINAL} (NF = {NOID_FINALITY_DEPTH})",
                self.b_final
            ));
        }
        if self.m_a_s <= self.sol_finality_s {
            return bad(format!(
                "(I2) M_A {} s does not strictly exceed sol_finality {} s",
                self.m_a_s, self.sol_finality_s
            ));
        }
        let alice_window = self.w_a_min_s.saturating_sub(self.m_a_s);
        if alice_window < self.sol_finality_s + self.delta_detect_s {
            return bad(format!(
                "(I2)/(I3) W_A_min - M_A = {alice_window} s < sol_finality + Delta_detect = {} s",
                self.sol_finality_s + self.delta_detect_s
            ));
        }
        let reorg_margin = self.sol_finality_s + 2 * self.de_s + self.ra_s;
        if self.m_a_s < reorg_margin {
            return bad(format!(
                "(I2) M_A {} s < sol_finality + 2*DE + RA = {reorg_margin} s",
                self.m_a_s
            ));
        }
        let min_window = self.de_s + self.sol_finality_s + self.ra_s + self.m_a_s;
        if self.w_a_min_s < min_window {
            return bad(format!(
                "(I3) W_A_min {} s < DE + sol_finality + RA + M_A = {min_window} s",
                self.w_a_min_s
            ));
        }
        let computed_rhs = self.checked_rhs_i1(self.w_a_s)?;
        if self.rhs_i1 != computed_rhs {
            return bad(format!(
                "(I1) stored rhs_i1 {} != formula rhs_i1(W_A) {computed_rhs}",
                self.rhs_i1
            ));
        }
        let derived_d_offset = self
            .b_fund
            .checked_add(self.b_final)
            .and_then(|v| v.checked_add(self.b_bob))
            .and_then(|v| v.checked_add(computed_rhs))
            .and_then(|v| v.checked_add(self.margin))
            .ok_or(SolGateError::Overflow)?;
        if self.d_offset != derived_d_offset {
            return bad(format!(
                "d_offset {} != B_fund + B_final + B_bob + RHS(I1) + margin = {derived_d_offset}",
                self.d_offset
            ));
        }
        if self.cluster != self.name.cluster() {
            return bad(format!(
                "cluster {} does not match profile {} pinned cluster {}",
                self.cluster,
                self.name,
                self.name.cluster()
            ));
        }
        if self.rotation_guard_blocks() > self.b_safety {
            return bad(format!(
                "T6 rotation guard {} blocks > B_safety {}",
                self.rotation_guard_blocks(),
                self.b_safety
            ));
        }
        if self.min_native_sol_lamports < SOLANA_RENT_EXEMPT_ZERO_BYTES {
            return bad(format!(
                "min_native_sol_lamports {} < Solana 0-byte rent-exemption floor {SOLANA_RENT_EXEMPT_ZERO_BYTES}",
                self.min_native_sol_lamports
            ));
        }
        if self.max_noid_micro == 0
            || self.max_sol_lamports < self.min_native_sol_lamports
            || self.max_spl_units == 0
        {
            return bad("amount caps must be non-zero and max_sol_lamports >= rent floor".into());
        }
        if self.name == SolProfileName::SolMainnet {
            if !self.requires_second_node {
                return bad("sol-mainnet must require a second Solana RPC node".into());
            }
            if !self.requires_immutable_program {
                return bad("sol-mainnet must require an immutable Solana program".into());
            }
            if self.b_epoch < B_EPOCH {
                return bad(format!(
                    "sol-mainnet must budget at least one full epoch ({B_EPOCH} blocks)"
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_three_profiles_validate_and_match_exact_formulas() {
        for profile in [
            SolProfileName::SolMainnet,
            SolProfileName::SolDevnet,
            SolProfileName::SolRehearsal,
        ] {
            let g = profile.gates();
            g.validate().unwrap_or_else(|e| panic!("{profile} failed validate: {e}"));
        }

        // Exact pinned arithmetic checks
        assert_eq!(SOL_MAINNET.b_post(), 254);
        assert_eq!(SOL_MAINNET.rhs_i1(SOL_MAINNET.w_a_s), 442);
        assert_eq!(SOL_MAINNET.d_offset, 548);
        assert!(SOL_MAINNET.requires_second_node);
        assert!(SOL_MAINNET.requires_immutable_program);
        assert_eq!(
            SOL_MAINNET.pinned_program_id.map(|pk| crate::solkey::pubkey_b58(&pk)),
            Some("28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW".to_string())
        );

        assert_eq!(SOL_DEVNET.b_post(), 34);
        assert_eq!(SOL_DEVNET.rhs_i1(SOL_DEVNET.w_a_s), 99);
        assert_eq!(SOL_DEVNET.d_offset, 150);
        assert!(SOL_DEVNET.requires_second_node);
        assert!(!SOL_DEVNET.requires_immutable_program);

        assert_eq!(SOL_REHEARSAL.b_post(), 34);
        assert_eq!(SOL_REHEARSAL.rhs_i1(SOL_REHEARSAL.w_a_s), 69);
        assert_eq!(SOL_REHEARSAL.d_offset, 122);
        assert_eq!(SOL_REHEARSAL.cluster, SolCluster::Devnet);
        assert_eq!(SOL_REHEARSAL.cluster.genesis_hash(), Some(DEVNET_GENESIS_HASH));
        assert_eq!(SolProfileName::SolRehearsal.cluster(), SolCluster::Devnet);
        assert!(!SOL_REHEARSAL.requires_second_node);
        assert!(!SOL_REHEARSAL.requires_immutable_program);
    }

    #[test]
    fn checked_arithmetic_returns_overflow_instead_of_panicking() {
        // MEDIUM-7: extreme timelocks / window values return Err(Overflow), never panic.
        assert_eq!(SOL_DEVNET.checked_rhs_i1(u64::MAX), Err(SolGateError::Overflow));
        assert_eq!(
            SOL_DEVNET.check_i1(500_000, 499_000, i64::MAX, -10),
            Err(SolGateError::Overflow)
        );
        assert_eq!(
            SOL_DEVNET.check_i3(i64::MAX, -10),
            Err(SolGateError::Overflow)
        );
        assert_eq!(
            SOL_DEVNET.check_i2_claim_cutoff(i64::MIN, i64::MIN + 1),
            Err(SolGateError::Overflow)
        );

        // MEDIUM-2: SolRehearsal mutated to Mainnet/Localnet fails validate()
        let mut bad = SOL_REHEARSAL;
        bad.cluster = SolCluster::Mainnet;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));
    }

    #[test]
    fn broken_profiles_fail_validate() {
        // 1. B_final shortened below chain fact 19
        let mut bad = SOL_DEVNET;
        bad.b_final = 18;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 2. W_A_min > W_A
        let mut bad = SOL_DEVNET;
        bad.w_a_min_s = bad.w_a_s + 1;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 3. M_A <= sol_finality_s
        let mut bad = SOL_MAINNET;
        bad.m_a_s = bad.sol_finality_s;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 4. M_A too small for one reorg (sol_finality + 2*DE + RA)
        let mut bad = SOL_MAINNET;
        bad.m_a_s = bad.sol_finality_s + 2 * bad.de_s + bad.ra_s - 1;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 5. d_offset mismatch
        let mut bad = SOL_REHEARSAL;
        bad.d_offset += 1;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 6. Mainnet without immutability or second node
        let mut bad = SOL_MAINNET;
        bad.requires_immutable_program = false;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        let mut bad = SOL_MAINNET;
        bad.requires_second_node = false;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));

        // 7. Rent floor below 890_880
        let mut bad = SOL_REHEARSAL;
        bad.min_native_sol_lamports = 890_879;
        assert!(matches!(bad.validate(), Err(SolGateError::BadProfile(_))));
    }

    #[test]
    fn asset_allowlist_and_genesis_hashes() {
        assert_eq!(SolCluster::Mainnet.genesis_hash(), Some(MAINNET_GENESIS_HASH));
        assert_eq!(SolCluster::Devnet.genesis_hash(), Some(DEVNET_GENESIS_HASH));
        assert_eq!(SolCluster::Localnet.genesis_hash(), None);

        assert_eq!(SolAsset::Sol.decimals(), 9);
        assert_eq!(SolAsset::Usdt.decimals(), 6);
        assert_eq!(SolAsset::Usdc.decimals(), 6);

        // Mainnet allows SOL, USDT, USDC
        assert_eq!(SolAsset::Sol.mint_for_cluster(SolCluster::Mainnet).unwrap(), NATIVE_SOL_MINT);
        assert_eq!(
            SolAsset::Usdt.mint_for_cluster(SolCluster::Mainnet).unwrap(),
            MAINNET_USDT_MINT
        );
        assert_eq!(
            SolAsset::Usdc.mint_for_cluster(SolCluster::Mainnet).unwrap(),
            MAINNET_USDC_MINT
        );

        // Devnet allows SOL, USDC ONLY; fails closed on USDT
        assert_eq!(SolAsset::Sol.mint_for_cluster(SolCluster::Devnet).unwrap(), NATIVE_SOL_MINT);
        assert_eq!(SolAsset::Usdc.mint_for_cluster(SolCluster::Devnet).unwrap(), DEVNET_USDC_MINT);
        assert!(SolAsset::Usdt.mint_for_cluster(SolCluster::Devnet).is_err());

        // Localnet allows SOL, USDC ONLY; fails closed on USDT
        assert_eq!(SolAsset::Sol.mint_for_cluster(SolCluster::Localnet).unwrap(), NATIVE_SOL_MINT);
        assert_eq!(
            SolAsset::Usdc.mint_for_cluster(SolCluster::Localnet).unwrap(),
            DEVNET_USDC_MINT
        );
        assert!(SolAsset::Usdt.mint_for_cluster(SolCluster::Localnet).is_err());
    }

    #[test]
    fn gates_enforce_i1_i2_refund_caps_and_mainnet_pin() {
        let d = 500_548;
        let lock_by = SOL_MAINNET.lock_by_height(d, SOL_MAINNET.w_a_s);
        assert_eq!(lock_by, d - 442);

        // (I1) passes at lock_by, fails one block later
        assert!(SOL_MAINNET.check_i1(d, lock_by, 1_700_003_600, 1_700_000_000).is_ok());
        assert!(matches!(
            SOL_MAINNET.check_i1(d, lock_by + 1, 1_700_003_600, 1_700_000_000),
            Err(SolGateError::BobUnsafe { .. })
        ));

        // (I2) cutoff boundaries
        let timelock = 1_700_003_600;
        let cutoff = timelock - 300;
        assert!(SOL_MAINNET.check_i2_claim_cutoff(cutoff, timelock).is_ok());
        assert!(matches!(
            SOL_MAINNET.check_i2_claim_cutoff(cutoff + 1, timelock),
            Err(SolGateError::RevealCutoffPassed { .. })
        ));
        assert!(matches!(
            SOL_MAINNET.check_i2_claim_cutoff(timelock, timelock),
            Err(SolGateError::LockExpired { .. })
        ));

        // Refund maturity boundaries (using conservative min_block_time)
        assert!(!SOL_MAINNET.check_refund_ready(timelock - 1, timelock));
        assert!(SOL_MAINNET.check_refund_ready(timelock, timelock));
        assert!(SOL_MAINNET.check_refund_ready(timelock + 1, timelock));

        // Amount caps
        assert!(matches!(SOL_MAINNET.check_amount_cap(SolAsset::Sol, 0), Err(SolGateError::ZeroAmount)));
        assert!(SOL_MAINNET.check_amount_cap(SolAsset::Sol, 25_000_000_000).is_ok());
        assert!(matches!(
            SOL_MAINNET.check_amount_cap(SolAsset::Sol, 25_000_000_001),
            Err(SolGateError::SolAmountAboveCap { .. })
        ));
        assert!(SOL_MAINNET.check_amount_cap(SolAsset::Usdc, 2_500_000_000).is_ok());
        assert!(matches!(
            SOL_MAINNET.check_amount_cap(SolAsset::Usdc, 2_500_000_001),
            Err(SolGateError::SolAmountAboveCap { .. })
        ));

        // Mainnet program ID accepts ONLY the pinned immutable program ID, refusing any other ID
        let pinned = SOL_MAINNET.pinned_program_id.expect("mainnet program ID pinned");
        assert!(SOL_MAINNET.check_program_id(&pinned).is_ok());
        let fake_prog = [0x42u8; 32];
        assert!(matches!(
            SOL_MAINNET.check_program_id(&fake_prog),
            Err(SolGateError::ProgramIdMismatch { .. })
        ));
        // Devnet/Rehearsal allow non-reserved program IDs, reject reserved ones
        assert!(SOL_DEVNET.check_program_id(&fake_prog).is_ok());
        assert!(matches!(
            SOL_DEVNET.check_program_id(&SYSTEM_PROGRAM_ID),
            Err(SolGateError::ReservedProgramId(_))
        ));
        assert!(matches!(
            SOL_DEVNET.check_program_id(&SPL_TOKEN_2022_PROGRAM_ID),
            Err(SolGateError::ReservedProgramId(_))
        ));
    }
}
