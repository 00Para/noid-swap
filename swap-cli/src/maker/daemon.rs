//! Headless `MakerEngine::tick` safety-rail orchestrator.
//!
//! Evaluates every safety invariant fail-closed in deterministic order before planning any
//! quote ladder or authorizing `MakerMode::Live`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::config::{MakerAsset, MakerChain, MakerConfig, MakerMode};
use super::pricing::{
    GasQuote,
    compute_quote_ladder_detailed, validate_price_breakers, LadderContext, QuoteLevel, QuoteSide,
    ReferencePrices,
};
use super::state::{ActiveQuoteRecord, MakerState};
use super::MIN_NOID_DUST_MICRO;

pub use crate::mm_vault_store::{inspect_shard_pool, ShardPoolSummary, ShardStatus};

/// Per-chain health attestation supplied to [`MakerEngine::tick`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainHealth {
    pub chain: MakerChain,
    /// Two independent RPC nodes agreed within chain finality/skew bounds (F5).
    pub dual_rpc_ok: bool,
    /// Mainnet HTLC contract/program verified immutable (no upgrade authority / exact code hash).
    pub program_immutable_ok: bool,
    #[serde(default)]
    pub issues: Vec<String>,
}

/// Explicit runtime acknowledgements required to authorize [`MakerMode::Live`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LiveAuthorization {
    pub live_flag: bool,
    pub understood_live_maker_flag: bool,
}

impl LiveAuthorization {
    pub const fn dry_run() -> Self {
        Self {
            live_flag: false,
            understood_live_maker_flag: false,
        }
    }

    pub const fn full_live() -> Self {
        Self {
            live_flag: true,
            understood_live_maker_flag: true,
        }
    }
}

/// All observations fed into one deterministic tick of [`MakerEngine`].
#[derive(Clone, Debug)]
pub struct MakerTickInputs {
    pub now_unix: u64,
    pub noid_tip: u64,
    pub noid_dual_ok: bool,
    pub noid_dual_issues: Vec<String>,
    pub preflight_ok: bool,
    pub preflight_issues: Vec<String>,
    pub t21_top_producer_share_bps: Option<u32>,
    pub t21_producer_marker_tripped: bool,
    pub chain_health: Vec<ChainHealth>,
    pub price_result: Result<ReferencePrices, String>,
    pub kill_switch_active: bool,
    pub proof_pool_ready_count: Option<usize>,
    /// [v0.8.0 P1-5] The latest Ethereum gas price (both nodes' `eth_gasPrice`, the larger one), when an Ethereum node was asked.
    pub eth_gas: Option<GasQuote>,
}

/// Structured, JSON-serializable decision report emitted by [`MakerEngine::tick`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MakerTickReport {
    pub mode: MakerMode,
    pub live_authorized: bool,
    pub halted: bool,
    pub halt_reasons: Vec<String>,
    pub warnings: Vec<String>,
    pub noid_tip: u64,
    pub vault_remaining_budget_micronoid: u64,
    pub vault_balance_micronoid: u64,
    pub open_swaps_count: usize,
    pub open_noid_micro: u64,
    pub planned_quotes: Vec<QuoteLevel>,
    pub withdraw_quote_ids: Vec<String>,
    pub active_swap_checks: Vec<String>,
    pub simulated: bool,
}

