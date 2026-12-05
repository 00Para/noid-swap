//! Crash-safe persistent `MakerState`, exact on-chain `period_budget_wallet` (`mm_vault`)
//! accounting, and T9 hashlock non-reuse tracking.
//!
//! State files are validated with `#[serde(deny_unknown_fields)]`, bounded to `2 MiB` on load,
//! refuse symlinks, hardlinks, group/world-writable files, and persist atomically via temp
//! file (`0600`) + `sync_all()` + atomic rename + parent directory fsync.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use htlc_harness::mm_vault::{
    check_mm_vault_params, MmVaultParams, MIN_CONTINUING_PAYMENT_FEE_BASE,
};
use serde::{Deserialize, Serialize};

use crate::parano1d_ext::{
    atomic_write_0600, atomic_write_new_0600, normalize_fixed_hex,
    validate_canonical_lower_fixed_hex,
};

use super::config::{MakerAsset, MakerChain};
use super::pricing::{QuoteLevel, QuoteSide};
use super::read_hardened_maker_file;

/// Current `MakerState` schema version.
pub const MAKER_STATE_VERSION: u32 = 1;

/// Maximum permitted `MakerState` file size on disk (`2 MiB`).
pub const MAX_STATE_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum retained T9 hashlock tombstones in a single state file.
pub const MAX_USED_HASHLOCKS: usize = 10_000;

/// Persistent `period_budget_wallet` (`mm_vault`) spend and boundary tracking.
///
/// Mirrors the exact on-chain `period_budget_wallet` state registers:
/// - `next_boundary_height` (`State1`) initializes to `start_height + period_blocks` and ONLY
///   advances to `call_height + period_blocks` when a continuing spend actually executes at
///   `call_height >= next_boundary_height` — never on idle ticks.
/// - `spent_in_period_micronoid` tracks fee-inclusive debits (`payout + fee`) within the active
///   period (`budget - State0`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultAccountingState {
    pub next_boundary_height: u64,
    pub spent_in_period_micronoid: u64,
    pub vault_balance_micronoid: u64,
    pub last_noid_tip: u64,
}

/// An active in-flight swap managed by the market maker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenMakerSwap {
    pub swap_id: String,
    pub side: QuoteSide,
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub noid_micro: u64,
    pub quote_units: u128,
    pub hashlock_hex: String,
    pub created_at: u64,
    pub phase: String,
    #[serde(default)]
    pub swap_file: Option<PathBuf>,
}

/// Snapshot of a posted quote level currently live (or simulated) by the maker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActiveQuoteRecord {
    pub quote_id: String,
    pub tier_index: usize,
    pub side: QuoteSide,
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub noid_micro: u64,
    pub quote_units: u128,
    pub posted_at: u64,
    pub expires_at: u64,
}

impl ActiveQuoteRecord {
    pub fn from_quote(q: &QuoteLevel, posted_at: u64) -> Self {
        Self {
            quote_id: q.quote_id.clone(),
            tier_index: q.tier_index,
            side: q.side,
            chain: q.chain,
            asset: q.asset,
            noid_micro: q.noid_micro,
            quote_units: q.quote_units,
            posted_at,
            expires_at: q.expires_at,
        }
    }
}

/// Persistent maker daemon state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MakerState {
    pub version: u32,
    pub vault_state: VaultAccountingState,
    #[serde(default)]
    pub open_swaps: Vec<OpenMakerSwap>,
    #[serde(default)]
    pub used_hashlocks: Vec<String>,
    #[serde(default)]
    pub active_quotes: Vec<ActiveQuoteRecord>,
    #[serde(default)]
    pub last_noid_mid_e8: Option<u128>,
    #[serde(default)]
    pub last_eth_mid_e8: Option<u128>,
    #[serde(default)]
    pub last_sol_mid_e8: Option<u128>,
    #[serde(default)]
    pub last_btc_mid_e8: Option<u128>,
    #[serde(default)]
    pub last_price_at: Option<u64>,
    #[serde(default)]
    pub consecutive_errors: u32,
    #[serde(default)]
    pub last_halt_reason: Option<String>,
}