/// Evaluate the `(I5)` owner-authorization creation gate for a new maker quote/offer
/// on `chain` at Parano1d height `h_create` against an explicit boundary list.
pub fn check_maker_chain_i5_with_boundaries(
    chain: MakerChain,
    h_create: u64,
    boundaries: &[u64],
) -> Result<(), String> {
    if let Some(eth_profile) = chain.eth_profile() {
        let gates = eth_profile.gates();
        let deadline = gates
            .alice_deadline_eth(h_create)
            .map_err(|e| e.to_string())?;
        gates
            .check_i5_create_with_boundaries(h_create, deadline, boundaries)
            .map_err(|e| e.to_string())
    } else if let Some(sol_profile) = chain.sol_profile() {
        let gates = sol_profile.gates();
        let deadline = gates.alice_deadline(h_create).map_err(|e| e.to_string())?;
        gates
            .check_i5_create_with_boundaries(h_create, deadline, boundaries)
            .map_err(|e| e.to_string())
    } else if let Some(btc_profile) = chain.btc_profile() {
        let gates = btc_profile.gates();
        let deadline = gates.alice_deadline(h_create).map_err(|e| e.to_string())?;
        gates
            .check_i5_create_with_boundaries(h_create, deadline, boundaries)
            .map_err(|e| e.to_string())
    } else {
        Err(format!("unsupported maker chain {chain} for (I5) gate"))
    }
}

/// Evaluate the `(I5)` owner-authorization creation gate against [`crate::params::AUTH_BOUNDARIES`].
pub fn check_maker_chain_i5(chain: MakerChain, h_create: u64) -> Result<(), String> {
    check_maker_chain_i5_with_boundaries(chain, h_create, crate::params::AUTH_BOUNDARIES)
}

/// Stateless market-making tick evaluator operating on `(MakerConfig, &mut MakerState, MakerTickInputs)`.
pub struct MakerEngine;

impl MakerEngine {
    /// Execute one fail-closed maker tick against [`crate::params::AUTH_BOUNDARIES`].
    ///
    /// Strict Live authorization guard: `report.mode == MakerMode::Live` (and `live_authorized == true`,
    /// `simulated == false`) requires ALL FOUR of:
    /// 1. `auth.live_flag == true` (`--live`)
    /// 2. `auth.understood_live_maker_flag == true` (`--i-understand-live-maker`)
    /// 3. `config.validate().is_ok()`
    /// 4. `halted == false`
    pub fn tick(
        config: &MakerConfig,
        state: &mut MakerState,
        inputs: &MakerTickInputs,
        auth: LiveAuthorization,
    ) -> MakerTickReport {
        Self::tick_with_auth_boundaries(config, state, inputs, auth, crate::params::AUTH_BOUNDARIES)
    }