impl MakerState {
    /// Initialize fresh maker state aligned to validated [`MmVaultParams`].
    pub fn new(mm_vault: &MmVaultParams, initial_balance_micronoid: u64) -> Result<Self, String> {
        check_mm_vault_params(mm_vault)
            .map_err(|e| format!("mm_vault guard refused params: {e}"))?;
        let next_boundary_height = mm_vault
            .start_height
            .checked_add(mm_vault.period_blocks)
            .ok_or_else(|| "mm_vault initial boundary height overflow".to_string())?;
        Ok(Self {
            version: MAKER_STATE_VERSION,
            vault_state: VaultAccountingState {
                next_boundary_height,
                spent_in_period_micronoid: 0,
                vault_balance_micronoid: initial_balance_micronoid,
                last_noid_tip: 0,
            },
            open_swaps: Vec::new(),
            used_hashlocks: Vec::new(),
            active_quotes: Vec::new(),
            last_noid_mid_e8: None,
            last_eth_mid_e8: None,
            last_sol_mid_e8: None,
            last_btc_mid_e8: None,
            last_price_at: None,
            consecutive_errors: 0,
            last_halt_reason: None,
        })
    }

    /// Validate structural, T9 hashlock, positive anchor price, and overflow invariants.
    pub fn validate(&self) -> Result<(), String> {
        if self.version != MAKER_STATE_VERSION {
            return Err(format!(
                "unsupported maker state version {} (expected {MAKER_STATE_VERSION})",
                self.version
            ));
        }
        if self.last_noid_mid_e8 == Some(0) {
            return Err("last_noid_mid_e8 must not be 0 (use null when unset)".to_string());
        }
        if self.last_eth_mid_e8 == Some(0) {
            return Err("last_eth_mid_e8 must not be 0 (use null when unset)".to_string());
        }
        if self.last_sol_mid_e8 == Some(0) {
            return Err("last_sol_mid_e8 must not be 0 (use null when unset)".to_string());
        }
        if self.last_btc_mid_e8 == Some(0) {
            return Err("last_btc_mid_e8 must not be 0 (use null when unset)".to_string());
        }
        if self.used_hashlocks.len() > MAX_USED_HASHLOCKS {
            return Err(format!(
                "used_hashlocks length {} exceeds maximum {MAX_USED_HASHLOCKS}",
                self.used_hashlocks.len()
            ));
        }
        let mut seen_used = HashSet::with_capacity(self.used_hashlocks.len());
        for h in &self.used_hashlocks {
            validate_canonical_lower_fixed_hex("used_hashlocks", h, 32)?;
            if !seen_used.insert(h.as_str()) {
                return Err(format!("duplicate hashlock in used_hashlocks: {h}"));
            }
        }
        let mut seen_swap_ids = HashSet::with_capacity(self.open_swaps.len());
        let mut seen_open_locks = HashSet::with_capacity(self.open_swaps.len());
        let mut open_total: u64 = 0;
        for swap in &self.open_swaps {
            if swap.swap_id.trim().is_empty() {
                return Err("open_swaps entry has empty swap_id".to_string());
            }
            if !seen_swap_ids.insert(swap.swap_id.as_str()) {
                return Err(format!("duplicate open swap_id: {}", swap.swap_id));
            }
            if swap.noid_micro == 0 || swap.quote_units == 0 {
                return Err(format!(
                    "open swap {} has zero noid_micro or quote_units",
                    swap.swap_id
                ));
            }
            validate_canonical_lower_fixed_hex("open_swaps.hashlock_hex", &swap.hashlock_hex, 32)?;
            if !seen_open_locks.insert(swap.hashlock_hex.as_str()) {
                return Err(format!(
                    "T9 violation: duplicate hashlock {} in open_swaps",
                    swap.hashlock_hex
                ));
            }
            open_total = open_total
                .checked_add(swap.noid_micro)
                .ok_or_else(|| "open_swaps total noid_micro overflows u64".to_string())?;
        }
        Ok(())
    }