    /// Testable variant of [`Self::tick`] accepting an explicit owner-authorization boundary list
    /// for `(I5)` creation gating of new maker quotes/offers.
    pub fn tick_with_auth_boundaries(
        config: &MakerConfig,
        state: &mut MakerState,
        inputs: &MakerTickInputs,
        auth: LiveAuthorization,
        auth_boundaries: &[u64],
    ) -> MakerTickReport {
        let mut halt_reasons: Vec<String> = Vec::new();
        let mut warnings: Vec<String> = Vec::new();

        // Always emit active-swap monitoring lines regardless of halt status so in-flight
        // swaps continue to be watched/claimed/refunded.
        let active_swap_checks = format_active_swap_checks(state);
        let open_swaps_count = state.open_swaps.len();
        let open_noid_micro = match state.open_noid_micro() {
            Ok(v) => v,
            Err(e) => {
                halt_reasons.push(format!("corrupt open_swaps accounting: {e}"));
                u64::MAX
            }
        };

        // 0. Fail closed on invalid configuration.
        let mm_vault_params = match config.validate() {
            Ok(p) => p,
            Err(e) => {
                halt_reasons.push(format!("invalid maker config: {e}"));
                let withdraw_quote_ids = collect_all_active_quote_ids(state);
                state.active_quotes.clear();
                state.consecutive_errors = state.consecutive_errors.saturating_add(1);
                state.last_halt_reason = Some(halt_reasons.join("; "));
                return MakerTickReport {
                    mode: MakerMode::DryRun,
                    live_authorized: false,
                    halted: true,
                    halt_reasons,
                    warnings,
                    noid_tip: inputs.noid_tip,
                    vault_remaining_budget_micronoid: 0,
                    vault_balance_micronoid: state.vault_state.vault_balance_micronoid,
                    open_swaps_count,
                    open_noid_micro,
                    planned_quotes: Vec::new(),
                    withdraw_quote_ids,
                    active_swap_checks,
                    simulated: true,
                };
            }
        };

        // 1. Validate state + vault register invariants, then observe tip height monotonically
        //    (without mutating `next_boundary_height`, matching on-chain `period_budget_wallet`).
        if let Err(e) = state.validate() {
            halt_reasons.push(format!("invalid maker state: {e}"));
        }
        if let Err(e) = state.validate_against_vault(&mm_vault_params) {
            halt_reasons.push(format!("invalid mm_vault state counters: {e}"));
        }
        if let Err(e) = state.observe_noid_tip(inputs.noid_tip) {
            halt_reasons.push(e);
        }
        let mut vault_remaining_budget_micronoid =
            state.remaining_vault_budget_at(inputs.noid_tip, &mm_vault_params);
        let mut vault_balance_micronoid = state.vault_state.vault_balance_micronoid;
        let mut inventory_noid_micro = vault_balance_micronoid;
        let mut ladder_vault_remaining_budget = vault_remaining_budget_micronoid;
        let mut ladder_vault_balance = vault_balance_micronoid;

        // 2. Live authorization flag consistency check.
        if auth.live_flag && !auth.understood_live_maker_flag {
            halt_reasons.push(
                "live mode refused: --live requires explicit --i-understand-live-maker acknowledgement"
                    .to_string(),
            );
        } else if !auth.live_flag && auth.understood_live_maker_flag {
            halt_reasons.push(
                "live mode refused: --i-understand-live-maker requires --live".to_string(),
            );
        } else if config.mode == MakerMode::Live && !auth.live_flag {
            warnings.push(
                "config.mode is live, but --live and --i-understand-live-maker were not supplied: executing in dry-run (simulated) mode"
                    .to_string(),
            );
        }

        // 3. Kill switch (explicit input flag OR sentinel file on disk — fails closed on stat error).
        if inputs.kill_switch_active || config.kill_switch_file_present() {
            halt_reasons.push(
                "kill switch active: halting all new quotes and withdrawing active quotes"
                    .to_string(),
            );
        }

        // 4. `mm_vault` active height window (`start_height <= noid_tip < recover_at`)
        //    and optional multi-vault shard pool concurrency/capacity aggregation.
        let mut disable_sell_noid = false;
        if config.mm_vault_shards.is_empty() {
            if inputs.noid_tip >= mm_vault_params.recover_at {
                halt_reasons.push(format!(
                    "mm_vault recovery height reached (noid_tip={} >= recover_at={}): vault is in cold recovery phase",
                    inputs.noid_tip, mm_vault_params.recover_at
                ));
            } else if inputs.noid_tip < mm_vault_params.start_height {
                disable_sell_noid = true;
                warnings.push(format!(
                    "mm_vault not yet active (noid_tip={} < start_height={}): sell-noid quotes halted",
                    inputs.noid_tip, mm_vault_params.start_height
                ));
            }
        } else {
            let pool = inspect_shard_pool(&config.mm_vault_shards, inputs.noid_tip);
            if !pool.is_valid() {
                halt_reasons.extend(pool.errors);
                vault_remaining_budget_micronoid = 0;
                vault_balance_micronoid = 0;
                ladder_vault_remaining_budget = 0;
                ladder_vault_balance = 0;
            } else {
                vault_remaining_budget_micronoid = pool.total_idle_remaining_budget_micronoid;
                vault_balance_micronoid = pool.total_idle_balance_micronoid;
                inventory_noid_micro = pool.total_balance_micronoid;

                let open_sell_swaps = state
                    .open_swaps
                    .iter()
                    .filter(|s| s.side == QuoteSide::SellNoid)
                    .count();
                // Conservative heterogeneous-shard sizing (M2): assume open sell swaps could
                // consume the largest idle shards, so cap the next single sell quote by
                // `idle_shard_sell_capacities[open_sell_swaps]`.
                let conservative_single_cap = pool
                    .idle_shard_sell_capacities
                    .get(open_sell_swaps)
                    .copied()
                    .unwrap_or(0);

                if pool.active_window_shards == 0 {
                    disable_sell_noid = true;
                    warnings.push(format!(
                        "mm_vault shard pool has 0 shards in active height window at tip {} (total={}): sell-noid quotes paused",
                        inputs.noid_tip, pool.total_shards
                    ));
                } else if pool.idle_shards == 0 {
                    disable_sell_noid = true;
                    warnings.push(format!(
                        "mm_vault shard pool has 0 idle sell-capable shards (busy={}, inactive_or_depleted={}, total={}): sell-noid quotes paused",
                        pool.busy_shards, pool.inactive_or_depleted_shards, pool.total_shards
                    ));
                } else if open_sell_swaps >= pool.idle_shards {
                    disable_sell_noid = true;
                    warnings.push(format!(
                        "mm_vault shard pool sell-noid concurrency cap reached (open_sell_swaps={open_sell_swaps} >= idle_shards={}, busy={}): sell-noid quotes paused",
                        pool.idle_shards, pool.busy_shards
                    ));
                }

                if conservative_single_cap == 0 {
                    ladder_vault_remaining_budget = 0;
                    ladder_vault_balance = 0;
                } else {
                    let fee = config.mm_vault.expected_claim_fee_micronoid;
                    ladder_vault_remaining_budget = conservative_single_cap.saturating_add(fee);
                    ladder_vault_balance = conservative_single_cap
                        .saturating_add(config.mm_vault.min_retained_micronoid)
                        .saturating_add(fee);
                }
            }
        }

        // 5. Parano1d preflight gate.
        if !inputs.preflight_ok {
            if inputs.preflight_issues.is_empty() {
                halt_reasons.push("parano1d preflight check failed".to_string());
            } else {
                for issue in &inputs.preflight_issues {
                    halt_reasons.push(format!("parano1d preflight: {issue}"));
                }
            }
        }

        // 6. Dual-RPC F5 consensus on Parano1d.
        if (config.risk.require_dual_rpc || auth.live_flag) && !inputs.noid_dual_ok {
            if inputs.noid_dual_issues.is_empty() {
                halt_reasons.push(
                    "dual-RPC F5 consensus failed on Parano1d (require_dual_rpc=true or --live)"
                        .to_string(),
                );
            } else {
                for issue in &inputs.noid_dual_issues {
                    halt_reasons.push(format!("dual-RPC F5 Parano1d: {issue}"));
                }
            }
        } else if !inputs.noid_dual_ok {
            if inputs.noid_dual_issues.is_empty() {
                warnings.push(
                    "single-node Parano1d observation (require_dual_rpc=false)".to_string(),
                );
            } else {
                for issue in &inputs.noid_dual_issues {
                    warnings.push(format!("Parano1d dual-RPC advisory: {issue}"));
                }
            }
        }

        // 7. Per-chain health: duplicate rejection, missing attestation refusal (on mainnet,
        //    require_dual_rpc=true, or --live), dual-RPC F5, and mainnet program immutability.
        let enabled_chains = config.enabled_chains();
        let mut health_disabled_chains: Vec<MakerChain> = Vec::new();
        let mut health_disable_reasons: Vec<String> = Vec::new();
        let mut i5_disable_reasons: Vec<String> = Vec::new();
        let mut disabled_chains: Vec<MakerChain> = Vec::new();
        for &chain in &enabled_chains {
            let matching: Vec<&ChainHealth> = inputs
                .chain_health
                .iter()
                .filter(|ch| ch.chain == chain)
                .collect();
            match matching.as_slice() {
                [ch] => {
                    let mut chain_bad = false;
                    if (config.risk.require_dual_rpc
                        || chain.is_mainnet()
                        || chain.is_btc()
                        || auth.live_flag)
                        && !ch.dual_rpc_ok
                    {
                        chain_bad = true;
                        let detail = if ch.issues.is_empty() {
                            "second independent RPC missing or disagreed".to_string()
                        } else {
                            ch.issues.join("; ")
                        };
                        health_disable_reasons.push(format!(
                            "dual-RPC F5 consensus failed on {chain}: {detail}"
                        ));
                    }
                    let require_immutable =
                        chain.is_mainnet() || chain.is_btc() || (chain.is_eth() && auth.live_flag);
                    if require_immutable && !ch.program_immutable_ok {
                        chain_bad = true;
                        let detail = if ch.issues.is_empty() {
                            "program/contract immutability not verified".to_string()
                        } else {
                            ch.issues.join("; ")
                        };
                        health_disable_reasons.push(format!(
                            "program immutability check failed on {chain}: {detail}"
                        ));
                    }
                    if chain_bad {
                        health_disabled_chains.push(chain);
                        disabled_chains.push(chain);
                    } else {
                        for issue in &ch.issues {
                            warnings.push(format!("chain {chain} advisory: {issue}"));
                        }
                    }
                }
                [] => {
                    if chain.is_mainnet() || config.risk.require_dual_rpc || auth.live_flag {
                        health_disabled_chains.push(chain);
                        disabled_chains.push(chain);
                        health_disable_reasons.push(format!(
                            "missing required chain health attestation for {chain} (mainnet, require_dual_rpc, and --live require verified counterparty chain health)"
                        ));
                    } else {
                        warnings.push(format!(
                            "no chain health attestation provided for non-mainnet chain {chain}"
                        ));
                    }
                }
                many => {
                    health_disabled_chains.push(chain);
                    disabled_chains.push(chain);
                    health_disable_reasons.push(format!(
                        "duplicate chain_health entries ({}) for {chain}: failing closed",
                        many.len()
                    ));
                }
            }
            // 7b. (I5) owner-authorization version boundary gate for new maker quotes/offers:
            //     refuse publishing new quotes whose swap window [noid_tip, D + B_post] spans
            //     any scheduled boundary in `auth_boundaries` (while keeping open swaps monitored).
            if let Err(err) =
                check_maker_chain_i5_with_boundaries(chain, inputs.noid_tip, auth_boundaries)
            {
                if !disabled_chains.contains(&chain) {
                    disabled_chains.push(chain);
                }
                i5_disable_reasons.push(format!(
                    "(I5) owner-authorization version boundary gate paused new quotes on {chain} at tip {}: {err}",
                    inputs.noid_tip
                ));
            }
        }
        // Distinguish real health failures from a scheduled all-chain (I5) blackout:
        // - If all enabled chains are disabled AND at least one chain failed health, halt (error).
        // - If all enabled chains are healthy and paused SOLELY by (I5), treat as a clean pause
        //   (like step 11's capacity pause) so `maker run` withdraws quotes and keeps monitoring
        //   open swaps without incrementing `consecutive_errors` across the multi-day blackout.
        let all_chains_i5_paused = !enabled_chains.is_empty()
            && disabled_chains.len() == enabled_chains.len()
            && health_disabled_chains.is_empty();
        if !enabled_chains.is_empty()
            && disabled_chains.len() == enabled_chains.len()
            && !health_disabled_chains.is_empty()
        {
            halt_reasons.extend(health_disable_reasons);
            warnings.extend(i5_disable_reasons);
        } else {
            warnings.extend(health_disable_reasons);
            warnings.extend(i5_disable_reasons);
        }

        // 8. T21 producer concentration & lying-node marker halt.
        if inputs.t21_producer_marker_tripped {
            halt_reasons.push(
                "T21 producer disagreement marker tripped: quoting and new locks halted"
                    .to_string(),
            );
        }
        if let Some(share_bps) = inputs.t21_top_producer_share_bps {
            if share_bps > config.risk.t21_halt_share_bps {
                halt_reasons.push(format!(
                    "T21 producer concentration exceeded: top producer share {share_bps} bps > halt threshold {} bps",
                    config.risk.t21_halt_share_bps
                ));
            }
        }

        // 9. Proof-pool advisory (for SHA-256 ETH swaps).
        if inputs.proof_pool_ready_count == Some(0) {
            warnings.push(
                "equivalence proof pool has 0 ready proofs (SHA-256 ETH locks will require on-demand proving)"
                    .to_string(),
            );
        }

        // 10. Reference price feed & circuit breakers (stale, skew, future, spread,
        //     NOID/ETH/SOL flash jumps, stablecoin depeg & peg observability).
        let mut planned_quotes: Vec<QuoteLevel> = Vec::new();
        let mut withdraw_quote_ids: Vec<String> = Vec::new();

        match &inputs.price_result {
            Err(err) => {
                halt_reasons.push(format!("price feed error: {err}"));
            }
            Ok(prices) => {
                // Live mode refuses assumed $1.00 pegs on USDT-quoted tickers or enabled USDT/USDC markets.
                let active_uses = |asset: MakerAsset| {
                    config.markets.iter().any(|m| {
                        m.enabled && !disabled_chains.contains(&m.chain) && m.asset == asset
                    })
                };
                if auth.live_flag {
                    if prices.usdt_quoted_without_usd_peg {
                        halt_reasons.push(
                            "live mode refused: SafeTrade v2 USDT-quoted tickers lack an observed usdtusd USD peg"
                                .to_string(),
                        );
                    }
                    if active_uses(MakerAsset::Usdt) && !prices.usdt_usd_observed {
                        halt_reasons.push(
                            "live mode refused: enabled USDT market requires an explicitly observed usdt_usd price"
                                .to_string(),
                        );
                    }
                    if active_uses(MakerAsset::Usdc) && !prices.usdc_usd_observed {
                        halt_reasons.push(
                            "live mode refused: enabled USDC market requires an explicitly observed usdc_usd price"
                                .to_string(),
                        );
                    }
                }

                let ctx = LadderContext {
                    config,
                    prices,
                    now_unix: inputs.now_unix,
                    last_noid_mid_e8: state.last_noid_mid_e8,
                    last_eth_mid_e8: state.last_eth_mid_e8,
                    last_sol_mid_e8: state.last_sol_mid_e8,
                    last_btc_mid_e8: state.last_btc_mid_e8,
                    current_noid_inventory_micro: inventory_noid_micro,
                    current_open_noid_micro: open_noid_micro,
                    vault_remaining_budget_micronoid: ladder_vault_remaining_budget,
                    vault_balance_micronoid: ladder_vault_balance,
                    disabled_chains: &disabled_chains,
                    disable_sell_noid,
                    eth_gas: inputs.eth_gas,
                    // live quotes carry the option premium and the gas fee floor; a stale gas price then stops quoting
                    cost_terms: auth.live_flag,
                };

                if let Err(breakers) = validate_price_breakers(&ctx) {
                    halt_reasons.extend(breakers);
                } else if halt_reasons.is_empty() {
                    // Valid fresh reference tick with zero global halts: update anchor mids!
                    state.last_noid_mid_e8 = Some(prices.noid_usd.mid_e8());
                    if let Some(eth) = prices.eth_usd {
                        state.last_eth_mid_e8 = Some(eth.mid_e8());
                    }
                    if let Some(sol) = prices.sol_usd {
                        state.last_sol_mid_e8 = Some(sol.mid_e8());
                    }
                    if let Some(btc) = prices.btc_usd {
                        state.last_btc_mid_e8 = Some(btc.mid_e8());
                    }
                    state.last_price_at = Some(prices.observed_at);

                    // 11. Scheduled (I5) blackout pause & capacity gate (clean pause without hard halt
                    //     or consecutive_errors increment so `maker run` stays alive across the window).
                    let remaining_open_noid = config
                        .risk
                        .max_total_open_noid_micro
                        .saturating_sub(open_noid_micro);
                    if all_chains_i5_paused {
                        withdraw_quote_ids = collect_all_active_quote_ids(state);
                    } else if open_swaps_count >= config.risk.max_open_swaps
                        || remaining_open_noid < MIN_NOID_DUST_MICRO
                    {
                        warnings.push(format!(
                            "capacity limit reached (open_swaps={open_swaps_count}/{}, open_noid_micro={open_noid_micro}/{}): pausing new quotes while monitoring open swaps",
                            config.risk.max_open_swaps, config.risk.max_total_open_noid_micro
                        ));
                        withdraw_quote_ids = collect_all_active_quote_ids(state);
                    } else {
                        match compute_quote_ladder_detailed(&ctx) {
                            Ok(ladder) => {
                                planned_quotes = ladder.quotes;
                                warnings.extend(ladder.warnings);

                                let new_ids: HashSet<&str> = planned_quotes
                                    .iter()
                                    .map(|q| q.quote_id.as_str())
                                    .collect();
                                for prev in &state.active_quotes {
                                    let expired = prev.expires_at <= inputs.now_unix;
                                    let chain_disabled = disabled_chains.contains(&prev.chain);
                                    let replaced = !new_ids.contains(prev.quote_id.as_str());
                                    if expired || chain_disabled || replaced {
                                        withdraw_quote_ids.push(prev.quote_id.clone());
                                    }
                                }
                            }
                            Err(breakers) => {
                                halt_reasons.extend(breakers);
                            }
                        }
                    }
                }
            }
        }

        let halted = !halt_reasons.is_empty();
        if halted {
            planned_quotes.clear();
            withdraw_quote_ids = collect_all_active_quote_ids(state);
            state.active_quotes.clear();
            state.consecutive_errors = state.consecutive_errors.saturating_add(1);
            state.last_halt_reason = Some(halt_reasons.join("; "));
        } else {
            state.consecutive_errors = 0;
            state.last_halt_reason = None;
            state.active_quotes = planned_quotes
                .iter()
                .map(|q| ActiveQuoteRecord::from_quote(q, inputs.now_unix))
                .collect();
        }

        // Strict Live authorization guard:
        // Requires --live AND --i-understand-live-maker AND !halted AND config.validate().is_ok().
        let live_authorized = auth.live_flag && auth.understood_live_maker_flag && !halted;
        let mode = if live_authorized {
            MakerMode::Live
        } else {
            MakerMode::DryRun
        };
        let simulated = !live_authorized;

        MakerTickReport {
            mode,
            live_authorized,
            halted,
            halt_reasons,
            warnings,
            noid_tip: inputs.noid_tip,
            vault_remaining_budget_micronoid,
            vault_balance_micronoid,
            open_swaps_count,
            open_noid_micro,
            planned_quotes,
            withdraw_quote_ids,
            active_swap_checks,
            simulated,
        }
    }
}

pub(crate) fn format_active_swap_checks(state: &MakerState) -> Vec<String> {
    state
        .open_swaps
        .iter()
        .map(|s| {
            format!(
                "monitor open swap {} ({} {}/{} noid_micro={} quote_units={} phase={})",
                s.swap_id,
                s.side.as_str(),
                s.chain.as_str(),
                s.asset.as_str(),
                s.noid_micro,
                s.quote_units,
                s.phase
            )
        })
        .collect()
}

fn collect_all_active_quote_ids(state: &MakerState) -> Vec<String> {
    let mut seen = HashSet::with_capacity(state.active_quotes.len());
    let mut out = Vec::with_capacity(state.active_quotes.len());
    for q in &state.active_quotes {
        if seen.insert(q.quote_id.as_str()) {
            out.push(q.quote_id.clone());
        }
    }
    out
}