    /// Validate persisted `vault_state` bounds against [`MmVaultParams`] (matching
    /// `htlc_harness::mm_vault::check_mm_vault_opening`'s reachable counter bounds).
    pub fn validate_against_vault(&self, params: &MmVaultParams) -> Result<(), String> {
        check_mm_vault_params(params)
            .map_err(|e| format!("mm_vault guard refused params: {e}"))?;
        let initial_boundary = params
            .start_height
            .checked_add(params.period_blocks)
            .ok_or_else(|| "mm_vault initial boundary overflow".to_string())?;
        let max_reachable_boundary = params
            .recover_at
            .checked_sub(1)
            .and_then(|last_claim| last_claim.checked_add(params.period_blocks))
            .ok_or_else(|| "mm_vault max reachable boundary overflow".to_string())?;
        if self.vault_state.next_boundary_height < initial_boundary {
            return Err(format!(
                "vault_state.next_boundary_height {} precedes initial boundary {initial_boundary}",
                self.vault_state.next_boundary_height
            ));
        }
        if self.vault_state.next_boundary_height > max_reachable_boundary {
            return Err(format!(
                "vault_state.next_boundary_height {} exceeds max reachable boundary {max_reachable_boundary}",
                self.vault_state.next_boundary_height
            ));
        }
        if self.vault_state.spent_in_period_micronoid > params.budget_micronoid {
            return Err(format!(
                "vault_state.spent_in_period_micronoid {} exceeds budget_micronoid {}",
                self.vault_state.spent_in_period_micronoid, params.budget_micronoid
            ));
        }
        Ok(())
    }

    /// Load and validate `MakerState` from disk (refuses symlinks, hardlinks,
    /// group/world-writable files, and files > `2 MiB`).
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = read_hardened_maker_file(path, MAX_STATE_FILE_BYTES)?;
        let st: Self = serde_json::from_slice(&raw)
            .map_err(|e| format!("{}: invalid maker state JSON: {e}", path.display()))?;
        st.validate()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(st)
    }

    /// Validate and atomically save `MakerState` (`0600` temp file + `sync_all` + rename).
    pub fn save(&self, path: &Path) -> Result<(), String> {
        self.validate()?;
        let mut bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("serialize maker state: {e}"))?;
        bytes.push(b'\n');
        atomic_write_0600(path, &bytes)
    }

    /// Validate and atomically create a NEW `MakerState` file without overwriting an existing file.
    pub fn save_new(&self, path: &Path) -> Result<(), String> {
        self.validate()?;
        let mut bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("serialize maker state: {e}"))?;
        bytes.push(b'\n');
        atomic_write_new_0600(path, &bytes)
    }

    /// Aggregate micro-NOID committed across all currently open swaps.
    pub fn open_noid_micro(&self) -> Result<u64, String> {
        let mut sum: u64 = 0;
        for swap in &self.open_swaps {
            sum = sum
                .checked_add(swap.noid_micro)
                .ok_or_else(|| "open_swaps noid_micro sum overflows u64".to_string())?;
        }
        Ok(sum)
    }

    /// Observe a Parano1d tip height without mutating `next_boundary_height` or
    /// `spent_in_period_micronoid` (on-chain `period_budget_wallet` only advances `State1`
    /// when a spend executes at `call_height >= State1`).
    ///
    /// Fails closed if `tip_height` regresses below `vault_state.last_noid_tip`.
    pub fn observe_noid_tip(&mut self, tip_height: u64) -> Result<(), String> {
        if tip_height < self.vault_state.last_noid_tip {
            return Err(format!(
                "Parano1d tip regressed from {} to {tip_height} (refusing height rollback)",
                self.vault_state.last_noid_tip
            ));
        }
        self.vault_state.last_noid_tip = tip_height;
        Ok(())
    }

    /// Compute exact remaining fee-inclusive period budget available for a continuing spend at
    /// `tip_height`, matching on-chain `period_budget_wallet`:
    /// - Before `start_height` or at/after `recover_at`: `0` (hot key cannot spend).
    /// - At/after `next_boundary_height`: full `params.budget_micronoid` (the spend itself will
    ///   reset `State0 = budget` and set `State1 = call_height + period_blocks`).
    /// - Inside the current period (`tip_height < next_boundary_height`):
    ///   `params.budget_micronoid.saturating_sub(spent_in_period_micronoid)`.
    pub fn remaining_vault_budget_at(&self, tip_height: u64, params: &MmVaultParams) -> u64 {
        if tip_height < params.start_height || tip_height >= params.recover_at {
            return 0;
        }
        if tip_height >= self.vault_state.next_boundary_height {
            params.budget_micronoid
        } else {
            params
                .budget_micronoid
                .saturating_sub(self.vault_state.spent_in_period_micronoid)
        }
    }

    /// Strictly record a `sell-noid` continuing spend executed at `call_height` against
    /// `mm_vault` accounting, matching on-chain `period_budget_wallet` register transitions:
    ///
    /// - Enforces `check_mm_vault_params(params)` and `validate_against_vault(params)`
    /// - Enforces `params.start_height <= call_height < params.recover_at`
    /// - Enforces `call_height >= self.vault_state.last_noid_tip`
    /// - If `call_height >= next_boundary_height`: resets `spent = 0` and advances
    ///   `next_boundary_height = call_height + period_blocks` (exact on-chain `State1` rule!)
    /// - Enforces `0 < payout_micro <= params.max_payout_micronoid`
    /// - Enforces `MIN_CONTINUING_PAYMENT_FEE_BASE <= fee_micro <= params.max_fee_micronoid`
    /// - Enforces fee-inclusive period budget: `spent + payout + fee <= params.budget_micronoid`
    /// - Enforces reserve floor: `vault_balance - (payout + fee) >= params.min_retained_micronoid`
    pub fn record_vault_spend(
        &mut self,
        call_height: u64,
        payout_micro: u64,
        fee_micro: u64,
        params: &MmVaultParams,
    ) -> Result<(), String> {
        self.validate_against_vault(params)?;
        if call_height < params.start_height {
            return Err(format!(
                "vault spend call_height {call_height} is before start_height {}",
                params.start_height
            ));
        }
        if call_height >= params.recover_at {
            return Err(format!(
                "vault spend call_height {call_height} is at/after recover_at {}",
                params.recover_at
            ));
        }
        if call_height < self.vault_state.last_noid_tip {
            return Err(format!(
                "vault spend call_height {call_height} regressed below last_noid_tip {}",
                self.vault_state.last_noid_tip
            ));
        }
        if payout_micro == 0 {
            return Err("vault spend payout_micro must be > 0".to_string());
        }
        if payout_micro > params.max_payout_micronoid {
            return Err(format!(
                "vault spend payout {payout_micro} exceeds max_payout_micronoid {}",
                params.max_payout_micronoid
            ));
        }
        if fee_micro < MIN_CONTINUING_PAYMENT_FEE_BASE {
            return Err(format!(
                "vault spend fee {fee_micro} is below MIN_CONTINUING_PAYMENT_FEE_BASE {MIN_CONTINUING_PAYMENT_FEE_BASE}"
            ));
        }
        if fee_micro > params.max_fee_micronoid {
            return Err(format!(
                "vault spend fee {fee_micro} exceeds max_fee_micronoid {}",
                params.max_fee_micronoid
            ));
        }

        let (base_spent, new_boundary) = if call_height >= self.vault_state.next_boundary_height {
            let nb = call_height
                .checked_add(params.period_blocks)
                .ok_or_else(|| "vault spend next_boundary_height overflow".to_string())?;
            (0u64, nb)
        } else {
            (
                self.vault_state.spent_in_period_micronoid,
                self.vault_state.next_boundary_height,
            )
        };

        let total_debit = payout_micro
            .checked_add(fee_micro)
            .ok_or_else(|| "vault spend payout + fee overflow".to_string())?;
        let new_spent = base_spent
            .checked_add(total_debit)
            .ok_or_else(|| "vault spent_in_period overflow".to_string())?;
        if new_spent > params.budget_micronoid {
            return Err(format!(
                "vault period budget exceeded: spent {base_spent} + payout {payout_micro} + fee {fee_micro} = {new_spent} > budget {}",
                params.budget_micronoid
            ));
        }
        let new_balance = self
            .vault_state
            .vault_balance_micronoid
            .checked_sub(total_debit)
            .ok_or_else(|| {
                format!(
                    "insufficient vault balance {} for payout {payout_micro} + fee {fee_micro} ({total_debit})",
                    self.vault_state.vault_balance_micronoid
                )
            })?;
        if new_balance < params.min_retained_micronoid {
            return Err(format!(
                "vault reserve floor breached: balance {} - ({payout_micro} + {fee_micro}) = {new_balance} < min_retained {}",
                self.vault_state.vault_balance_micronoid, params.min_retained_micronoid
            ));
        }

        self.vault_state.spent_in_period_micronoid = new_spent;
        self.vault_state.next_boundary_height = new_boundary;
        self.vault_state.vault_balance_micronoid = new_balance;
        self.vault_state.last_noid_tip = call_height;
        Ok(())
    }

    /// Returns `Ok(true)` if `hashlock_hex` (normalized lowercase 64-hex) was ever seen before (T9).
    /// Returns `Err` on malformed hex (fail-closed — never silently returns `false`).
    pub fn is_hashlock_used(&self, hashlock_hex: &str) -> Result<bool, String> {
        let norm = normalize_fixed_hex("hashlock_hex", hashlock_hex, 32)?;
        Ok(self.used_hashlocks.iter().any(|h| h == &norm)
            || self.open_swaps.iter().any(|s| s.hashlock_hex == norm))
    }

    /// Record a T9 hashlock tombstone; fails closed if the hashlock was already used.
    pub fn record_hashlock(&mut self, hashlock_hex: &str) -> Result<String, String> {
        let norm = normalize_fixed_hex("hashlock_hex", hashlock_hex, 32)?;
        if self.used_hashlocks.iter().any(|h| h == &norm)
            || self.open_swaps.iter().any(|s| s.hashlock_hex == norm)
        {
            return Err(format!(
                "T9 anti-reuse violation: hashlock {norm} was already used"
            ));
        }
        if self.used_hashlocks.len() >= MAX_USED_HASHLOCKS {
            return Err(format!(
                "used_hashlocks reached capacity ({MAX_USED_HASHLOCKS})"
            ));
        }
        self.used_hashlocks.push(norm.clone());
        Ok(norm)
    }

    /// Register a new open swap, enforcing unique `swap_id` and T9 hashlock anti-reuse.
    pub fn register_open_swap(&mut self, mut swap: OpenMakerSwap) -> Result<(), String> {
        if swap.swap_id.trim().is_empty() {
            return Err("swap_id must not be empty".to_string());
        }
        if swap.noid_micro == 0 || swap.quote_units == 0 {
            return Err("open swap must have non-zero noid_micro and quote_units".to_string());
        }
        if self.open_swaps.iter().any(|s| s.swap_id == swap.swap_id) {
            return Err(format!("duplicate open swap_id {}", swap.swap_id));
        }
        let norm_hash = self.record_hashlock(&swap.hashlock_hex)?;
        swap.hashlock_hex = norm_hash;
        self.open_swaps.push(swap);
        Ok(())
    }
}
