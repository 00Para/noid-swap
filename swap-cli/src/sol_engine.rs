//! Automatic decision engine for Parano1d (`NOID`) <-> Solana (`SOL`, SPL `USDT`, SPL `USDC`)
//! atomic swaps.
//!
//! Pure function [`decide`] taking `(SolSwapFile, NoidObservation, SolObservation)` and enforcing
//! every cross-chain safety invariant fail-closed:
//! - Dual-RPC F5 consensus (required second RPC, genesis hash, slot/time skew, account agreement)
//! - Program immutability gate on Mainnet (and fail-closed unpinned Mainnet program ID)
//! - Conservative consensus clocks (`max_block_time` for claim expiry/cutoff & lock window;
//!   `min_block_time` for refund maturity — audit CRITICAL-3)
//! - SPL pre-reveal freeze guard (`vault_pda`, `receiver_ta`, `sender_ta`) + issuer freeze warning
//! - Live cluster rent-exemption floors (queried dynamically via dual-RPC
//!   `getMinimumBalanceForRentExemption` for `0`/`165`/`228` bytes, conservative `max` across RPCs)
//!   & `escrow_pda` solvency check (`amount + max(lock.rent_lamports, live_escrow_rent)`)
//! - O(1) `revealed_secret` extraction from `LockAccount` verified via `sol_poseidon2b::addr_raw`
//! - Bob `CloseSol` rent reclaim (100% of remaining `escrow_pda` + closed `vault_pda` lamports) after `Settled` or `Refunded`
//! - `Lost` detection when Alice revealed, Bob refunded Solana, and NOID closed.

use serde::{Deserialize, Serialize};
use sol_htlc::constants::{
    decode_base58_32, is_public_test_vector_lock_addr, NATIVE_SOL_MINT,
};
use sol_htlc::crypto::{compute_lock_id, ct_eq32};
use sol_htlc::spl::SplAccountState;
use sol_htlc::state::LockStatus;

use crate::params::{self, ClaimHeight, RotationGuard};
use crate::sol_params::{SolGates, SolProfileName};
use crate::sol_swapfile::{SolLastVerdict, SolPhase, SolSwapFile};
use crate::state::Role;
use crate::watch::sol::{ObservedSolLock, QueriedAccount, SolObservation};
use crate::watch::NoidObservation;

/// Maximum wall-clock age of a Solana RPC observation before active spends fail closed (`HIGH-2`).
pub const MAX_OBSERVATION_AGE_S: u64 = 120;

/// Maximum wall-clock skew between primary and second Solana RPC observations (`HIGH-2`).
pub const MAX_DUAL_OBSERVATION_SKEW_S: u64 = 60;

/// Maximum lag of Solana cluster `block_time` behind local wall clock on active spends (`HIGH-2`).
pub const MAX_CHAIN_LAG_S: i64 = 180;

/// Maximum lag of Parano1d tip header timestamp behind local wall clock (`HIGH-2`).
pub const MAX_NOID_TIP_LAG_S: u64 = crate::engine::MAX_NOID_TIP_LAG_S;

/// The single next action recommended by the Solana swap engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SolAction {
    Wait { reason: String },
    FundNoid { contract_root: String, amount_micronoid: u64 },
    LockSol { lock_id_hex: String, timelock: i64 },
    RevealSol { lock_id_hex: String, timelock: i64, compute_units: u32 },
    ClaimNoid { secret_hex_redacted: bool },
    RefundSol { lock_id_hex: String },
    RefundNoid,
    CloseSol { lock_id_hex: String },
    Done { reason: String },
    Abort { reason: String },
    Lost { reason: String },
}

impl SolAction {
    /// Canonical lowercase snake_case action kind (shared with persisted `last_verdict`).
    pub const fn kind(&self) -> &'static str {
        match self {
            SolAction::Wait { .. } => "wait",
            SolAction::FundNoid { .. } => "fund_noid",
            SolAction::LockSol { .. } => "lock_sol",
            SolAction::RevealSol { .. } => "reveal_sol",
            SolAction::ClaimNoid { .. } => "claim_noid",
            SolAction::RefundSol { .. } => "refund_sol",
            SolAction::RefundNoid => "refund_noid",
            SolAction::CloseSol { .. } => "close_sol",
            SolAction::Done { .. } => "done",
            SolAction::Abort { .. } => "abort",
            SolAction::Lost { .. } => "lost",
        }
    }

    /// Human-readable reason for terminal or wait actions.
    pub fn reason(&self) -> Option<&str> {
        match self {
            SolAction::Wait { reason }
            | SolAction::Done { reason }
            | SolAction::Abort { reason }
            | SolAction::Lost { reason } => Some(reason.as_str()),
            _ => None,
        }
    }
}

/// Output of one [`decide`] evaluation.
///
/// `learned_secret` is skipped during JSON serialization so printing a decision can NEVER
/// leak Bob's extracted claim preimage to stdout or logs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SolDecision {
    pub action: SolAction,
    pub next_phase: SolPhase,
    pub blockers: Vec<String>,
    pub warnings: Vec<String>,
    /// First Parano1d height at which the funded NOID instance was observed closed (18-block finality gate).
    /// `None` whenever the instance is open (clears stale close height after a reorg).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_noid_closed_height: Option<u64>,
    #[serde(skip_serializing)]
    pub learned_secret: Option<[u8; 32]>,
}

/// Conservative minimum Parano1d tip across configured nodes.
pub fn min_noid_tip(noid: &NoidObservation) -> u64 {
    match noid.second.as_deref() {
        Some(s2) => noid.tip.min(s2.tip),
        None => noid.tip,
    }
}

/// Conservative maximum Parano1d tip across configured nodes.
pub fn max_noid_tip(noid: &NoidObservation) -> u64 {
    match noid.second.as_deref() {
        Some(s2) => noid.tip.max(s2.tip),
        None => noid.tip,
    }
}

/// Build the persisted [`SolLastVerdict`] for `sol tick --write`.
pub fn build_last_verdict(
    decision: &SolDecision,
    noid: &NoidObservation,
    sol: &SolObservation,
    now_unix: u64,
) -> SolLastVerdict {
    let sol_max_bt = sol.consensus_max_block_time();
    let sol_time = if sol_max_bt > 0 { Some(sol_max_bt) } else { None };
    let recommended_timelock = match &decision.action {
        SolAction::LockSol { timelock, .. } => Some(*timelock),
        _ => None,
    };
    SolLastVerdict {
        action: decision.action.kind().to_string(),
        reason: decision.action.reason().map(str::to_string),
        blockers: decision.blockers.clone(),
        noid_tip: min_noid_tip(noid),
        checked_at: now_unix,
        sol_time,
        recommended_timelock,
    }
}

struct NoidView {
    open: bool,
    /// P1-9: True if the second Parano1d node reports a unique matching open instance.
    second_open: bool,
    ambiguous: bool,
    /// `(slot_index, creation_id)` of the unique matching open instance, if any (`CRITICAL-3`).
    instance_id: Option<(u32, u64)>,
    closed_definitely: bool,
    closed_by_bob: bool,
    closed_by_alice: bool,
    /// First Parano1d height at which closure was observed (`None` when instance is open / reorged back).
    observed_closed_height: Option<u64>,
    /// True only when closure is 18 full Parano1d blocks deep on BOTH nodes with zero dual-node issues.
    close_final: bool,
    dual_issue: Option<String>,
    tip_time_issue: Option<String>,
    truncated: bool,
}

fn inspect_noid(
    file: &SolSwapFile,
    gates: &SolGates,
    noid: &NoidObservation,
    now_unix: u64,
) -> NoidView {
    let matches: Vec<_> = noid
        .all_instances()
        .into_iter()
        .filter(|inst| {
            inst.instance.amount_micronoid == file.public.amount_micronoid
                && inst.matches_opening == Some(true)
        })
        .collect();

    let open = matches.len() == 1;
    let second_open = noid.second.as_deref().is_some_and(|s2| {
        s2.all_instances()
            .into_iter()
            .filter(|inst| {
                inst.instance.amount_micronoid == file.public.amount_micronoid
                    && inst.matches_opening == Some(true)
            })
            .count()
            == 1
    });
    let ambiguous = matches.len() > 1;
    let instance_id = if matches.len() == 1 {
        Some((
            matches[0].instance.slot_index,
            matches[0].instance.creation_id,
        ))
    } else {
        None
    };

    // CRITICAL-4: NEVER treat `matches.is_empty()` as `closed_definitely` unless funding was finalized
    // (or the swap has already progressed past funding finality into SolLocked / SolClaimed / Settled / Refunded).
    let funding_finalized = file.noid_funded_final
        || matches!(
            file.phase,
            SolPhase::SolLocked | SolPhase::SolClaimed | SolPhase::Settled | SolPhase::Refunded
        );

    let closed_definitely = funding_finalized && matches.is_empty() && !noid.instances_truncated;
    let cons_tip = min_noid_tip(noid);

    // P1-4 (`02:M3`) & P1-9: Track first observed close height only when neither node sees the instance open;
    // clear to None if the instance reappears on a reorg or is still visible on the second node!
    let observed_closed_height = if open || second_open {
        None
    } else if closed_definitely {
        let close_h = noid
            .confirmed_tx
            .as_ref()
            .map(|tx| tx.height)
            .or(file.noid_closed_at_height)
            .unwrap_or(cons_tip);
        Some(close_h)
    } else if funding_finalized {
        file.noid_closed_at_height
    } else {
        None
    };

    let (closed_by_bob, closed_by_alice) = if closed_definitely {
        match &noid.confirmed_tx {
            Some(tx) if tx.height < file.public.deadline_height => (true, false),
            Some(_) => (false, true),
            None => {
                let close_h = observed_closed_height.unwrap_or(cons_tip);
                if close_h < file.public.deadline_height {
                    (true, false)
                } else {
                    (false, false)
                }
            }
        }
    } else {
        (false, false)
    };

    // HIGH-2 & S14 (`02:L4`): Fail closed on missing, zero, or stale Parano1d tip header time!
    let tip_time_issue = match noid.tip_time {
        Some(t) if t > 0 => {
            let lag = now_unix.saturating_sub(t);
            if lag > MAX_NOID_TIP_LAG_S {
                Some(format!(
                    "Parano1d tip header time trails wall clock by {lag}s (limit {MAX_NOID_TIP_LAG_S}s)"
                ))
            } else {
                None
            }
        }
        _ => Some(
            "Parano1d tip header time unknown (missing or zero); refusing spend without fresh tip_time"
                .into(),
        ),
    };

    // HIGH-2: Surface `noid.second_error`, enforce dual-NOID requirement when required,
    // and cross-check second node tip, instance identity, truncation, and tip_time (fail closed on missing/zero).
    let dual_issue = if let Some(err) = &noid.second_error {
        Some(format!("second Parano1d RPC failed: {err}"))
    } else if let Some(s2) = noid.second.as_deref() {
        let m2: Vec<_> = s2
            .all_instances()
            .into_iter()
            .filter(|inst| {
                inst.instance.amount_micronoid == file.public.amount_micronoid
                    && inst.matches_opening == Some(true)
            })
            .collect();
        let id2 = if m2.len() == 1 {
            Some((m2[0].instance.slot_index, m2[0].instance.creation_id))
        } else {
            None
        };
        if noid.tip.abs_diff(s2.tip) > 2 {
            Some(format!(
                "dual-RPC Parano1d tip disagreement: primary={} vs second={}",
                noid.tip, s2.tip
            ))
        } else if matches.len() != m2.len() {
            Some(format!(
                "dual-RPC Parano1d instance count disagreement: primary={} vs second={}",
                matches.len(),
                m2.len()
            ))
        } else if instance_id != id2 {
            Some(format!(
                "dual-RPC Parano1d instance identity disagreement: primary={instance_id:?} vs second={id2:?}"
            ))
        } else if s2.instances_truncated {
            Some("second Parano1d RPC instance list is truncated".into())
        } else {
            match s2.tip_time {
                Some(t2) if t2 > 0 => {
                    let lag2 = now_unix.saturating_sub(t2);
                    if lag2 > MAX_NOID_TIP_LAG_S {
                        Some(format!(
                            "second Parano1d RPC tip header time trails wall clock by {lag2}s (limit {MAX_NOID_TIP_LAG_S}s)"
                        ))
                    } else {
                        None
                    }
                }
                _ => Some(
                    "second Parano1d RPC tip header time unknown (missing or zero)".into(),
                ),
            }
        }
    } else if gates.requires_second_node
        && (!noid.single_node_ok || gates.name == SolProfileName::SolMainnet)
    {
        if gates.name == SolProfileName::SolMainnet {
            Some(
                "sol-mainnet requires a second independent Parano1d RPC (--single-node-ok is forbidden on mainnet)"
                    .into(),
            )
        } else {
            Some(format!(
                "{} requires a second independent Parano1d RPC (or pass --single-node-ok on devnet)",
                gates.name
            ))
        }
    } else {
        None
    };

    let close_final = closed_definitely
        && dual_issue.is_none()
        && observed_closed_height.is_some_and(|ch| params::noid_final(cons_tip, ch));

    NoidView {
        open,
        second_open,
        ambiguous,
        instance_id,
        closed_definitely,
        closed_by_bob,
        closed_by_alice,
        observed_closed_height,
        close_final,
        dual_issue,
        tip_time_issue,
        truncated: noid.instances_truncated,
    }
}

fn noid_close_unfinal_reason(noid: &NoidObservation, noid_view: &NoidView) -> String {
    let cons_tip = min_noid_tip(noid);
    let close_h = noid_view.observed_closed_height.unwrap_or(cons_tip);
    if let Some(d) = &noid_view.dual_issue {
        return format!(
            "Parano1d NOID close at height {close_h} waiting for dual-node agreement: {d}"
        );
    }
    let need = close_h.saturating_add(params::NOID_FINALITY_DEPTH);
    format!(
        "Parano1d NOID close at height {close_h} is not yet final (tip {cons_tip}, need >= {need} for {}-block finality)",
        params::NOID_FINALITY_DEPTH
    )
}

/// Public wrapper verifying an [`ObservedSolLock`] against a [`SolSwapFile`]'s committed terms (`HIGH-8`).
pub fn lock_matches_swap_for_file(
    file: &SolSwapFile,
    obs: &ObservedSolLock,
) -> Result<(), String> {
    let mint = decode_base58_32(&file.public.sol.mint)
        .map_err(|_| "malformed sol.mint in swap file".to_string())?;
    let alice_receiver = decode_base58_32(&file.public.sol.alice_receiver)
        .map_err(|_| "malformed sol.alice_receiver in swap file".to_string())?;
    let bob_sender = decode_base58_32(&file.public.sol.bob_sender)
        .map_err(|_| "malformed sol.bob_sender in swap file".to_string())?;
    lock_matches_swap(
        obs,
        &bob_sender,
        &alice_receiver,
        &mint,
        file.public.sol.amount_units,
        &file.public.hashlock,
        file.public.sol.timelock,
    )
}

fn lock_matches_swap(
    obs: &ObservedSolLock,
    bob_sender: &[u8; 32],
    alice_receiver: &[u8; 32],
    mint: &[u8; 32],
    amount: u64,
    hashlock: &[u8; 32],
    agreed_timelock: Option<i64>,
) -> Result<(), String> {
    let acc = &obs.account;
    if !ct_eq32(&acc.sender, bob_sender) {
        return Err("Solana lock sender does not match bob_sender".into());
    }
    if !ct_eq32(&acc.receiver, alice_receiver) {
        return Err("Solana lock receiver does not match alice_receiver".into());
    }
    if !ct_eq32(&acc.mint, mint) {
        return Err("Solana lock mint does not match agreed asset mint".into());
    }
    if acc.amount != amount {
        return Err(format!(
            "Solana lock amount {} != agreed amount {amount}",
            acc.amount
        ));
    }
    if !ct_eq32(&acc.lock_addr, hashlock) {
        return Err("Solana lock_addr does not match swap hashlock (Addr(secret))".into());
    }
    if let Some(tl) = agreed_timelock {
        if acc.timelock != tl {
            return Err(format!(
                "Solana lock timelock {} != agreed timelock {tl}",
                acc.timelock
            ));
        }
    }
    let recomputed = compute_lock_id(
        &acc.sender,
        &acc.receiver,
        &acc.mint,
        acc.amount,
        &acc.lock_addr,
        acc.timelock,
    );
    if !ct_eq32(&recomputed, &acc.lock_id) {
        return Err("Solana lock_id failed SHA-256 recomputation".into());
    }
    Ok(())
}

/// Extract a cryptographically verified revealed secret from either Solana RPC snapshot (or the
/// swap file's previously verified `revealed_secret_hex`). Because `addr_raw(secret) == hashlock`
/// is self-authenticating, Bob never lets one lagging RPC blind him to Alice's reveal.
fn extract_verified_secret(file: &SolSwapFile, sol: &SolObservation) -> Option<[u8; 32]> {
    let check_lock = |opt: Option<&ObservedSolLock>| -> Option<[u8; 32]> {
        let obs = opt?;
        if obs.account.status != LockStatus::Claimed || !obs.revealed_secret_valid {
            return None;
        }
        let s = obs.account.revealed_secret;
        if ct_eq32(&sol_poseidon2b::addr_raw(&s), &file.public.hashlock) {
            Some(s)
        } else {
            None
        }
    };

    check_lock(sol.primary.lock.as_ref())
        .or_else(|| check_lock(sol.second.as_ref().and_then(|s| s.lock.as_ref())))
        .or_else(|| file.verified_revealed_secret().ok().flatten())
}

fn sol_dual_issues(
    sol: &SolObservation,
    gates: &SolGates,
    expected_genesis_override: Option<&str>,
) -> Vec<String> {
    sol.dual_node_issues_with_genesis(gates, expected_genesis_override)
}

fn collect_common_program_and_rpc_blockers(
    gates: &SolGates,
    program_id: &[u8; 32],
    sol: &SolObservation,
    expected_genesis_override: Option<&str>,
    blockers: &mut Vec<String>,
    warnings: &mut Vec<String>,
) -> bool {
    let dual_issues = sol_dual_issues(sol, gates, expected_genesis_override);
    let dual_clean = dual_issues.is_empty();
    blockers.extend(dual_issues);

    if let Err(e) = gates.check_program_id(program_id) {
        blockers.push(e.to_string());
    }
    if !ct_eq32(&sol.primary.program_status.program_id, program_id) {
        blockers.push(
            "observed Solana program_status.program_id does not match swap program_id".into(),
        );
    }
    if gates.requires_immutable_program && !sol.primary.program_status.immutable {
        blockers.push(format!(
            "refusing mutable Solana program on {}: upgrade_authority must be null (immutable)",
            gates.name
        ));
    } else if !sol.primary.program_status.immutable {
        warnings.push(format!(
            "Solana program on {} is mutable (upgrade_authority present)",
            gates.name
        ));
    }
    dual_clean
}

/// HIGH-2: Enforce wall-clock observation freshness, dual-RPC observation timestamp skew,
/// and chain `block_time` lag bounds on active spend decisions (`LockSol`, `RevealSol`, `RefundSol`).
fn collect_sol_freshness_blockers(
    sol: &SolObservation,
    now_unix: u64,
    blockers: &mut Vec<String>,
) {
    let primary_age = now_unix.abs_diff(sol.primary.observed_at);
    if primary_age > MAX_OBSERVATION_AGE_S {
        blockers.push(format!(
            "primary Solana observation is stale: observed_at={} vs now={now_unix} ({primary_age}s > {MAX_OBSERVATION_AGE_S}s limit)",
            sol.primary.observed_at
        ));
    }
    if let Some(s2) = &sol.second {
        let second_age = now_unix.abs_diff(s2.observed_at);
        if second_age > MAX_OBSERVATION_AGE_S {
            blockers.push(format!(
                "second Solana observation is stale: observed_at={} vs now={now_unix} ({second_age}s > {MAX_OBSERVATION_AGE_S}s limit)",
                s2.observed_at
            ));
        }
        let obs_skew = sol.primary.observed_at.abs_diff(s2.observed_at);
        if obs_skew > MAX_DUAL_OBSERVATION_SKEW_S {
            blockers.push(format!(
                "dual-RPC Solana observation timestamp skew {obs_skew}s exceeds {MAX_DUAL_OBSERVATION_SKEW_S}s limit"
            ));
        }
    }
    if sol.primary.block_time <= 0
        || sol.second.as_ref().is_some_and(|s| s.block_time <= 0)
    {
        blockers.push("Solana cluster block_time is non-positive".into());
    } else {
        let max_bt = sol.consensus_max_block_time();
        let chain_lag = (now_unix as i64).saturating_sub(max_bt);
        if chain_lag > MAX_CHAIN_LAG_S {
            blockers.push(format!(
                "Solana chain block_time ({max_bt}) lags wall clock ({now_unix}) by {chain_lag}s (limit {MAX_CHAIN_LAG_S}s)"
            ));
        }
    }
}

/// MEDIUM-8: Enforce passed client-R self-test matching `crate::build_id()`, lock word,
/// contract version, next-block auth version, and age limit before Bob locks Solana
/// on `SolMainnet` & `SolDevnet`.
fn sol_selftest_blocker(
    file: &SolSwapFile,
    gates: &SolGates,
    noid: &NoidObservation,
    now_unix: u64,
) -> Option<String> {
    if !matches!(
        gates.name,
        SolProfileName::SolMainnet | SolProfileName::SolDevnet
    ) {
        return None;
    }
    let again = "run `swap-cli sol selftest --swap FILE`";
    let Some(t) = &file.client_r_selftest else {
        return Some(format!(
            "client R self-test has not passed on this machine: {again} before locking Solana"
        ));
    };
    let want_auth = format!("{:?}", params::auth_version_at(noid.tip.saturating_add(1)));
    if t.auth_version != want_auth {
        return Some(format!(
            "client R self-test passed for owner-authorization version {} but next block uses {want_auth}: {again}",
            t.auth_version
        ));
    }
    if t.lock_word != hex::encode(file.public.hashlock) {
        return Some(format!(
            "client R self-test record is for another swap's hashlock: {again}"
        ));
    }
    let want_ver = file.public.contract_version.number();
    if t.contract_version != want_ver {
        return Some(format!(
            "client R self-test ran for contract v{} but this swap uses v{want_ver}: {again}",
            t.contract_version
        ));
    }
    let build = crate::build_id();
    if t.build_id != build {
        return Some(format!(
            "client R self-test was created by another build ({:?} != {build:?}): {again}",
            t.build_id
        ));
    }
    if t.passed_at > now_unix.saturating_add(300) {
        return Some(format!(
            "client R self-test record is dated in the future (passed_at {} > now {now_unix}): {again}",
            t.passed_at
        ));
    }
    let age = now_unix.saturating_sub(t.passed_at);
    if age > crate::engine::SELFTEST_MAX_AGE_S {
        return Some(format!(
            "client R self-test is {age}s old (limit {}s): {again}",
            crate::engine::SELFTEST_MAX_AGE_S
        ));
    }
    None
}

/// Pure decision function for one tick of a NOID <-> Solana atomic swap (`HIGH-2` wall-clock `now_unix`).
pub fn decide(
    file: &SolSwapFile,
    noid: &NoidObservation,
    sol: &SolObservation,
    now_unix: u64,
) -> SolDecision {
    decide_with_genesis_override(file, noid, sol, now_unix, None)
}

/// Decision function with an optional non-Mainnet expected Solana genesis hash override
/// (`--sol-genesis-hash` for local/devnet `solana-test-validator` instances).
pub fn decide_with_genesis_override(
    file: &SolSwapFile,
    noid: &NoidObservation,
    sol: &SolObservation,
    now_unix: u64,
    expected_genesis_override: Option<&str>,
) -> SolDecision {
    let gates = file.public.sol.profile.gates();
    let mut blockers = Vec::new();
    let mut warnings = Vec::new();

    // Decode committed Solana pubkeys fail-closed.
    let (Ok(program_id), Ok(mint), Ok(alice_receiver), Ok(bob_sender)) = (
        decode_base58_32(&file.public.sol.program_id),
        decode_base58_32(&file.public.sol.mint),
        decode_base58_32(&file.public.sol.alice_receiver),
        decode_base58_32(&file.public.sol.bob_sender),
    ) else {
        return SolDecision {
            action: SolAction::Abort {
                reason: "swap file contains malformed Solana Base58 pubkey".into(),
            },
            next_phase: SolPhase::Aborted,
            blockers: vec!["malformed Solana Base58 pubkey in swap file".into()],
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    };

    let is_native = mint == NATIVE_SOL_MINT;
    if !is_native {
        if let Some(m) = sol.primary.mint_account.as_present() {
            if m.freeze_authority.is_some() {
                warnings.push(
                    "stablecoinIssuerFreezeRisk: SPL mint retains an active freeze_authority".into(),
                );
            }
        }
    }

    let noid_view = inspect_noid(file, gates, noid, now_unix);
    if noid_view.ambiguous {
        blockers.push("multiple matching NOID contract instances observed on Parano1d".into());
    }

    let mut dec = match file.role {
        Role::Alice => decide_alice(
            file,
            gates,
            &program_id,
            &mint,
            &alice_receiver,
            &bob_sender,
            is_native,
            noid,
            &noid_view,
            sol,
            expected_genesis_override,
            now_unix,
            blockers,
            warnings,
        ),
        Role::Bob => decide_bob(
            file,
            gates,
            &program_id,
            &mint,
            &alice_receiver,
            &bob_sender,
            is_native,
            noid,
            &noid_view,
            sol,
            expected_genesis_override,
            now_unix,
            blockers,
            warnings,
        ),
    };
    dec.observed_noid_closed_height = if file.phase.is_terminal() {
        file.noid_closed_at_height
    } else {
        noid_view.observed_closed_height
    };
    dec
}

#[allow(clippy::too_many_arguments)]
fn decide_alice(
    file: &SolSwapFile,
    gates: &SolGates,
    program_id: &[u8; 32],
    mint: &[u8; 32],
    alice_receiver: &[u8; 32],
    bob_sender: &[u8; 32],
    is_native: bool,
    noid: &NoidObservation,
    noid_view: &NoidView,
    sol: &SolObservation,
    expected_genesis_override: Option<&str>,
    now_unix: u64,
    mut blockers: Vec<String>,
    mut warnings: Vec<String>,
) -> SolDecision {
    // 1. Terminal phases
    match file.phase {
        SolPhase::Lost => {
            return SolDecision {
                action: SolAction::Lost {
                    reason: "swap previously recorded as lost".into(),
                },
                next_phase: SolPhase::Lost,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        SolPhase::Aborted => {
            return SolDecision {
                action: SolAction::Abort {
                    reason: "swap previously aborted".into(),
                },
                next_phase: SolPhase::Aborted,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        SolPhase::Settled => {
            return SolDecision {
                action: SolAction::Done { reason: "swap settled".into() },
                next_phase: SolPhase::Settled,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        SolPhase::Refunded => {
            return SolDecision {
                action: SolAction::Done { reason: "NOID refunded".into() },
                next_phase: SolPhase::Refunded,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        _ => {}
    }

    let alice_revealed = file.phase == SolPhase::SolClaimed
        || file
            .pending_intent
            .as_ref()
            .is_some_and(|i| i.kind == "reveal_sol");

    let sol_lock = sol.primary.lock.as_ref();

    // 2. Lost detection: Alice revealed (SolClaimed or pending reveal_sol), Bob refunded Solana,
    //    and Parano1d NOID lock is closed (not Alice's refund >= D), corroborated across RPCs (`CRITICAL-4`).
    if alice_revealed
        && sol_lock.is_some_and(|l| l.account.status == LockStatus::Refunded)
        && noid_view.closed_definitely
        && !noid_view.closed_by_alice
    {
        let sol_dual = sol_dual_issues(sol, gates, expected_genesis_override);
        if noid_view.dual_issue.is_some() || !sol_dual.is_empty() || !noid_view.close_final {
            if let Some(d) = &noid_view.dual_issue {
                blockers.push(d.clone());
            }
            blockers.extend(sol_dual);
            let reason = if blockers.is_empty() {
                let r = noid_close_unfinal_reason(noid, noid_view);
                blockers.push(r.clone());
                r
            } else {
                blockers[0].clone()
            };
            return SolDecision {
                action: SolAction::Wait { reason },
                next_phase: file.phase,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        return SolDecision {
            action: SolAction::Lost {
                reason: "Alice revealed secret on Solana, Bob refunded Solana escrow, and Parano1d NOID lock was closed".into(),
            },
            next_phase: SolPhase::Lost,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    // 3. Solana lock already Claimed by Alice (`HIGH-3`: require verified revealed_secret + dual-RPC before Settled!).
    if let Some(obs_lock) = sol_lock {
        if obs_lock.account.status == LockStatus::Claimed {
            if let Err(e) = lock_matches_swap(
                obs_lock,
                bob_sender,
                alice_receiver,
                mint,
                file.public.sol.amount_units,
                &file.public.hashlock,
                file.public.sol.timelock,
            ) {
                blockers.push(e);
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            // HIGH-3: Guard against spoofed primary RPC returning `Claimed` without a valid preimage!
            let secret_verified = obs_lock.revealed_secret_valid
                && ct_eq32(
                    &sol_poseidon2b::addr_raw(&obs_lock.account.revealed_secret),
                    &file.public.hashlock,
                );
            if !secret_verified {
                let msg = "Solana LockAccount reports Claimed, but revealed_secret failed Poseidon2b verification; refusing unverified Claimed state".to_string();
                blockers.push(msg.clone());
                return SolDecision {
                    action: SolAction::Wait { reason: msg },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            if noid_view.closed_definitely {
                let sol_dual = sol_dual_issues(sol, gates, expected_genesis_override);
                if !sol_dual.is_empty() || noid_view.dual_issue.is_some() || !noid_view.close_final {
                    blockers.extend(sol_dual);
                    if let Some(d) = &noid_view.dual_issue {
                        blockers.push(d.clone());
                    }
                    let reason = if blockers.is_empty() {
                        let r = noid_close_unfinal_reason(noid, noid_view);
                        blockers.push(r.clone());
                        r
                    } else {
                        blockers[0].clone()
                    };
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: SolPhase::SolClaimed,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: None,
                    };
                }
                return SolDecision {
                    action: SolAction::Done {
                        reason: "Solana leg claimed by Alice and Parano1d NOID leg closed (settled)"
                            .into(),
                    },
                    next_phase: SolPhase::Settled,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            if noid_view.open && noid.tip >= file.public.deadline_height {
                warnings.push(
                    "Solana leg is claimed, but Bob never claimed NOID before deadline; Alice may recover NOID"
                        .into(),
                );
                return SolDecision {
                    action: SolAction::RefundNoid,
                    next_phase: SolPhase::SolClaimed,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            return SolDecision {
                action: SolAction::Wait {
                    reason: "Solana leg claimed; waiting for Bob to claim Parano1d NOID".into(),
                },
                next_phase: SolPhase::SolClaimed,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
    }

    // 3.5 CRITICAL-4: Alice already reached `SolClaimed`, Bob claimed NOID AND already called `Close`
    //     on Solana (`sol_lock.is_none()`): transition cleanly to `Settled` (`Done`), NEVER `Lost`!
    if file.phase == SolPhase::SolClaimed && noid_view.closed_definitely && sol_lock.is_none() {
        let sol_dual = sol_dual_issues(sol, gates, expected_genesis_override);
        if !sol_dual.is_empty() || noid_view.dual_issue.is_some() || !noid_view.close_final {
            blockers.extend(sol_dual);
            if let Some(d) = &noid_view.dual_issue {
                blockers.push(d.clone());
            }
            let reason = if blockers.is_empty() {
                let r = noid_close_unfinal_reason(noid, noid_view);
                blockers.push(r.clone());
                r
            } else {
                blockers[0].clone()
            };
            return SolDecision {
                action: SolAction::Wait { reason },
                next_phase: SolPhase::SolClaimed,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        return SolDecision {
            action: SolAction::Done {
                reason: "Solana leg claimed by Alice, Bob claimed Parano1d NOID and closed the Solana escrow (settled)"
                    .into(),
            },
            next_phase: SolPhase::Settled,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    // 4. Created phase OR unfinalized NoidFunded 1-block funding reorg (`CRITICAL-4`):
    //    return Alice to `Created` (`FundNoid` / `Abort`), NEVER `Lost`!
    let unfinalized_noid_reorg = file.phase == SolPhase::NoidFunded
        && !file.noid_funded_final
        && !noid_view.open
        && !noid_view.ambiguous
        && !noid_view.truncated;
    if (file.phase == SolPhase::Created
        && !noid_view.open
        && !noid_view.ambiguous
        && !noid_view.truncated)
        || unfinalized_noid_reorg
    {
        if unfinalized_noid_reorg {
            warnings.push(
                "unfinalized Parano1d NOID funding disappeared (reorg); returning to Created".into(),
            );
        }
        // P1-2 (`B-H4`): Never transition to terminal Aborted on primary-only tip or with dual-node/tip_time issues!
        let min_tip = min_noid_tip(noid);
        let max_tip = max_noid_tip(noid);
        let noid_clean = noid_view.dual_issue.is_none() && noid_view.tip_time_issue.is_none();
        if min_tip > file.public.lock_by_height && noid_clean {
            return SolDecision {
                action: SolAction::Abort {
                    reason: format!(
                        "Parano1d tip {min_tip} exceeded lock_by_height {} before NOID was funded",
                        file.public.lock_by_height
                    ),
                },
                next_phase: SolPhase::Aborted,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        if max_tip > file.public.lock_by_height {
            if let Some(d) = &noid_view.dual_issue {
                blockers.push(d.clone());
            }
            if let Some(t_err) = &noid_view.tip_time_issue {
                blockers.push(t_err.clone());
            }
            let reason = format!(
                "Parano1d tip (max {max_tip}, min {min_tip}) exceeded lock_by_height {} without clean dual-node agreement; refusing to fund or terminally abort",
                file.public.lock_by_height
            );
            blockers.push(reason.clone());
            return SolDecision {
                action: SolAction::Wait { reason },
                next_phase: if unfinalized_noid_reorg && noid_view.dual_issue.is_some() {
                    file.phase
                } else {
                    SolPhase::Created
                },
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        if let Some(t_err) = &noid_view.tip_time_issue {
            blockers.push(t_err.clone());
            return SolDecision {
                action: SolAction::Wait { reason: blockers[0].clone() },
                next_phase: SolPhase::Created,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        return SolDecision {
            action: SolAction::FundNoid {
                contract_root: file.public.contract_root.clone(),
                amount_micronoid: file.public.amount_micronoid,
            },
            next_phase: SolPhase::Created,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    // 5. NOID was finalized and is now definitely closed without Solana Claimed (`CRITICAL-4`, `P1-4`).
    if noid_view.closed_definitely {
        if noid_view.closed_by_alice
            || (!alice_revealed && min_noid_tip(noid) >= file.public.deadline_height)
        {
            if noid_view.dual_issue.is_some() || !noid_view.close_final {
                if let Some(d) = &noid_view.dual_issue {
                    blockers.push(d.clone());
                }
                let reason = if blockers.is_empty() {
                    let r = noid_close_unfinal_reason(noid, noid_view);
                    blockers.push(r.clone());
                    r
                } else {
                    blockers[0].clone()
                };
                return SolDecision {
                    action: SolAction::Wait { reason },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            return SolDecision {
                action: SolAction::Done {
                    reason: "Parano1d NOID refunded to Alice after deadline".into(),
                },
                next_phase: SolPhase::Refunded,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        if noid_view.closed_by_bob {
            // CRITICAL-4 & P1-4: Only transition Alice to `Lost` when `alice_revealed == true`
            // (or `phase == SolLocked` AND `sol_lock` is `Refunded` / gone) with corroborated, 18-block final views!
            let sol_refunded_or_gone = sol_lock.is_none()
                || sol_lock.is_some_and(|l| l.account.status == LockStatus::Refunded);
            if alice_revealed || (file.phase == SolPhase::SolLocked && sol_refunded_or_gone) {
                let sol_dual = sol_dual_issues(sol, gates, expected_genesis_override);
                if noid_view.dual_issue.is_some() || !sol_dual.is_empty() || !noid_view.close_final {
                    if let Some(d) = &noid_view.dual_issue {
                        blockers.push(d.clone());
                    }
                    blockers.extend(sol_dual);
                    let reason = if blockers.is_empty() {
                        let r = noid_close_unfinal_reason(noid, noid_view);
                        blockers.push(r.clone());
                        r
                    } else {
                        blockers[0].clone()
                    };
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: file.phase,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: None,
                    };
                }
                return SolDecision {
                    action: SolAction::Lost {
                        reason: "Parano1d NOID was claimed before deadline without a confirmed Solana claim".into(),
                    },
                    next_phase: SolPhase::Lost,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            // If Solana lock is still Open, fall through to Section 6 so Alice can evaluate claiming!
            if !sol_lock.is_some_and(|l| l.account.status == LockStatus::Open) {
                let msg = "Parano1d NOID appears closed before deadline without prior reveal; waiting for corroborated chain state".to_string();
                blockers.push(msg.clone());
                return SolDecision {
                    action: SolAction::Wait { reason: msg },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
        }
    }

    // 6. Solana lock is Open -> evaluate ALL Alice pre-reveal gates!
    if let Some(obs_lock) = sol_lock {
        if obs_lock.account.status == LockStatus::Open {
            let mut lock_ok = true;
            if let Err(e) = lock_matches_swap(
                obs_lock,
                bob_sender,
                alice_receiver,
                mint,
                file.public.sol.amount_units,
                &file.public.hashlock,
                file.public.sol.timelock,
            ) {
                lock_ok = false;
                blockers.push(e);
            }

            // Dual-RPC F5, program pin & immutability
            let dual_clean = collect_common_program_and_rpc_blockers(
                gates,
                program_id,
                sol,
                expected_genesis_override,
                &mut blockers,
                &mut warnings,
            );

            // HIGH-2: Wall-clock observation freshness & chain lag check
            collect_sol_freshness_blockers(sol, now_unix, &mut blockers);

            // HIGH-2: (I2) Claim expiry & cutoff using conservative UPPER bound
            // `effective_max_time = (now_unix as i64).max(sol.consensus_max_block_time())`
            let effective_max_time = (now_unix as i64).max(sol.consensus_max_block_time());
            if let Err(e) =
                gates.check_i2_claim_cutoff(effective_max_time, obs_lock.account.timelock)
            {
                blockers.push(e.to_string());
            }

            let live_zero_rent = sol.consensus_max_zero_rent();
            let live_escrow_rent = sol.consensus_max_escrow_rent();
            if live_zero_rent.is_none() {
                blockers.push(
                    "live Solana 0-byte rent-exemption minimum unknown (not queried); refusing before revealing secret"
                        .into(),
                );
            }
            if live_escrow_rent.is_none() {
                blockers.push(
                    "live Solana 228-byte escrow rent-exemption minimum unknown (not queried); refusing before revealing secret"
                        .into(),
                );
            }

            if is_native {
                // HIGH-1 + MEDIUM-1 + LOW-1 + SIMD-0437 (built on SIMD-0194):
                // Native SOL escrow_pda lamports solvency check using conservative `min`
                // escrow_lamports across RPCs and `max(lock.rent_lamports, live_escrow_rent)`
                // (with strictly positive `lock.rent_lamports` and `checked_add`). Honors
                // rent-reduced clusters (e.g. Solana Devnet 4.5.0-beta.0 Step 3 = 916,700)
                // while ALSO failing closed if cluster rent rises after InitLock.
                if obs_lock.account.rent_lamports == 0 {
                    blockers.push(
                        "Native SOL escrow_pda has zero rent_lamports; refusing before revealing secret"
                            .into(),
                    );
                } else if let Some(live_escrow) = live_escrow_rent {
                    let required_rent = obs_lock.account.rent_lamports.max(live_escrow);
                    match obs_lock.account.amount.checked_add(required_rent) {
                        None => blockers.push(
                            "Native SOL escrow_pda amount + rent overflowed u64; refusing before revealing secret"
                                .into(),
                        ),
                        Some(required_escrow) => {
                            let escrow_lamports = sol
                                .consensus_min_escrow_lamports()
                                .unwrap_or(obs_lock.escrow_lamports);
                            if escrow_lamports < required_escrow {
                                blockers.push(format!(
                                    "Native SOL escrow_pda lamports {escrow_lamports} < required amount + rent ({required_escrow}, lock.rent_lamports={}, live_escrow_rent={live_escrow}); refusing before revealing secret",
                                    obs_lock.account.rent_lamports
                                ));
                            }
                        }
                    }
                }
                // Receiver post-claim rent-exemption floor using live conservative max 0-byte rent
                match (sol.consensus_min_receiver_balance(), live_zero_rent) {
                    (None, _) => blockers.push(
                        "receiver Native SOL balance unknown; refusing before revealing secret"
                            .into(),
                    ),
                    (Some(bal), Some(zero_rent)) => {
                        match bal.checked_add(obs_lock.account.amount) {
                            None => blockers.push(
                                "Native SOL receiver post-claim balance overflowed u64; refusing before revealing secret"
                                    .into(),
                            ),
                            Some(post_bal) if post_bal < zero_rent => blockers.push(format!(
                                "Native SOL post-claim receiver balance ({bal} + {}) is below live Solana 0-byte rent-exemption floor {zero_rent} lamports",
                                obs_lock.account.amount
                            )),
                            Some(_) => {}
                        }
                    }
                    (Some(_), None) => {
                        // Already blocked above by missing live_zero_rent.
                    }
                }
            } else {
                // HIGH-7: Fail-closed SPL pre-reveal checks using QueriedAccount tri-state!
                match &sol.primary.vault_account {
                    QueriedAccount::NotQueried => blockers.push(
                        "SPL vault_pda was not queried; refusing before revealing secret".into(),
                    ),
                    QueriedAccount::Absent => blockers.push(
                        "SPL vault_pda account missing; refusing before revealing secret".into(),
                    ),
                    QueriedAccount::Present(v) => {
                        if !ct_eq32(&v.mint, mint) {
                            blockers.push("SPL vault_pda mint mismatch".into());
                        }
                        if !ct_eq32(&v.owner, &obs_lock.escrow_pda) {
                            blockers.push("SPL vault_pda owner != escrow_pda".into());
                        }
                        if v.state != SplAccountState::Initialized {
                            blockers.push(format!(
                                "SPL vault_pda is {:?} (must be Initialized, not Frozen); refusing before revealing secret",
                                v.state
                            ));
                        }
                        if v.amount < obs_lock.account.amount {
                            blockers.push(format!(
                                "SPL vault_pda balance {} < lock amount {}",
                                v.amount, obs_lock.account.amount
                            ));
                        }
                    }
                }
                match &sol.primary.receiver_ta_account {
                    QueriedAccount::NotQueried => blockers.push(
                        "SPL receiver_ta was not queried; refusing before revealing secret".into(),
                    ),
                    QueriedAccount::Absent => match sol.consensus_max_ata_rent() {
                        None => blockers.push(
                            "live Solana 165-byte SPL ATA rent-exemption minimum unknown (not queried); refusing before revealing secret"
                                .into(),
                        ),
                        Some(live_ata_rent) => {
                            warnings.push(format!(
                                "SPL receiver_ta does not exist yet; Claim must auto-create ATA and fund {live_ata_rent} lamports rent"
                            ));
                        }
                    },
                    QueriedAccount::Present(rta) => {
                        if !ct_eq32(&rta.mint, mint) {
                            blockers.push("SPL receiver_ta mint mismatch".into());
                        }
                        if !ct_eq32(&rta.owner, alice_receiver) {
                            blockers.push("SPL receiver_ta owner != alice_receiver".into());
                        }
                        if rta.state != SplAccountState::Initialized {
                            blockers.push(format!(
                                "SPL receiver_ta is {:?} (must be Initialized, not Frozen); refusing before revealing secret",
                                rta.state
                            ));
                        }
                    }
                }
                match &sol.primary.mint_account {
                    QueriedAccount::NotQueried => blockers.push(
                        "SPL mint account was not queried; refusing before revealing secret".into(),
                    ),
                    QueriedAccount::Absent => blockers.push(
                        "SPL mint account missing; refusing before revealing secret".into(),
                    ),
                    QueriedAccount::Present(m) => {
                        if !m.is_initialized {
                            blockers.push("SPL mint account is not initialized".into());
                        }
                        if m.decimals != file.public.sol.asset.decimals() {
                            blockers.push(format!(
                                "SPL mint decimals {} != expected {}",
                                m.decimals,
                                file.public.sol.asset.decimals()
                            ));
                        }
                    }
                }
            }

            let next_phase = if lock_ok && (dual_clean || file.phase == SolPhase::SolLocked) {
                SolPhase::SolLocked
            } else {
                file.phase
            };

            if blockers.is_empty() {
                return SolDecision {
                    action: SolAction::RevealSol {
                        lock_id_hex: hex::encode(obs_lock.account.lock_id),
                        timelock: obs_lock.account.timelock,
                        compute_units: sol_poseidon2b::RECOMMENDED_CLAIM_COMPUTE_UNITS,
                    },
                    next_phase: SolPhase::SolLocked,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }

            // Reveal is blocked: if NOID deadline is reached and NOID is still open, Alice can refund NOID.
            if noid_view.open && noid.tip >= file.public.deadline_height {
                return SolDecision {
                    action: SolAction::RefundNoid,
                    next_phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }

            return SolDecision {
                action: SolAction::Wait { reason: blockers[0].clone() },
                next_phase,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
    }

    // 7. No Open/Claimed Solana lock: check if NOID deadline reached for Alice refund
    let next_phase = if file.phase == SolPhase::Created && noid_view.open {
        SolPhase::NoidFunded
    } else {
        file.phase
    };
    if noid_view.open && noid.tip >= file.public.deadline_height {
        if alice_revealed && sol_lock.is_some_and(|l| l.account.status == LockStatus::Refunded) {
            warnings.push(
                "CRITICAL: Alice attempted reveal, Bob refunded Solana, NOID still open at deadline — refund NOID immediately"
                    .into(),
            );
        }
        return SolDecision {
            action: SolAction::RefundNoid,
            next_phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if alice_revealed && sol_lock.is_some_and(|l| l.account.status == LockStatus::Refunded) {
        warnings.push(
            "CRITICAL: Alice revealed/attempted reveal and Solana escrow was refunded; waiting for NOID deadline to recover"
                .into(),
        );
    }

    SolDecision {
        action: SolAction::Wait {
            reason: "NOID funded; waiting for Bob to lock Solana escrow".into(),
        },
        next_phase,
        blockers,
        warnings,
        observed_noid_closed_height: None,
            learned_secret: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn decide_bob(
    file: &SolSwapFile,
    gates: &SolGates,
    program_id: &[u8; 32],
    mint: &[u8; 32],
    alice_receiver: &[u8; 32],
    bob_sender: &[u8; 32],
    is_native: bool,
    noid: &NoidObservation,
    noid_view: &NoidView,
    sol: &SolObservation,
    expected_genesis_override: Option<&str>,
    now_unix: u64,
    mut blockers: Vec<String>,
    mut warnings: Vec<String>,
) -> SolDecision {
    // 1. Hard terminal phases
    match file.phase {
        SolPhase::Aborted => {
            return SolDecision {
                action: SolAction::Abort {
                    reason: "swap previously aborted".into(),
                },
                next_phase: SolPhase::Aborted,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        SolPhase::Lost => {
            return SolDecision {
                action: SolAction::Lost {
                    reason: "swap previously recorded as lost".into(),
                },
                next_phase: SolPhase::Lost,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        _ => {}
    }

    let sol_lock = sol.primary.lock.as_ref();

    // 2. Settled / Refunded (`HIGH-6`): ALWAYS return inside this branch (NEVER fall through!).
    //    Check if Bob still needs to CloseSol to reclaim escrow/vault rent, requiring BOTH
    //    `lock_matches_swap` AND `sol.dual_node_issues(gates).is_empty()`.
    if matches!(file.phase, SolPhase::Settled | SolPhase::Refunded) {
        let learned = extract_verified_secret(file, sol);
        let dual_issues = sol_dual_issues(sol, gates, expected_genesis_override);
        if let Some(obs_lock) = sol_lock {
            if matches!(
                obs_lock.account.status,
                LockStatus::Claimed | LockStatus::Refunded
            ) {
                if let Err(e) = lock_matches_swap(
                    obs_lock,
                    bob_sender,
                    alice_receiver,
                    mint,
                    file.public.sol.amount_units,
                    &file.public.hashlock,
                    file.public.sol.timelock,
                ) {
                    blockers.push(e);
                    return SolDecision {
                        action: SolAction::Wait { reason: blockers[0].clone() },
                        next_phase: file.phase,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: learned,
                    };
                }
                if !dual_issues.is_empty() {
                    blockers.extend(dual_issues);
                    return SolDecision {
                        action: SolAction::Wait { reason: blockers[0].clone() },
                        next_phase: file.phase,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: learned,
                    };
                }
                return SolDecision {
                    action: SolAction::CloseSol {
                        lock_id_hex: hex::encode(obs_lock.account.lock_id),
                    },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: learned,
                };
            }
            let msg = "terminal swap file unexpectedly observes an Open Solana lock; refusing to regress phase".to_string();
            blockers.push(msg.clone());
            return SolDecision {
                action: SolAction::Wait { reason: msg },
                next_phase: file.phase,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: learned,
            };
        }
        if !dual_issues.is_empty() {
            blockers.extend(dual_issues);
            return SolDecision {
                action: SolAction::Wait { reason: blockers[0].clone() },
                next_phase: file.phase,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: learned,
            };
        }
        return SolDecision {
            action: SolAction::Done {
                reason: "swap finalized and Solana escrow rent reclaimed".into(),
            },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: learned,
        };
    }

    // 3. HIGHEST PRIORITY FOR BOB (`CRITICAL-1`): Alice revealed verified secret in LockAccount!
    //    INVARIANT: EVERY path inside this block MUST return with `learned_secret: Some(secret)`
    //    and MUST NEVER fall through or regress `next_phase`!
    if let Some(secret) = extract_verified_secret(file, sol) {
        let primary_hides_instance =
            !noid_view.open && !noid_view.ambiguous && !noid_view.truncated && noid_view.second_open;
        if primary_hides_instance {
            // P1-9: Primary hides the funded instance while second node shows it live -> warn and keep ClaimNoid!
            warnings.push(
                "WARNING: primary Parano1d node hides the funded instance, but second node shows it live: proceeding with urgent ClaimNoid (P1-9)"
                    .into(),
            );
        }
        if noid_view.closed_definitely && !primary_hides_instance {
            if noid_view.closed_by_alice {
                if noid_view.dual_issue.is_some() || !noid_view.close_final {
                    if let Some(d) = &noid_view.dual_issue {
                        blockers.push(d.clone());
                    }
                    let reason = if blockers.is_empty() {
                        let r = noid_close_unfinal_reason(noid, noid_view);
                        blockers.push(r.clone());
                        r
                    } else {
                        blockers[0].clone()
                    };
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: SolPhase::SolClaimed,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
                return SolDecision {
                    action: SolAction::Lost {
                        reason: "Solana leg claimed by Alice, but NOID was refunded to Alice after deadline".into(),
                    },
                    next_phase: SolPhase::Lost,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: Some(secret),
                };
            }

            // HIGH-5 & P1-4 (`02:M3`): ONLY transition to terminal `Settled` (and offer `CloseSol`)
            // when `noid_view.closed_by_bob == true` AND the close is 18 blocks deep on BOTH Parano1d nodes!
            if noid_view.closed_by_bob {
                if noid_view.dual_issue.is_some() || !noid_view.close_final {
                    if let Some(d) = &noid_view.dual_issue {
                        blockers.push(d.clone());
                    }
                    let reason = if blockers.is_empty() {
                        let r = noid_close_unfinal_reason(noid, noid_view);
                        blockers.push(r.clone());
                        r
                    } else {
                        blockers[0].clone()
                    };
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: SolPhase::SolClaimed,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
                let dual_issues = sol_dual_issues(sol, gates, expected_genesis_override);
                if let Some(obs_lock) = sol_lock {
                    if matches!(
                        obs_lock.account.status,
                        LockStatus::Claimed | LockStatus::Refunded
                    ) {
                        // HIGH-6: validate BOTH `lock_matches_swap` AND `dual_node_issues` before `CloseSol`!
                        if let Err(e) = lock_matches_swap(
                            obs_lock,
                            bob_sender,
                            alice_receiver,
                            mint,
                            file.public.sol.amount_units,
                            &file.public.hashlock,
                            file.public.sol.timelock,
                        ) {
                            blockers.push(e);
                            return SolDecision {
                                action: SolAction::Wait { reason: blockers[0].clone() },
                                next_phase: SolPhase::Settled,
                                blockers,
                                warnings,
                                observed_noid_closed_height: None,
            learned_secret: Some(secret),
                            };
                        }
                        if !dual_issues.is_empty() {
                            blockers.extend(dual_issues);
                            return SolDecision {
                                action: SolAction::Wait { reason: blockers[0].clone() },
                                next_phase: SolPhase::Settled,
                                blockers,
                                warnings,
                                observed_noid_closed_height: None,
            learned_secret: Some(secret),
                            };
                        }
                        return SolDecision {
                            action: SolAction::CloseSol {
                                lock_id_hex: hex::encode(obs_lock.account.lock_id),
                            },
                            next_phase: SolPhase::Settled,
                            blockers,
                            warnings,
                            observed_noid_closed_height: None,
            learned_secret: Some(secret),
                        };
                    }
                    let msg = "NOID claimed by Bob, but Solana lock is not Claimed/Refunded; waiting for Solana RPC sync before CloseSol".to_string();
                    blockers.push(msg.clone());
                    return SolDecision {
                        action: SolAction::Wait { reason: msg },
                        next_phase: SolPhase::Settled,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
                if !dual_issues.is_empty() {
                    blockers.extend(dual_issues);
                    return SolDecision {
                        action: SolAction::Wait { reason: blockers[0].clone() },
                        next_phase: SolPhase::Settled,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
                return SolDecision {
                    action: SolAction::Done {
                        reason: "NOID claimed by Bob and Solana escrow closed".into(),
                    },
                    next_phase: SolPhase::Settled,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: Some(secret),
                };
            }

            // HIGH-5: `closed_definitely && !closed_by_bob && !closed_by_alice` (`tip >= D`, unknown closer).
            let warn = "Parano1d NOID instance is closed at tip >= deadline_height with unknown closer; pass --closed-by TXID to confirm whether Bob claimed (< D) or Alice refunded (>= D)".to_string();
            warnings.push(warn.clone());
            return SolDecision {
                action: SolAction::Wait { reason: warn },
                next_phase: SolPhase::SolClaimed,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: Some(secret),
            };
        }

        // NOID is still open (on primary, or on second when primary hides it) -> claim NOID before deadline (with T6 rotation guard — MEDIUM-8)!
        // P1-2 & P1-9: Use conservative min_noid_tip so a single lying primary claiming tip >= D cannot block Bob's claim!
        if noid_view.open || primary_hides_instance {
            let next_call_h = min_noid_tip(noid).saturating_add(1);
            if next_call_h >= file.public.deadline_height {
                let msg = format!(
                    "Parano1d next call height {next_call_h} >= deadline_height {}; claim branch closed",
                    file.public.deadline_height
                );
                blockers.push(msg.clone());
                return SolDecision {
                    action: SolAction::Wait { reason: msg },
                    next_phase: SolPhase::SolClaimed,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: Some(secret),
                };
            }
            // MEDIUM-8: T6 epoch-rotation guard & H-guard when deadline - tip leaves room (`OnTarget`) to wait across boundary.
            if params::classify_claim_height(next_call_h, file.public.deadline_height)
                == ClaimHeight::OnTarget
            {
                if let RotationGuard::WaitForBoundary { blocks } = gates.rotation_guard(next_call_h)
                {
                    let reason = format!(
                        "Parano1d epoch anchor rotates in {blocks} block(s); waiting across rotation boundary before proving NOID claim (T6)"
                    );
                    warnings.push(reason.clone());
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: SolPhase::SolClaimed,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
                if let RotationGuard::WaitForBoundary { blocks } =
                    gates.auth_boundary_guard(next_call_h)
                {
                    let reason = format!(
                        "Parano1d owner-authorization version boundary activates in {blocks} block(s); waiting across version boundary before proving NOID claim (H-guard)"
                    );
                    warnings.push(reason.clone());
                    return SolDecision {
                        action: SolAction::Wait { reason },
                        next_phase: SolPhase::SolClaimed,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: Some(secret),
                    };
                }
            }
            return SolDecision {
                action: SolAction::ClaimNoid { secret_hex_redacted: true },
                next_phase: SolPhase::SolClaimed,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: Some(secret),
            };
        }

        // CRITICAL-1: Ambiguous, truncated, or unfinalized/uncertain NOID view — NEVER fall through
        // or drop `learned_secret`! Persist `revealed_secret_hex` immediately while waiting for clear NOID view.
        let reason = if noid_view.ambiguous {
            "verified Solana secret learned, but multiple matching NOID contract instances observed on Parano1d; resolve ambiguity before claiming NOID".to_string()
        } else if noid_view.truncated {
            "verified Solana secret learned, but Parano1d instance list is truncated; poll with tracked slot before claiming NOID".to_string()
        } else {
            "verified Solana secret learned, but Parano1d NOID contract instance status is uncertain; waiting for corroborated Parano1d view".to_string()
        };
        if !blockers.iter().any(|b| b == &reason) {
            blockers.push(reason.clone());
        }
        return SolDecision {
            action: SolAction::Wait { reason },
            next_phase: SolPhase::SolClaimed,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: Some(secret),
        };
    } else if sol_lock.is_some_and(|l| l.account.status == LockStatus::Claimed) {
        // Corrupt or unverified claimed secret — fail closed!
        let msg = "Solana LockAccount reports Claimed, but revealed_secret failed Poseidon2b addr_raw verification".to_string();
        blockers.push(msg.clone());
        return SolDecision {
            action: SolAction::Wait { reason: msg },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    // 4. Solana lock already Refunded -> offer CloseSol to reclaim rent (`HIGH-6`: validate lock & dual-RPC)!
    if let Some(obs_lock) = sol_lock {
        if obs_lock.account.status == LockStatus::Refunded {
            if let Err(e) = lock_matches_swap(
                obs_lock,
                bob_sender,
                alice_receiver,
                mint,
                file.public.sol.amount_units,
                &file.public.hashlock,
                file.public.sol.timelock,
            ) {
                blockers.push(e);
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            let dual_issues = sol_dual_issues(sol, gates, expected_genesis_override);
            if !dual_issues.is_empty() {
                blockers.extend(dual_issues);
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }
            return SolDecision {
                action: SolAction::CloseSol {
                    lock_id_hex: hex::encode(obs_lock.account.lock_id),
                },
                next_phase: SolPhase::Refunded,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
    }

    // 5. Solana lock is Open -> check RefundSol maturity using conservative `min_block_time`!
    if let Some(obs_lock) = sol_lock {
        if obs_lock.account.status == LockStatus::Open {
            if let Err(e) = lock_matches_swap(
                obs_lock,
                bob_sender,
                alice_receiver,
                mint,
                file.public.sol.amount_units,
                &file.public.hashlock,
                file.public.sol.timelock,
            ) {
                blockers.push(e);
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }

            let dual_issues = sol_dual_issues(sol, gates, expected_genesis_override);
            let dual_clean = dual_issues.is_empty();
            let min_block_time = sol.consensus_min_block_time();
            if gates.check_refund_ready(min_block_time, obs_lock.account.timelock) {
                // Dual-RPC F5 + wall-clock freshness (`HIGH-2`) must pass before broadcasting RefundSol!
                blockers.extend(dual_issues);
                collect_sol_freshness_blockers(sol, now_unix, &mut blockers);
                if !is_native {
                    // HIGH-7: Fail-closed SPL checks on vault_pda, sender_ta, and mint before RefundSol!
                    match &sol.primary.vault_account {
                        QueriedAccount::NotQueried => {
                            blockers.push("SPL vault_pda was not queried; refusing RefundSol".into());
                        }
                        QueriedAccount::Absent => {
                            blockers.push("SPL vault_pda account missing; refusing RefundSol".into());
                        }
                        QueriedAccount::Present(v) => {
                            if !ct_eq32(&v.mint, mint) {
                                blockers.push("SPL vault_pda mint mismatch".into());
                            }
                            if !ct_eq32(&v.owner, &obs_lock.escrow_pda) {
                                blockers.push("SPL vault_pda owner != escrow_pda".into());
                            }
                            if v.state != SplAccountState::Initialized {
                                blockers.push(format!("SPL vault_pda is {:?}", v.state));
                            }
                            if v.amount < obs_lock.account.amount {
                                blockers.push(format!(
                                    "SPL vault_pda balance {} < lock amount {}",
                                    v.amount, obs_lock.account.amount
                                ));
                            }
                        }
                    }
                    match &sol.primary.sender_ta_account {
                        QueriedAccount::NotQueried => {
                            blockers.push("SPL sender_ta was not queried; refusing RefundSol".into());
                        }
                        QueriedAccount::Absent => {
                            blockers.push("SPL sender_ta account missing; refusing RefundSol".into());
                        }
                        QueriedAccount::Present(sta) => {
                            if !ct_eq32(&sta.mint, mint) {
                                blockers.push("SPL sender_ta mint mismatch".into());
                            }
                            if !ct_eq32(&sta.owner, bob_sender) {
                                blockers.push("SPL sender_ta owner != bob_sender".into());
                            }
                            if sta.state != SplAccountState::Initialized {
                                blockers.push(format!("SPL sender_ta is {:?}", sta.state));
                            }
                        }
                    }
                    match &sol.primary.mint_account {
                        QueriedAccount::NotQueried => {
                            blockers.push("SPL mint account was not queried; refusing RefundSol".into());
                        }
                        QueriedAccount::Absent => {
                            blockers.push("SPL mint account missing; refusing RefundSol".into());
                        }
                        QueriedAccount::Present(m) => {
                            if !m.is_initialized {
                                blockers.push("SPL mint account is not initialized".into());
                            }
                            if m.decimals != file.public.sol.asset.decimals() {
                                blockers.push(format!(
                                    "SPL mint decimals {} != expected {}",
                                    m.decimals,
                                    file.public.sol.asset.decimals()
                                ));
                            }
                        }
                    }
                }
                let next_phase = if dual_clean || file.phase == SolPhase::SolLocked {
                    SolPhase::SolLocked
                } else {
                    file.phase
                };
                if blockers.is_empty() {
                    return SolDecision {
                        action: SolAction::RefundSol {
                            lock_id_hex: hex::encode(obs_lock.account.lock_id),
                        },
                        next_phase,
                        blockers,
                        warnings,
                        observed_noid_closed_height: None,
            learned_secret: None,
                    };
                }
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }

            if file.phase != SolPhase::SolLocked && !dual_clean {
                blockers.extend(dual_issues);
                return SolDecision {
                    action: SolAction::Wait { reason: blockers[0].clone() },
                    next_phase: file.phase,
                    blockers,
                    warnings,
                    observed_noid_closed_height: None,
            learned_secret: None,
                };
            }

            return SolDecision {
                action: SolAction::Wait {
                    reason: format!(
                        "Solana lock open; waiting for Alice reveal or refund maturity (min_block_time {min_block_time} < timelock {})",
                        obs_lock.account.timelock
                    ),
                },
                next_phase: SolPhase::SolLocked,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
    }

    // 6. CRITICAL-2: Unconditionally REFUSE `LockSol` and NEVER regress phase whenever Bob has
    //    already locked/observed an escrow (`SolLocked`/`SolClaimed` or any `observed_*` field)
    //    or holds a pending `lock_sol` intent!
    if matches!(file.phase, SolPhase::SolLocked | SolPhase::SolClaimed)
        || file.observed_lock_id.is_some()
        || file.observed_timelock.is_some()
        || file.observed_escrow_pda.is_some()
    {
        let reason = "Solana escrow was previously locked or observed; refusing duplicate LockSol and preserving phase".to_string();
        blockers.push(reason.clone());
        return SolDecision {
            action: SolAction::Wait { reason },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if file
        .pending_intent
        .as_ref()
        .is_some_and(|i| i.kind == "lock_sol")
    {
        return SolDecision {
            action: SolAction::Wait {
                reason: "lock_sol intent already pending; refusing duplicate lock".into(),
            },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if noid_view.truncated {
        let reason = "Parano1d instance list is truncated; refusing to lock Solana or abort".to_string();
        blockers.push(reason.clone());
        return SolDecision {
            action: SolAction::Wait { reason },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if noid_view.ambiguous {
        return SolDecision {
            action: SolAction::Wait { reason: blockers[0].clone() },
            next_phase: file.phase,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if !noid_view.open {
        // P1-2 (`B-H4`): Never abort on primary-only tip or with dual-node/tip_time issues!
        let min_tip = min_noid_tip(noid);
        let max_tip = max_noid_tip(noid);
        let noid_clean = noid_view.dual_issue.is_none() && noid_view.tip_time_issue.is_none();
        if min_tip > file.public.lock_by_height && noid_clean {
            return SolDecision {
                action: SolAction::Abort {
                    reason: format!(
                        "NOID not funded and Parano1d tip {min_tip} exceeded lock_by_height {}",
                        file.public.lock_by_height
                    ),
                },
                next_phase: SolPhase::Aborted,
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        if max_tip > file.public.lock_by_height {
            if let Some(d) = &noid_view.dual_issue {
                blockers.push(d.clone());
            }
            if let Some(t_err) = &noid_view.tip_time_issue {
                blockers.push(t_err.clone());
            }
            let reason = format!(
                "Parano1d tip (max {max_tip}, min {min_tip}) exceeded lock_by_height {} without clean dual-node agreement; refusing terminal abort",
                file.public.lock_by_height
            );
            blockers.push(reason.clone());
            return SolDecision {
                action: SolAction::Wait { reason },
                next_phase: if file.phase == SolPhase::NoidFunded && noid_view.dual_issue.is_some() {
                    file.phase
                } else {
                    SolPhase::Created
                },
                blockers,
                warnings,
                observed_noid_closed_height: None,
            learned_secret: None,
            };
        }
        return SolDecision {
            action: SolAction::Wait {
                reason: "waiting for Alice to fund Parano1d NOID contract".into(),
            },
            next_phase: SolPhase::Created,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    // 7. NOID is funded; enforce ALL Bob LockSol safety gates!
    // CRITICAL-3: NEVER fall back to `file.public.h_create`! Require `noid_funded_at_height` on
    // the SAME `(slot_index, creation_id)` instance, and wait full 18 blocks for Parano1d finality.
    let slot_changed = match (file.noid_funded_slot, noid_view.instance_id) {
        (Some(prev), Some(curr)) => prev != curr,
        _ => false,
    };
    let Some(funded_h) = file.noid_funded_at_height.filter(|_| !slot_changed) else {
        let reason = if slot_changed {
            format!(
                "Parano1d NOID funded instance changed ({:?} -> {:?}); resetting finality timer at tip {} and waiting {} blocks",
                file.noid_funded_slot,
                noid_view.instance_id,
                noid.tip,
                params::NOID_FINALITY_DEPTH
            )
        } else {
            format!(
                "NOID funding first seen at tip {}; waiting {} blocks for Parano1d finality",
                noid.tip,
                params::NOID_FINALITY_DEPTH
            )
        };
        return SolDecision {
            action: SolAction::Wait { reason },
            next_phase: SolPhase::NoidFunded,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    };

    let min_tip = min_noid_tip(noid);
    let max_tip = max_noid_tip(noid);

    if !params::noid_final(min_tip, funded_h) {
        return SolDecision {
            action: SolAction::Wait {
                reason: format!(
                    "waiting for Parano1d NOID funding finality: tip {min_tip} < funded {} + {}",
                    funded_h,
                    params::NOID_FINALITY_DEPTH
                ),
            },
            next_phase: SolPhase::NoidFunded,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    if let Some(noid_dual) = &noid_view.dual_issue {
        blockers.push(noid_dual.clone());
    }
    if let Some(t_err) = &noid_view.tip_time_issue {
        blockers.push(t_err.clone());
    }

    let noid_abort_clean = noid_view.dual_issue.is_none() && noid_view.tip_time_issue.is_none();

    // P1-2 (`B-H4`): (I1) lock-by height check — require dual-node agreement & min_tip > lock_by_height
    // before terminal Aborted; use max_tip to block new LockSol!
    if min_tip > file.public.lock_by_height && noid_abort_clean {
        let reason = format!(
            "(I1) Parano1d tip {min_tip} exceeded lock_by_height {}; Bob cannot safely lock Solana",
            file.public.lock_by_height
        );
        blockers.push(reason.clone());
        return SolDecision {
            action: SolAction::Abort { reason },
            next_phase: SolPhase::Aborted,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    } else if max_tip > file.public.lock_by_height {
        blockers.push(format!(
            "(I1) Parano1d tip {max_tip} exceeded lock_by_height {} (waiting for dual-node agreement before aborting)",
            file.public.lock_by_height
        ));
    }

    // MEDIUM-8 & P1-2 (`B-H4`): Enforce `B_bob` window (`tip <= funded_h + NOID_FINALITY_DEPTH + gates.b_bob`).
    let bob_window_end = funded_h
        .saturating_add(params::NOID_FINALITY_DEPTH)
        .saturating_add(gates.b_bob);
    if min_tip > bob_window_end && noid_abort_clean {
        let reason = format!(
            "Parano1d tip {min_tip} exceeded Bob's lock window funded_h ({funded_h}) + NF ({}) + B_bob ({}) = {bob_window_end}; aborting",
            params::NOID_FINALITY_DEPTH,
            gates.b_bob
        );
        blockers.push(reason.clone());
        return SolDecision {
            action: SolAction::Abort { reason },
            next_phase: SolPhase::Aborted,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    } else if max_tip > bob_window_end {
        blockers.push(format!(
            "Parano1d tip {max_tip} exceeded Bob's lock window funded_h ({funded_h}) + NF ({}) + B_bob ({}) = {bob_window_end} (waiting for dual-node agreement before aborting)",
            params::NOID_FINALITY_DEPTH,
            gates.b_bob
        ));
    }

    // MEDIUM-8: Enforce client-R self-test before `LockSol` on `SolMainnet` & `SolDevnet`.
    if let Some(st_err) = sol_selftest_blocker(file, gates, noid, now_unix) {
        blockers.push(st_err);
    }

    // Public test-vector lock_addr guard
    if is_public_test_vector_lock_addr(&file.public.hashlock) {
        blockers.push("refusing public test-vector lock_addr before locking Solana".into());
    }

    // Dual-RPC F5, program pin, & immutability
    let _ = collect_common_program_and_rpc_blockers(
        gates,
        program_id,
        sol,
        expected_genesis_override,
        &mut blockers,
        &mut warnings,
    );

    // HIGH-2: Wall-clock observation freshness & chain lag check
    collect_sol_freshness_blockers(sol, now_unix, &mut blockers);

    // Live cluster rent-exemption floors (fail-closed if not queried across RPCs)
    let live_zero_rent = sol.consensus_max_zero_rent();
    let live_escrow_rent = sol.consensus_max_escrow_rent();
    if live_zero_rent.is_none() {
        blockers.push(
            "live Solana 0-byte rent-exemption minimum unknown (not queried); refusing LockSol"
                .into(),
        );
    }
    if live_escrow_rent.is_none() {
        blockers.push(
            "live Solana 228-byte escrow rent-exemption minimum unknown (not queried); refusing LockSol"
                .into(),
        );
    }

    // Native SOL receiver rent-exemption floor vs SPL fail-closed checks (`HIGH-7`)
    if is_native {
        if let Some(zero_rent) = live_zero_rent {
            match sol.consensus_min_receiver_balance() {
                Some(bal) => match bal.checked_add(file.public.sol.amount_units) {
                    None => blockers.push(
                        "Native SOL receiver post-claim balance overflowed u64; refusing LockSol"
                            .into(),
                    ),
                    Some(post_bal) if post_bal < zero_rent => blockers.push(format!(
                        "Native SOL post-claim receiver balance ({bal} + {}) is below live Solana 0-byte rent-exemption floor {zero_rent} lamports",
                        file.public.sol.amount_units
                    )),
                    Some(_) => {}
                },
                None => {
                    if file.public.sol.amount_units < zero_rent {
                        blockers.push(format!(
                            "Native SOL amount {} < {zero_rent} live rent-exemption floor and receiver balance unknown",
                            file.public.sol.amount_units
                        ));
                    }
                }
            }
        }
    } else {
        if sol.consensus_max_ata_rent().is_none() {
            blockers.push(
                "live Solana 165-byte SPL vault/ATA rent-exemption minimum unknown (not queried); refusing LockSol"
                    .into(),
            );
        }
        match &sol.primary.sender_ta_account {
            QueriedAccount::NotQueried => {
                blockers.push("SPL sender_ta was not queried; Bob cannot safely lock".into());
            }
            QueriedAccount::Absent => {
                blockers.push("SPL sender_ta account missing; Bob cannot fund vault".into());
            }
            QueriedAccount::Present(sta) => {
                if !ct_eq32(&sta.mint, mint) {
                    blockers.push("SPL sender_ta mint mismatch".into());
                }
                if !ct_eq32(&sta.owner, bob_sender) {
                    blockers.push("SPL sender_ta owner != bob_sender".into());
                }
                if sta.state != SplAccountState::Initialized {
                    blockers.push(format!(
                        "SPL sender_ta is {:?} (must be Initialized, not Frozen)",
                        sta.state
                    ));
                }
                if sta.amount < file.public.sol.amount_units {
                    blockers.push(format!(
                        "SPL sender_ta balance {} < required swap amount {}",
                        sta.amount, file.public.sol.amount_units
                    ));
                }
            }
        }
        match &sol.primary.mint_account {
            QueriedAccount::NotQueried => {
                blockers.push("SPL mint account was not queried; Bob cannot safely lock".into());
            }
            QueriedAccount::Absent => {
                blockers.push("SPL mint account missing; Bob cannot safely lock".into());
            }
            QueriedAccount::Present(m) => {
                if !m.is_initialized {
                    blockers.push("SPL mint account is not initialized".into());
                }
                if m.decimals != file.public.sol.asset.decimals() {
                    blockers.push(format!(
                        "SPL mint decimals {} != expected {}",
                        m.decimals,
                        file.public.sol.asset.decimals()
                    ));
                }
            }
        }
    }

    // Choose timelock = agreed timelock or max_block_time + W_A, verify (I1) & (I3)
    let max_block_time = sol.consensus_max_block_time();
    let timelock = file
        .public
        .sol
        .timelock
        .unwrap_or_else(|| max_block_time.saturating_add(file.public.w_a_s as i64));
    if let Err(e) = gates.check_i3(timelock, max_block_time) {
        blockers.push(e.to_string());
    }
    if let Err(e) = gates.check_i1(file.public.deadline_height, max_tip, timelock, max_block_time)
    {
        blockers.push(e.to_string());
    }

    if !blockers.is_empty() {
        return SolDecision {
            action: SolAction::Wait { reason: blockers[0].clone() },
            next_phase: SolPhase::NoidFunded,
            blockers,
            warnings,
            observed_noid_closed_height: None,
            learned_secret: None,
        };
    }

    let lock_id = compute_lock_id(
        bob_sender,
        alice_receiver,
        mint,
        file.public.sol.amount_units,
        &file.public.hashlock,
        timelock,
    );

    SolDecision {
        action: SolAction::LockSol {
            lock_id_hex: hex::encode(lock_id),
            timelock,
        },
        next_phase: SolPhase::NoidFunded,
        blockers,
        warnings,
        observed_noid_closed_height: None,
            learned_secret: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret::Secret;
    use crate::sol_params::{
        SolAsset, SolProfileName, DEVNET_GENESIS_HASH, ESCROW_RENT_LAMPORTS, MAINNET_GENESIS_HASH,
        SOLANA_RENT_EXEMPT_ZERO_BYTES, VAULT_RENT_LAMPORTS,
    };
    use crate::sol_swapfile::{SolPendingIntent, SolSwapPublic};
    use crate::solkey::pubkey_b58;
    use crate::swapfile::{ClientRSelfTest, KdfParams, Passphrase};
    use crate::watch::sol::{SolNodeSnapshot, SolProgramStatus};
    use crate::watch::{ConfirmedTx, NoidInstance, NoidInstanceStatus};
    use sol_htlc::constants::{DEVNET_USDC_MINT, ESCROW_PDA_SEED, VAULT_PDA_SEED};
    use sol_htlc::crypto::find_program_address;
    use sol_htlc::spl::{SplMintView, SplTokenAccountView};
    use sol_htlc::state::LockAccount;

    const PROG: [u8; 32] = [0x11; 32];
    const PD: [u8; 32] = [0x12; 32];
    const ALICE_SOL: [u8; 32] = [0x22; 32];
    const BOB_SOL: [u8; 32] = [0x33; 32];

    fn attach_valid_selftest(bob: &mut SolSwapFile, call_height: u64, now_unix: u64) {
        let rec = ClientRSelfTest {
            passed_at: now_unix,
            auth_version: format!("{:?}", params::auth_version_at(call_height)),
            call_height,
            proof_ms: 42,
            lock_word: hex::encode(bob.public.hashlock),
            contract_version: bob.public.contract_version.number(),
            build_id: crate::build_id(),
        };
        bob.record_client_r_selftest(rec).unwrap();
    }

    fn make_pair(
        profile: SolProfileName,
        asset: SolAsset,
        sol_amount: u64,
    ) -> (Secret, SolSwapFile, SolSwapFile) {
        let secret = Secret::from_bytes([0x5a; 32]);
        let alice_noid = htlc_harness::addr([0xaa; 32]);
        let bob_noid = htlc_harness::addr([0xbb; 32]);
        let h_create = params::TRIAL_START_HEIGHT + 5_000;
        let pass = Passphrase::new("test-passphrase-123456");
        let kdf = KdfParams::fast_for_tests();

        let public = SolSwapPublic::build_alice(
            &secret,
            profile,
            asset,
            sol_amount,
            &pubkey_b58(&PROG),
            &pubkey_b58(&ALICE_SOL),
            &pubkey_b58(&BOB_SOL),
            None,
            &alice_noid,
            &bob_noid,
            10_000_000,
            10_000,
            h_create,
        )
        .unwrap();

        let alice = SolSwapFile::new_alice(public.clone(), &secret, &pass, &kdf, 1_700_000_000).unwrap();
        let mut bob = SolSwapFile::new_bob(public, None, 1_700_000_000).unwrap();
        attach_valid_selftest(&mut bob, h_create + 21, 1_700_000_000);
        (secret, alice, bob)
    }

    fn noid_obs_single(
        tip: u64,
        amount: Option<u64>,
        confirmed_tx: Option<ConfirmedTx>,
    ) -> NoidObservation {
        let instances = match amount {
            Some(v) => vec![NoidInstanceStatus {
                instance: NoidInstance { slot_index: 0, creation_id: 1, amount_micronoid: v },
                matches_opening: Some(true),
                active_authority: None,
            }],
            None => vec![],
        };
        NoidObservation {
            observed_at: Some(1_700_000_000),
            tip_time: Some(1_700_000_000),
            tip,
            next_call_height: tip + 1,
            instances,
            confirmed_tx,
            ..Default::default()
        }
    }

    /// Dual-RPC Parano1d observation (matching primary + second node) for Devnet/Mainnet tests.
    fn noid_obs(tip: u64, amount: Option<u64>, confirmed_tx: Option<ConfirmedTx>) -> NoidObservation {
        let mut primary = noid_obs_single(tip, amount, confirmed_tx.clone());
        let second = noid_obs_single(tip, amount, confirmed_tx);
        primary.second = Some(Box::new(second));
        primary
    }

    fn base_snap(
        genesis: &str,
        slot: u64,
        block_time: i64,
        immutable: bool,
        lock: Option<ObservedSolLock>,
        receiver_balance: Option<u64>,
    ) -> SolNodeSnapshot {
        SolNodeSnapshot {
            observed_at: block_time as u64,
            genesis_hash: genesis.into(),
            slot,
            block_time,
            program_status: SolProgramStatus {
                program_id: PROG,
                program_data_address: PD,
                immutable,
                upgrade_authority: if immutable { None } else { Some([0x99; 32]) },
            },
            lock,
            vault_account: QueriedAccount::NotQueried,
            receiver_ta_account: QueriedAccount::NotQueried,
            sender_ta_account: QueriedAccount::NotQueried,
            mint_account: QueriedAccount::NotQueried,
            receiver_balance_lamports: receiver_balance,
            live_zero_rent_lamports: Some(SOLANA_RENT_EXEMPT_ZERO_BYTES),
            live_ata_rent_lamports: Some(VAULT_RENT_LAMPORTS),
            live_escrow_rent_lamports: Some(ESCROW_RENT_LAMPORTS),
        }
    }

    fn make_lock(
        mint: [u8; 32],
        amount: u64,
        lock_addr: [u8; 32],
        timelock: i64,
        status: LockStatus,
        revealed_secret: [u8; 32],
        escrow_lamports: u64,
    ) -> ObservedSolLock {
        let lock_id = compute_lock_id(&BOB_SOL, &ALICE_SOL, &mint, amount, &lock_addr, timelock);
        let (escrow_pda, escrow_bump) =
            find_program_address(&[ESCROW_PDA_SEED, &lock_id], &PROG).unwrap();
        let vault_bump = if mint == NATIVE_SOL_MINT {
            0
        } else {
            find_program_address(&[VAULT_PDA_SEED, &lock_id], &PROG).unwrap().1
        };
        let revealed_secret_valid = status == LockStatus::Claimed
            && ct_eq32(&sol_poseidon2b::addr_raw(&revealed_secret), &lock_addr);
        ObservedSolLock {
            escrow_pda,
            escrow_lamports,
            account: LockAccount {
                status,
                escrow_bump,
                vault_bump,
                lock_id,
                sender: BOB_SOL,
                receiver: ALICE_SOL,
                mint,
                lock_addr,
                amount,
                timelock,
                rent_lamports: ESCROW_RENT_LAMPORTS,
                revealed_secret,
            },
            revealed_secret_valid,
        }
    }

    #[test]
    fn happy_path_native_sol_end_to_end_including_close_sol() {
        let (secret, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        let now = t0 as u64;

        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 101, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // 1. Alice funds NOID
        let d_a1 = decide(&alice, &noid_obs(h0, None, None), &empty_sol, now);
        assert!(matches!(d_a1.action, SolAction::FundNoid { amount_micronoid: 10_000_000, .. }));

        // 2. Bob sees NOID funding -> moves to NoidFunded and waits 18 blocks for finality
        let d_b1 = decide(&bob, &noid_obs(h0 + 2, Some(10_000_000), None), &empty_sol, now);
        assert!(matches!(d_b1.action, SolAction::Wait { .. }));
        assert_eq!(d_b1.next_phase, SolPhase::NoidFunded);
        bob.phase = d_b1.next_phase;
        bob.noid_funded_at_height = Some(h0 + 2);
        bob.noid_funded_slot = Some((0, 1));

        // At +17 blocks (1 block short of finality): still Wait
        let d_b_wait = decide(&bob, &noid_obs(h0 + 19, Some(10_000_000), None), &empty_sol, now);
        assert!(matches!(d_b_wait.action, SolAction::Wait { .. }));

        // 3. At +18 blocks: NOID final -> Bob gets LockSol!
        let d_b2 = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &empty_sol, now);
        let (lock_id_hex, timelock) = match d_b2.action {
            SolAction::LockSol { lock_id_hex, timelock } => (lock_id_hex, timelock),
            other => panic!("expected LockSol, got {other:?} (blockers: {:?})", d_b2.blockers),
        };
        assert_eq!(timelock, t0 + 1_200);

        // 4. Alice sees Open Solana lock -> RevealSol with RECOMMENDED_CLAIM_COMPUTE_UNITS (700_000)
        alice.phase = SolPhase::NoidFunded;
        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );
        let open_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 110, t0 + 100, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 111, t0 + 100, true, Some(open_lock), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_a2 = decide(&alice, &noid_obs(h0 + 22, Some(10_000_000), None), &open_sol, (t0 + 100) as u64);
        assert_eq!(
            d_a2.action,
            SolAction::RevealSol {
                lock_id_hex: lock_id_hex.clone(),
                timelock,
                compute_units: 700_000,
            }
        );
        alice.phase = d_a2.next_phase;

        // 5. Alice claims on Solana -> LockAccount now stores revealed_secret!
        //    Bob extracts secret in O(1) and gets ClaimNoid!
        let claimed_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let claimed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        bob.phase = SolPhase::SolLocked;
        let d_b3 = decide(&bob, &noid_obs(h0 + 25, Some(10_000_000), None), &claimed_sol, (t0 + 200) as u64);
        assert_eq!(d_b3.action, SolAction::ClaimNoid { secret_hex_redacted: true });
        assert_eq!(d_b3.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_b3.learned_secret, Some(*secret.bytes()));

        // Verify JSON serialization NEVER leaks learned_secret!
        let json_str = serde_json::to_string(&d_b3).unwrap();
        assert!(!json_str.contains(&hex::encode(secret.bytes())));

        // 6. Bob claims NOID -> unfinalized (< 18 blocks) stays SolClaimed/Wait; at 18 blocks deep
        //    Alice is Settled/Done and Bob gets CloseSol to reclaim rent (`P1-4`)!
        bob.phase = SolPhase::SolClaimed;
        alice.phase = SolPhase::SolClaimed;
        let unfinal_noid = noid_obs(
            h0 + 30,
            None,
            Some(ConfirmedTx { txid: "aa".repeat(32), height: h0 + 28 }),
        );
        let d_b_unfinal = decide(&bob, &unfinal_noid, &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_b_unfinal.action, SolAction::Wait { .. }), "{d_b_unfinal:?}");
        assert_eq!(d_b_unfinal.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_b_unfinal.observed_noid_closed_height, Some(h0 + 28));

        let closed_noid = noid_obs(
            h0 + 28 + params::NOID_FINALITY_DEPTH,
            None,
            Some(ConfirmedTx { txid: "aa".repeat(32), height: h0 + 28 }),
        );
        let d_a3 = decide(&alice, &closed_noid, &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_a3.action, SolAction::Done { .. }), "{d_a3:?}");
        assert_eq!(d_a3.next_phase, SolPhase::Settled);

        let d_b4 = decide(&bob, &closed_noid, &claimed_sol, (t0 + 200) as u64);
        assert_eq!(d_b4.action, SolAction::CloseSol { lock_id_hex });
        assert_eq!(d_b4.next_phase, SolPhase::Settled);

        // 7. After Bob closes escrow_pda (account now null) -> Bob is Done!
        bob.phase = SolPhase::Settled;
        let closed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 130, t0 + 250, true, None, Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 130, t0 + 250, true, None, Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_b5 = decide(&bob, &closed_noid, &closed_sol, (t0 + 250) as u64);
        assert!(matches!(d_b5.action, SolAction::Done { .. }));
    }

    #[test]
    fn dual_rpc_disagreement_blocks_lock_reveal_and_refund() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        alice.phase = SolPhase::NoidFunded;

        // Slot skew > 50 blocks Bob's LockSol
        let skewed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 200, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_lock = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &skewed_sol, t0 as u64);
        assert!(matches!(d_lock.action, SolAction::Wait { .. }));
        assert!(d_lock.blockers.iter().any(|b| b.contains("slot skew")));

        // Missing second node on Devnet (single_node_ok = false) blocks Alice's RevealSol
        let timelock = t0 + 1_200;
        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );
        let single_devnet = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        let d_rev = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &single_devnet, (t0 + 100) as u64);
        assert!(matches!(d_rev.action, SolAction::Wait { .. }));
        assert!(d_rev.blockers.iter().any(|b| b.contains("second independent Solana RPC")));

        // Dual-RPC disagreement also blocks Bob's RefundSol even past timelock
        bob.phase = SolPhase::SolLocked;
        let refund_skewed = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, timelock + 10, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 200, timelock + 10, true, Some(open_lock), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_ref = decide(&bob, &noid_obs(h0 + 30, Some(10_000_000), None), &refund_skewed, (timelock + 10) as u64);
        assert!(matches!(d_ref.action, SolAction::Wait { .. }));
        assert!(d_ref.blockers.iter().any(|b| b.contains("slot skew")));
    }

    #[test]
    fn mutable_mainnet_program_is_blocked_for_lock_and_reveal() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        // Simulate a Mainnet swap file in memory to verify immutability gate explicitly
        alice.public.sol.profile = SolProfileName::SolMainnet;
        bob.public.sol.profile = SolProfileName::SolMainnet;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(bob.public.h_create);
        bob.noid_funded_slot = Some((0, 1));
        alice.phase = SolPhase::NoidFunded;
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;

        let mutable_sol = SolObservation {
            primary: base_snap(MAINNET_GENESIS_HASH, 100, t0, false, None, Some(1_000_000)),
            second: Some(base_snap(MAINNET_GENESIS_HASH, 100, t0, false, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_bob = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &mutable_sol, t0 as u64);
        assert!(matches!(d_bob.action, SolAction::Wait { .. }));
        assert!(
            d_bob.blockers.iter().any(|b| b.contains("mutable Solana program")),
            "{:?}",
            d_bob.blockers
        );

        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            t0 + 3_600,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );
        let mutable_open = SolObservation {
            primary: base_snap(MAINNET_GENESIS_HASH, 100, t0 + 100, false, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(MAINNET_GENESIS_HASH, 100, t0 + 100, false, Some(open_lock), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_alice = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &mutable_open, (t0 + 100) as u64);
        assert!(matches!(d_alice.action, SolAction::Wait { .. }));
        assert!(
            d_alice.blockers.iter().any(|b| b.contains("mutable Solana program")),
            "{:?}",
            d_alice.blockers
        );
    }

    #[test]
    fn conservative_clock_skew_attack_blocks_unsafe_reveal_and_premature_refund() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let timelock = 1_700_001_200i64;
        let cutoff = timelock - 300; // M_A = 300
        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );

        // Skew attack on Alice: primary says cutoff - 5 (looks safe!), second says cutoff + 5 (past cutoff!).
        alice.phase = SolPhase::NoidFunded;
        let alice_skew_obs = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, cutoff - 5, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 102, cutoff + 5, true, Some(open_lock.clone()), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_alice = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &alice_skew_obs, cutoff as u64);
        assert!(matches!(d_alice.action, SolAction::Wait { .. }));
        assert!(
            d_alice.blockers.iter().any(|b| b.contains("claim cutoff passed")),
            "{:?}",
            d_alice.blockers
        );

        // Skew attack on Bob: primary says timelock + 5, second says timelock - 5 -> MUST block RefundSol!
        bob.phase = SolPhase::SolLocked;
        let bob_skew_obs = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 200, timelock + 5, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 198, timelock - 5, true, Some(open_lock.clone()), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_bob_wait = decide(&bob, &noid_obs(h0 + 40, Some(10_000_000), None), &bob_skew_obs, timelock as u64);
        assert!(matches!(d_bob_wait.action, SolAction::Wait { .. }));

        // Once BOTH nodes >= timelock (min_block_time >= timelock), Bob gets RefundSol!
        let bob_ready_obs = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 205, timelock + 5, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 204, timelock, true, Some(open_lock), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_bob_ref = decide(&bob, &noid_obs(h0 + 40, Some(10_000_000), None), &bob_ready_obs, (timelock + 5) as u64);
        assert!(matches!(d_bob_ref.action, SolAction::RefundSol { .. }));
    }

    #[test]
    fn spl_frozen_vault_and_receiver_ta_block_reveal_and_not_queried_fails_closed() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Usdc, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        let open_lock = make_lock(
            DEVNET_USDC_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            ESCROW_RENT_LAMPORTS,
        );
        let escrow_pda = open_lock.escrow_pda;
        let mk_ta = |owner: [u8; 32], amount: u64, state: SplAccountState| SplTokenAccountView {
            mint: DEVNET_USDC_MINT,
            owner,
            amount,
            delegate: None,
            state,
            is_native: None,
            delegated_amount: 0,
            close_authority: None,
        };
        let mint_view = SplMintView {
            mint_authority: None,
            supply: 1_000_000_000,
            decimals: 6,
            is_initialized: true,
            freeze_authority: Some([0x77; 32]),
        };

        // 1. Frozen vault blocks Alice RevealSol + emits stablecoinIssuerFreezeRisk warning
        alice.phase = SolPhase::NoidFunded;
        let mut s_frozen_vault = base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(5_000_000));
        s_frozen_vault.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Frozen));
        s_frozen_vault.receiver_ta_account = QueriedAccount::Present(mk_ta(ALICE_SOL, 0, SplAccountState::Initialized));
        s_frozen_vault.mint_account = QueriedAccount::Present(mint_view);
        let obs_fv = SolObservation {
            primary: s_frozen_vault.clone(),
            second: Some(s_frozen_vault),
            second_error: None,
            single_node_ok: false,
        };
        let d_fv = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_fv, (t0 + 100) as u64);
        assert!(matches!(d_fv.action, SolAction::Wait { .. }));
        assert!(d_fv.blockers.iter().any(|b| b.contains("vault_pda") && b.contains("Frozen")));
        assert!(d_fv.warnings.iter().any(|w| w.contains("stablecoinIssuerFreezeRisk")));

        // 2. Frozen receiver_ta blocks Alice RevealSol
        let mut s_frozen_rta = base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(5_000_000));
        s_frozen_rta.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Initialized));
        s_frozen_rta.receiver_ta_account = QueriedAccount::Present(mk_ta(ALICE_SOL, 0, SplAccountState::Frozen));
        s_frozen_rta.mint_account = QueriedAccount::Present(mint_view);
        let obs_fr = SolObservation {
            primary: s_frozen_rta.clone(),
            second: Some(s_frozen_rta),
            second_error: None,
            single_node_ok: false,
        };
        let d_fr = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_fr, (t0 + 100) as u64);
        assert!(matches!(d_fr.action, SolAction::Wait { .. }));
        assert!(d_fr.blockers.iter().any(|b| b.contains("receiver_ta") && b.contains("Frozen")));

        // 3. HIGH-7: NotQueried receiver_ta / mint BLOCKS RevealSol, while Absent receiver_ta ALLOWS with auto-ATA warning!
        let mut s_not_q = base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(5_000_000));
        s_not_q.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Initialized));
        s_not_q.receiver_ta_account = QueriedAccount::NotQueried;
        s_not_q.mint_account = QueriedAccount::NotQueried;
        let obs_nq = SolObservation {
            primary: s_not_q.clone(),
            second: Some(s_not_q),
            second_error: None,
            single_node_ok: false,
        };
        let d_nq = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_nq, (t0 + 100) as u64);
        assert!(matches!(d_nq.action, SolAction::Wait { .. }));
        assert!(d_nq.blockers.iter().any(|b| b.contains("receiver_ta was not queried")));
        assert!(d_nq.blockers.iter().any(|b| b.contains("mint account was not queried")));

        let mut s_abs_rta = base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(5_000_000));
        s_abs_rta.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Initialized));
        s_abs_rta.receiver_ta_account = QueriedAccount::Absent;
        s_abs_rta.mint_account = QueriedAccount::Present(mint_view);
        let obs_abs = SolObservation {
            primary: s_abs_rta.clone(),
            second: Some(s_abs_rta),
            second_error: None,
            single_node_ok: false,
        };
        let d_abs = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_abs, (t0 + 100) as u64);
        assert!(matches!(d_abs.action, SolAction::RevealSol { compute_units: 700_000, .. }));
        assert!(d_abs.warnings.iter().any(|w| w.contains("auto-create ATA")));

        // 4. Healthy vault + receiver_ta + mint allows Alice RevealSol
        let mut s_ok = base_snap(DEVNET_GENESIS_HASH, 100, t0 + 100, true, Some(open_lock.clone()), Some(5_000_000));
        s_ok.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Initialized));
        s_ok.receiver_ta_account = QueriedAccount::Present(mk_ta(ALICE_SOL, 0, SplAccountState::Initialized));
        s_ok.mint_account = QueriedAccount::Present(mint_view);
        let obs_ok = SolObservation {
            primary: s_ok.clone(),
            second: Some(s_ok),
            second_error: None,
            single_node_ok: false,
        };
        let d_ok = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_ok, (t0 + 100) as u64);
        assert!(matches!(d_ok.action, SolAction::RevealSol { compute_units: 700_000, .. }));

        // 5. Frozen sender_ta & NotQueried mint block Bob LockSol
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        let mut s_frozen_sta = base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(5_000_000));
        s_frozen_sta.sender_ta_account = QueriedAccount::Present(mk_ta(BOB_SOL, 5_000_000, SplAccountState::Frozen));
        let obs_fs = SolObservation {
            primary: s_frozen_sta.clone(),
            second: Some(s_frozen_sta),
            second_error: None,
            single_node_ok: false,
        };
        let d_fs = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &obs_fs, t0 as u64);
        assert!(matches!(d_fs.action, SolAction::Wait { .. }));
        assert!(d_fs.blockers.iter().any(|b| b.contains("sender_ta") && b.contains("Frozen")));
        assert!(d_fs.blockers.iter().any(|b| b.contains("mint account was not queried")));

        // 6. HIGH-7: SPL RefundSol fails closed when vault/sender_ta/mint are NotQueried or wrong owner/amount
        bob.phase = SolPhase::SolLocked;
        let s_ref_nq = base_snap(DEVNET_GENESIS_HASH, 200, timelock + 10, true, Some(open_lock.clone()), Some(5_000_000));
        let obs_ref_nq = SolObservation {
            primary: s_ref_nq.clone(),
            second: Some(s_ref_nq),
            second_error: None,
            single_node_ok: false,
        };
        let d_ref_nq = decide(&bob, &noid_obs(h0 + 30, Some(10_000_000), None), &obs_ref_nq, (timelock + 10) as u64);
        assert!(matches!(d_ref_nq.action, SolAction::Wait { .. }));
        assert!(d_ref_nq.blockers.iter().any(|b| b.contains("vault_pda was not queried")));
        assert!(d_ref_nq.blockers.iter().any(|b| b.contains("sender_ta was not queried")));

        let mut s_ref_ok = base_snap(DEVNET_GENESIS_HASH, 200, timelock + 10, true, Some(open_lock), Some(5_000_000));
        s_ref_ok.vault_account = QueriedAccount::Present(mk_ta(escrow_pda, 5_000_000, SplAccountState::Initialized));
        s_ref_ok.sender_ta_account = QueriedAccount::Present(mk_ta(BOB_SOL, 0, SplAccountState::Initialized));
        s_ref_ok.mint_account = QueriedAccount::Present(mint_view);
        let obs_ref_ok = SolObservation {
            primary: s_ref_ok.clone(),
            second: Some(s_ref_ok),
            second_error: None,
            single_node_ok: false,
        };
        let d_ref_ok = decide(&bob, &noid_obs(h0 + 30, Some(10_000_000), None), &obs_ref_ok, (timelock + 10) as u64);
        assert!(matches!(d_ref_ok.action, SolAction::RefundSol { .. }));
    }

    #[test]
    fn native_sol_rent_exemption_and_escrow_solvency_blockers() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 500_000); // < 890,880!
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;

        // 1. Bob blocked when receiver has 0 lamports and amount < 890,880
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        let obs_zero = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(0)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_bob = decide(&bob, &noid_obs_single(h0 + 20, Some(10_000_000), None), &obs_zero, t0 as u64);
        assert!(matches!(d_bob.action, SolAction::Wait { .. }));
        assert!(d_bob.blockers.iter().any(|b| b.contains("890880") || b.contains("rent-exemption")));

        // 2. Alice blocked before reveal when escrow_lamports < amount + rent OR receiver_balance + amount < 890,880
        alice.phase = SolPhase::NoidFunded;
        let underfunded_lock = make_lock(
            NATIVE_SOL_MINT,
            500_000,
            alice.public.hashlock,
            t0 + 600,
            LockStatus::Open,
            [0; 32],
            500_000 + ESCROW_RENT_LAMPORTS - 1, // 1 lamport short!
        );
        let obs_under = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0 + 10, true, Some(underfunded_lock), Some(0)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_alice = decide(&alice, &noid_obs_single(h0 + 20, Some(10_000_000), None), &obs_under, (t0 + 10) as u64);
        assert!(matches!(d_alice.action, SolAction::Wait { .. }));
        assert!(d_alice.blockers.iter().any(|b| b.contains("escrow_pda lamports")));
        assert!(d_alice.blockers.iter().any(|b| b.contains("rent-exemption")));

        // 3. SIMD-0437 (built on SIMD-0194) Step 3 rent-reduced cluster
        //    (`lamports_per_byte = 2,575`: 0B=329,600, 165B=754,475, 228B=916,700):
        //    - Bob LockSol MUST succeed for 0-balance receiver with 500,000 >= 329,600!
        //    - Alice RevealSol MUST succeed when escrow_lamports == amount + 916,700 (even with 0-balance receiver)!
        //    - rent_lamports == 0 MUST fail closed!
        //    - Rent increase (live_escrow_rent = 2,477,760 > lock.rent_lamports = 916,700) MUST fail closed BEFORE RevealSol!
        //    - Missing live_*_rent_lamports (None) MUST fail closed on RevealSol and LockSol!
        //    - Dual-RPC epoch-boundary disagreement (primary = 916,700, second = 2,477,760) uses conservative max (2,477,760)!
        let mut simd_snap_lock = base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(0));
        simd_snap_lock.live_zero_rent_lamports = Some(329_600);
        simd_snap_lock.live_ata_rent_lamports = Some(754_475);
        simd_snap_lock.live_escrow_rent_lamports = Some(916_700);
        let obs_simd_bob = SolObservation {
            primary: simd_snap_lock,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_bob_simd = decide(
            &bob,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_simd_bob,
            t0 as u64,
        );
        assert!(
            matches!(d_bob_simd.action, SolAction::LockSol { .. }),
            "expected Bob LockSol to succeed on SIMD-0437 0B=329,600 with 500,000 payout to 0-balance receiver, got {:?}",
            d_bob_simd
        );

        let mut simd_lock = make_lock(
            NATIVE_SOL_MINT,
            500_000,
            alice.public.hashlock,
            t0 + 600,
            LockStatus::Open,
            [0; 32],
            500_000 + 916_700,
        );
        simd_lock.account.rent_lamports = 916_700;
        let mut simd_snap = base_snap(
            DEVNET_GENESIS_HASH,
            100,
            t0 + 10,
            true,
            Some(simd_lock.clone()),
            Some(0),
        );
        simd_snap.live_zero_rent_lamports = Some(329_600);
        simd_snap.live_ata_rent_lamports = Some(754_475);
        simd_snap.live_escrow_rent_lamports = Some(916_700);
        let obs_simd = SolObservation {
            primary: simd_snap.clone(),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_simd = decide(
            &alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_simd,
            (t0 + 10) as u64,
        );
        assert!(
            matches!(d_simd.action, SolAction::RevealSol { .. }),
            "expected RevealSol on SIMD-0437 (built on SIMD-0194) reduced-rent escrow, got {:?}",
            d_simd
        );

        // 3b. rent_lamports == 0 fails closed BEFORE RevealSol
        let mut zero_rent_lock = simd_lock.clone();
        zero_rent_lock.account.rent_lamports = 0;
        let mut zero_rent_snap = simd_snap.clone();
        zero_rent_snap.lock = Some(zero_rent_lock);
        let obs_zero_rent = SolObservation {
            primary: zero_rent_snap,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_zero = decide(
            &alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_zero_rent,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_zero.action, SolAction::Wait { .. }));
        assert!(d_zero.blockers.iter().any(|b| b.contains("zero rent_lamports")));

        // 3c. Rent increase (live_escrow_rent = 2,477,760 > lock.rent_lamports = 916,700)
        //     with escrow_lamports == amount + 916,700 MUST fail closed BEFORE RevealSol!
        let mut increased_rent_snap = simd_snap.clone();
        increased_rent_snap.live_escrow_rent_lamports = Some(ESCROW_RENT_LAMPORTS);
        let obs_inc = SolObservation {
            primary: increased_rent_snap,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_inc = decide(
            &alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_inc,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_inc.action, SolAction::Wait { .. }), "{d_inc:?}");
        assert!(
            d_inc.blockers.iter().any(|b| b.contains("escrow_pda lamports") && b.contains("live_escrow_rent=2477760")),
            "{:?}",
            d_inc.blockers
        );

        // 3d. Missing live_escrow_rent_lamports / live_zero_rent_lamports (`None`) fails closed!
        let mut missing_escrow_rent = simd_snap.clone();
        missing_escrow_rent.live_escrow_rent_lamports = None;
        let obs_missing_escrow = SolObservation {
            primary: missing_escrow_rent,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_miss_esc = decide(
            &alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_missing_escrow,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_miss_esc.action, SolAction::Wait { .. }));
        assert!(
            d_miss_esc
                .blockers
                .iter()
                .any(|b| b.contains("228-byte escrow rent-exemption minimum unknown")),
            "{:?}",
            d_miss_esc.blockers
        );

        let mut missing_zero_rent_bob = base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(10_000_000));
        missing_zero_rent_bob.live_zero_rent_lamports = None;
        let obs_miss_bob = SolObservation {
            primary: missing_zero_rent_bob,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_miss_bob = decide(
            &bob,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_miss_bob,
            t0 as u64,
        );
        assert!(matches!(d_miss_bob.action, SolAction::Wait { .. }));
        assert!(
            d_miss_bob
                .blockers
                .iter()
                .any(|b| b.contains("0-byte rent-exemption minimum unknown")),
            "{:?}",
            d_miss_bob.blockers
        );

        // 3e. Dual-RPC epoch-boundary disagreement: primary=SIMD-0437 (916,700), second=legacy (2,477,760).
        //     Conservative `max` (2,477,760) MUST dominate and refuse escrow funded only to 916,700!
        let mut epoch_second = simd_snap.clone();
        epoch_second.live_zero_rent_lamports = Some(SOLANA_RENT_EXEMPT_ZERO_BYTES);
        epoch_second.live_ata_rent_lamports = Some(VAULT_RENT_LAMPORTS);
        epoch_second.live_escrow_rent_lamports = Some(ESCROW_RENT_LAMPORTS);
        let obs_epoch_split = SolObservation {
            primary: simd_snap.clone(),
            second: Some(epoch_second.clone()),
            second_error: None,
            single_node_ok: false,
        };
        let d_epoch = decide(
            &alice,
            &noid_obs(h0 + 20, Some(10_000_000), None),
            &obs_epoch_split,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_epoch.action, SolAction::Wait { .. }), "{d_epoch:?}");
        assert!(
            d_epoch.blockers.iter().any(|b| b.contains("live_escrow_rent=2477760")),
            "{:?}",
            d_epoch.blockers
        );
        // Once escrow_lamports covers amount + max(916,700, 2,477,760) AND receiver meets max 0B rent (890,880), RevealSol succeeds!
        let mut topped_lock = simd_lock.clone();
        topped_lock.escrow_lamports = 500_000 + ESCROW_RENT_LAMPORTS;
        let mut p_ok = simd_snap.clone();
        p_ok.lock = Some(topped_lock.clone());
        p_ok.receiver_balance_lamports = Some(500_000); // 500k + 500k = 1,000,000 >= 890,880
        let mut s_ok = epoch_second;
        s_ok.lock = Some(topped_lock);
        s_ok.receiver_balance_lamports = Some(500_000);
        let obs_epoch_ok = SolObservation {
            primary: p_ok,
            second: Some(s_ok),
            second_error: None,
            single_node_ok: false,
        };
        let d_epoch_ok = decide(
            &alice,
            &noid_obs(h0 + 20, Some(10_000_000), None),
            &obs_epoch_ok,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_epoch_ok.action, SolAction::RevealSol { .. }), "{d_epoch_ok:?}");

        // 3f. LOW-1: u64 overflow in `amount.checked_add(required_rent)` fails closed BEFORE RevealSol!
        let mut overflow_alice = alice.clone();
        overflow_alice.public.sol.amount_units = u64::MAX;
        let mut overflow_lock = make_lock(
            NATIVE_SOL_MINT,
            u64::MAX,
            overflow_alice.public.hashlock,
            t0 + 600,
            LockStatus::Open,
            [0; 32],
            u64::MAX,
        );
        overflow_lock.account.rent_lamports = 916_700;
        let mut ov_snap = simd_snap;
        ov_snap.lock = Some(overflow_lock);
        ov_snap.receiver_balance_lamports = Some(10_000_000);
        let obs_ov = SolObservation {
            primary: ov_snap,
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_ov = decide(
            &overflow_alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &obs_ov,
            (t0 + 10) as u64,
        );
        assert!(matches!(d_ov.action, SolAction::Wait { .. }), "{d_ov:?}");
        assert!(
            d_ov.blockers.iter().any(|b| b.contains("overflowed u64")),
            "{:?}",
            d_ov.blockers
        );

        // 3g. SPL absent receiver_ta formats live SIMD-0437 ATA rent (754,475) and fails closed if live_ata_rent is None!
        let (_, mut spl_alice, _) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Usdc, 5_000_000);
        spl_alice.phase = SolPhase::NoidFunded;
        let spl_lock = make_lock(
            DEVNET_USDC_MINT,
            5_000_000,
            spl_alice.public.hashlock,
            t0 + 600,
            LockStatus::Open,
            [0; 32],
            916_700,
        );
        let mut spl_snap = base_snap(
            DEVNET_GENESIS_HASH,
            100,
            t0 + 10,
            true,
            Some(spl_lock.clone()),
            Some(5_000_000),
        );
        spl_snap.live_zero_rent_lamports = Some(329_600);
        spl_snap.live_ata_rent_lamports = Some(754_475);
        spl_snap.live_escrow_rent_lamports = Some(916_700);
        spl_snap.vault_account = QueriedAccount::Present(SplTokenAccountView {
            mint: DEVNET_USDC_MINT,
            owner: spl_lock.escrow_pda,
            amount: 5_000_000,
            delegate: None,
            state: SplAccountState::Initialized,
            is_native: None,
            delegated_amount: 0,
            close_authority: None,
        });
        spl_snap.receiver_ta_account = QueriedAccount::Absent;
        spl_snap.mint_account = QueriedAccount::Present(SplMintView {
            mint_authority: None,
            supply: 1_000_000_000,
            decimals: 6,
            is_initialized: true,
            freeze_authority: None,
        });
        let d_spl_ok = decide(
            &spl_alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &SolObservation {
                primary: spl_snap.clone(),
                second: None,
                second_error: None,
                single_node_ok: true,
            },
            (t0 + 10) as u64,
        );
        assert!(matches!(d_spl_ok.action, SolAction::RevealSol { .. }), "{d_spl_ok:?}");
        assert!(
            d_spl_ok
                .warnings
                .iter()
                .any(|w| w.contains("754475 lamports rent")),
            "{:?}",
            d_spl_ok.warnings
        );

        let mut spl_snap_no_ata_rent = spl_snap;
        spl_snap_no_ata_rent.live_ata_rent_lamports = None;
        let d_spl_no_rent = decide(
            &spl_alice,
            &noid_obs_single(h0 + 20, Some(10_000_000), None),
            &SolObservation {
                primary: spl_snap_no_ata_rent,
                second: None,
                second_error: None,
                single_node_ok: true,
            },
            (t0 + 10) as u64,
        );
        assert!(matches!(d_spl_no_rent.action, SolAction::Wait { .. }));
        assert!(
            d_spl_no_rent
                .blockers
                .iter()
                .any(|b| b.contains("165-byte SPL ATA rent-exemption minimum unknown")),
            "{:?}",
            d_spl_no_rent.blockers
        );
    }

    #[test]
    fn alice_refund_noid_bob_close_after_refund_and_lost_detection() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 5_000_000);
        let d = alice.public.deadline_height;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 600;

        // 1. Alice RefundNoid at tip >= deadline when NOID still open
        alice.phase = SolPhase::NoidFunded;
        alice.noid_funded_final = true;
        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0 + 700, true, None, Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let d_ref_noid = decide(&alice, &noid_obs_single(d, Some(10_000_000), None), &empty_sol, (t0 + 700) as u64);
        assert_eq!(d_ref_noid.action, SolAction::RefundNoid);

        // 2. Bob CloseSol after Solana Refunded tombstone still on-chain
        let refunded_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Refunded,
            [0; 32],
            ESCROW_RENT_LAMPORTS,
        );
        let refunded_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 150, timelock + 50, true, Some(refunded_lock.clone()), Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        bob.phase = SolPhase::SolLocked;
        let d_bob_close = decide(&bob, &noid_obs_single(d + 5, None, None), &refunded_sol, (timelock + 50) as u64);
        assert_eq!(
            d_bob_close.action,
            SolAction::CloseSol { lock_id_hex: hex::encode(refunded_lock.account.lock_id) }
        );
        assert_eq!(d_bob_close.next_phase, SolPhase::Refunded);

        // 3. Lost detection: Alice had pending reveal_sol, Bob refunded Solana, NOID closed before deadline!
        alice.phase = SolPhase::SolLocked;
        alice
            .set_pending_intent(SolPendingIntent {
                kind: "reveal_sol".into(),
                lock_id_hex: hex::encode(refunded_lock.account.lock_id),
                escrow_pda: pubkey_b58(&refunded_lock.escrow_pda),
                timelock,
                created_at: t0 as u64 + 500,
                tx_signature: None,
            })
            .unwrap();
        let mut closed_by_bob = noid_obs_single(
            d - 10 + params::NOID_FINALITY_DEPTH,
            None,
            Some(ConfirmedTx { txid: "cc".repeat(32), height: d - 10 }),
        );
        closed_by_bob.tip_time = Some((timelock + 50) as u64);
        let d_lost = decide(&alice, &closed_by_bob, &refunded_sol, (timelock + 50) as u64);
        assert!(matches!(d_lost.action, SolAction::Lost { .. }), "{d_lost:?}");
        assert_eq!(d_lost.next_phase, SolPhase::Lost);
    }

    #[test]
    fn bob_extracts_secret_from_second_rpc_and_rejects_corrupt_claimed_secret() {
        let (secret, _alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Usdc, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        bob.phase = SolPhase::SolLocked;

        let open_lock = make_lock(
            DEVNET_USDC_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            ESCROW_RENT_LAMPORTS,
        );
        let claimed_lock = make_lock(
            DEVNET_USDC_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );

        // Primary lags behind (Open), second RPC already sees Claimed with verified secret:
        // Bob MUST immediately learn secret and get ClaimNoid!
        let split_obs = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(open_lock), Some(5_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 122, t0 + 201, true, Some(claimed_lock), Some(5_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d = decide(&bob, &noid_obs(h0 + 25, Some(10_000_000), None), &split_obs, (t0 + 201) as u64);
        assert_eq!(d.action, SolAction::ClaimNoid { secret_hex_redacted: true });
        assert_eq!(d.learned_secret, Some(*secret.bytes()));

        // Corrupt Claimed lock (revealed_secret does NOT hash to lock_addr): fail closed!
        let mut corrupt = make_lock(
            DEVNET_USDC_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            [0xfe; 32],
            ESCROW_RENT_LAMPORTS,
        );
        corrupt.revealed_secret_valid = false;
        let corrupt_obs = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(corrupt.clone()), Some(5_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(corrupt), Some(5_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_bad = decide(&bob, &noid_obs(h0 + 25, Some(10_000_000), None), &corrupt_obs, (t0 + 200) as u64);
        assert!(matches!(d_bad.action, SolAction::Wait { .. }));
        assert_eq!(d_bad.learned_secret, None);
        assert!(d_bad.blockers.iter().any(|b| b.contains("Poseidon2b")));
    }

    #[test]
    fn bob_aborts_past_lock_by_height_and_respects_pending_lock_intent() {
        let (_, _, mut bob) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let lock_by = bob.public.lock_by_height;
        let t0 = 1_700_000_000i64;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));

        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };

        // 1. Tip > lock_by_height -> Bob aborts rather than violating (I1)
        let d_late = decide(&bob, &noid_obs_single(lock_by + 1, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_late.action, SolAction::Abort { .. }));
        assert_eq!(d_late.next_phase, SolPhase::Aborted);

        // 2. Pending lock_sol intent prevents duplicate LockSol
        let tl = t0 + 600;
        let lid = compute_lock_id(&BOB_SOL, &ALICE_SOL, &NATIVE_SOL_MINT, 5_000_000, &bob.public.hashlock, tl);
        let (pda, _) = find_program_address(&[ESCROW_PDA_SEED, &lid], &PROG).unwrap();
        bob.set_pending_intent(SolPendingIntent {
            kind: "lock_sol".into(),
            lock_id_hex: hex::encode(lid),
            escrow_pda: pubkey_b58(&pda),
            timelock: tl,
            created_at: t0 as u64,
            tx_signature: None,
        })
        .unwrap();
        let d_dup = decide(&bob, &noid_obs_single(h0 + 20, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_dup.action, SolAction::Wait { .. }));
    }

    // ------------------------------------------------------------------ Audit Regression Tests

    #[test]
    fn critical_1_bob_never_falls_through_or_drops_learned_secret_on_ambiguous_or_truncated_noid() {
        let (secret, _alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        bob.phase = SolPhase::SolLocked;

        let claimed_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let claimed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // Case A: Ambiguous NOID view (2 matching instances!) past lock_by_height
        let mut ambig = noid_obs(bob.public.lock_by_height + 10, Some(10_000_000), None);
        ambig.instances.push(NoidInstanceStatus {
            instance: NoidInstance { slot_index: 1, creation_id: 2, amount_micronoid: 10_000_000 },
            matches_opening: Some(true),
            active_authority: None,
        });
        let d_amb = decide(&bob, &ambig, &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_amb.action, SolAction::Wait { .. }), "{d_amb:?}");
        assert_eq!(d_amb.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_amb.learned_secret, Some(*secret.bytes()));

        // Case B: Truncated NOID view with 0 listed instances
        let mut trunc = noid_obs(h0 + 25, None, None);
        trunc.instances_truncated = true;
        let d_trunc = decide(&bob, &trunc, &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_trunc.action, SolAction::Wait { .. }), "{d_trunc:?}");
        assert_eq!(d_trunc.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_trunc.learned_secret, Some(*secret.bytes()));
    }

    #[test]
    fn critical_2_bob_unconditionally_refuses_double_lock_and_phase_regression() {
        let (_, _, mut bob) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let noid = noid_obs_single(h0 + 20, Some(10_000_000), None);

        // 1. phase == SolLocked with sol.lock == None -> MUST Wait & preserve SolLocked!
        bob.phase = SolPhase::SolLocked;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        let d1 = decide(&bob, &noid, &empty_sol, t0 as u64);
        assert!(matches!(d1.action, SolAction::Wait { .. }));
        assert_eq!(d1.next_phase, SolPhase::SolLocked);

        // 2. phase == NoidFunded with observed_lock_id / observed_escrow_pda / observed_timelock -> MUST refuse LockSol!
        bob.phase = SolPhase::NoidFunded;
        bob.observed_lock_id = Some("aa".repeat(32));
        let d2 = decide(&bob, &noid, &empty_sol, t0 as u64);
        assert!(matches!(d2.action, SolAction::Wait { .. }));
        bob.observed_lock_id = None;
        bob.observed_timelock = Some(t0 + 600);
        let d3 = decide(&bob, &noid, &empty_sol, t0 as u64);
        assert!(matches!(d3.action, SolAction::Wait { .. }));
        bob.observed_timelock = None;
        bob.observed_escrow_pda = Some(pubkey_b58(&[0x44; 32]));
        let d4 = decide(&bob, &noid, &empty_sol, t0 as u64);
        assert!(matches!(d4.action, SolAction::Wait { .. }));
    }

    #[test]
    fn critical_3_no_h_create_finality_fallback_and_slot_change_resets_18_block_timer() {
        let (_, _, mut bob) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };

        // 1. Even if phase is NoidFunded and tip >= h_create + 18, missing noid_funded_at_height MUST Wait!
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = None;
        let d_missing = decide(&bob, &noid_obs_single(h0 + 25, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_missing.action, SolAction::Wait { .. }));
        assert_eq!(d_missing.next_phase, SolPhase::NoidFunded);

        // 2. Reorg replaced (slot 0, cid 1) with (slot 0, cid 2): MUST reset 18-block finality timer!
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        let mut reorged_noid = noid_obs_single(h0 + 20, Some(10_000_000), None);
        reorged_noid.instances[0].instance.creation_id = 2;
        let d_reorg = decide(&bob, &reorged_noid, &empty_sol, t0 as u64);
        assert!(matches!(d_reorg.action, SolAction::Wait { .. }));
        assert_eq!(d_reorg.next_phase, SolPhase::NoidFunded);
    }

    #[test]
    fn critical_4_alice_reorg_returns_to_created_and_closed_settled_escrow_is_settled_not_lost() {
        let (_, mut alice, _) =
            make_pair(SolProfileName::SolRehearsal, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: true,
        };

        // 1. Unfinalized NoidFunded disappears (1-block reorg) -> Alice transitions to Created (`FundNoid`), NEVER Lost!
        alice.phase = SolPhase::NoidFunded;
        alice.noid_funded_at_height = Some(h0 + 1);
        alice.noid_funded_final = false;
        let d_reorg = decide(&alice, &noid_obs_single(h0 + 2, None, None), &empty_sol, t0 as u64);
        assert!(matches!(d_reorg.action, SolAction::FundNoid { .. }), "{d_reorg:?}");
        assert_eq!(d_reorg.next_phase, SolPhase::Created);

        // 2. Alice already in SolClaimed, Bob claimed NOID AND already called Close on Solana (`sol_lock == None`):
        //    MUST transition to Settled (`Done`), NEVER Lost!
        alice.phase = SolPhase::SolClaimed;
        alice.noid_funded_final = true;
        let closed_noid = noid_obs_single(
            h0 + 28 + params::NOID_FINALITY_DEPTH,
            None,
            Some(ConfirmedTx { txid: "bb".repeat(32), height: h0 + 28 }),
        );
        let d_settled = decide(&alice, &closed_noid, &empty_sol, t0 as u64);
        assert!(matches!(d_settled.action, SolAction::Done { .. }), "{d_settled:?}");
        assert_eq!(d_settled.next_phase, SolPhase::Settled);
    }

    #[test]
    fn high_2_staleness_chain_lag_effective_max_time_and_noid_dual_truncation_guards() {
        let (_, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));
        alice.phase = SolPhase::NoidFunded;

        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );

        // 1. Stale Solana observation (> 120s) blocks LockSol & RevealSol
        let stale_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 100, t0, true, Some(open_lock.clone()), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_stale_rev = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &stale_sol, (t0 + 121) as u64);
        assert!(matches!(d_stale_rev.action, SolAction::Wait { .. }));
        assert!(d_stale_rev.blockers.iter().any(|b| b.contains("stale")));

        // 2. Chain lag (> 180s behind wall clock) blocks RevealSol even if observed_at is fresh!
        let mut lag_snap = base_snap(DEVNET_GENESIS_HASH, 100, t0, true, Some(open_lock.clone()), Some(1_000_000));
        lag_snap.observed_at = (t0 + 200) as u64;
        let lag_sol = SolObservation {
            primary: lag_snap.clone(),
            second: Some(lag_snap),
            second_error: None,
            single_node_ok: false,
        };
        let d_lag = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &lag_sol, (t0 + 200) as u64);
        assert!(matches!(d_lag.action, SolAction::Wait { .. }));
        assert!(d_lag.blockers.iter().any(|b| b.contains("lags wall clock")));

        // 3. Alice (I2) uses effective_max_time = max(now_unix, consensus_max_block_time):
        //    block_time is before cutoff, but local wall clock now_unix is past cutoff (within 180s lag)!
        let cutoff = timelock - 300;
        let mut wall_past_snap = base_snap(DEVNET_GENESIS_HASH, 100, cutoff - 10, true, Some(open_lock), Some(1_000_000));
        wall_past_snap.observed_at = (cutoff + 5) as u64;
        let wall_past_sol = SolObservation {
            primary: wall_past_snap.clone(),
            second: Some(wall_past_snap),
            second_error: None,
            single_node_ok: false,
        };
        let d_cutoff = decide(&alice, &noid_obs(h0 + 20, Some(10_000_000), None), &wall_past_sol, (cutoff + 5) as u64);
        assert!(matches!(d_cutoff.action, SolAction::Wait { .. }));
        assert!(d_cutoff.blockers.iter().any(|b| b.contains("claim cutoff passed")));

        // 4. NOID single-node without single_node_ok / second_error / stale tip_time / truncated blocks Bob LockSol!
        let fresh_empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_no_noid2 = decide(&bob, &noid_obs_single(h0 + 20, Some(10_000_000), None), &fresh_empty_sol, t0 as u64);
        assert!(matches!(d_no_noid2.action, SolAction::Wait { .. }));
        assert!(d_no_noid2.blockers.iter().any(|b| b.contains("second independent Parano1d RPC")));

        let mut stale_noid = noid_obs(h0 + 20, Some(10_000_000), None);
        stale_noid.tip_time = Some((t0 - 400) as u64);
        let d_stale_noid = decide(&bob, &stale_noid, &fresh_empty_sol, t0 as u64);
        assert!(matches!(d_stale_noid.action, SolAction::Wait { .. }));
        assert!(d_stale_noid.blockers.iter().any(|b| b.contains("tip header time trails")));

        let mut trunc_noid = noid_obs(h0 + 20, Some(10_000_000), None);
        trunc_noid.instances_truncated = true;
        let d_trunc_noid = decide(&bob, &trunc_noid, &fresh_empty_sol, t0 as u64);
        assert!(matches!(d_trunc_noid.action, SolAction::Wait { .. }));
        assert!(d_trunc_noid.blockers.iter().any(|b| b.contains("truncated")));
    }

    #[test]
    fn high_3_alice_rejects_spoofed_claimed_without_valid_secret_and_requires_dual_rpc_for_settled() {
        let (secret, mut alice, _) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = alice.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        alice.phase = SolPhase::SolLocked;

        // 1. Spoofed primary RPC returns Claimed with wrong secret -> MUST fail closed to Wait (never SolClaimed!)
        let mut fake_claimed = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Claimed,
            [0xfe; 32],
            ESCROW_RENT_LAMPORTS,
        );
        fake_claimed.revealed_secret_valid = false;
        let fake_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 100, true, Some(fake_claimed.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 100, true, Some(fake_claimed), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_fake = decide(&alice, &noid_obs(h0 + 25, Some(10_000_000), None), &fake_sol, (t0 + 100) as u64);
        assert!(matches!(d_fake.action, SolAction::Wait { .. }));
        assert_eq!(d_fake.next_phase, SolPhase::SolLocked);

        // 2. Valid Claimed secret on primary, NOID closed, but missing second Solana RPC -> SolClaimed Wait, NOT Settled!
        let real_claimed = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            alice.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let single_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 100, true, Some(real_claimed), Some(6_000_000)),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        let closed_noid = noid_obs(h0 + 30, None, Some(ConfirmedTx { txid: "aa".repeat(32), height: h0 + 28 }));
        let d_single = decide(&alice, &closed_noid, &single_sol, (t0 + 100) as u64);
        assert!(matches!(d_single.action, SolAction::Wait { .. }));
        assert_eq!(d_single.next_phase, SolPhase::SolClaimed);
    }

    #[test]
    fn high_5_and_high_6_unknown_closer_at_deadline_and_terminal_settled_guards() {
        let (secret, _alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let d = bob.public.deadline_height;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        bob.phase = SolPhase::SolClaimed;

        let claimed_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let claimed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // HIGH-5: NOID closed at tip >= deadline with confirmed_tx = None -> unknown closer!
        // Bob MUST NOT transition to Settled; MUST Wait with --closed-by TXID warning and keep learned_secret!
        let unknown_closed_noid = noid_obs(d + 5, None, None);
        let d_unk = decide(&bob, &unknown_closed_noid, &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_unk.action, SolAction::Wait { .. }));
        assert_eq!(d_unk.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_unk.learned_secret, Some(*secret.bytes()));
        assert!(d_unk.warnings.iter().any(|w| w.contains("--closed-by")));

        // HIGH-6: Terminal Settled file observing an unexpected Open lock MUST NOT fall through to SolLocked!
        bob.phase = SolPhase::Settled;
        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );
        let open_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(open_lock.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(open_lock), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_term = decide(&bob, &unknown_closed_noid, &open_sol, (t0 + 200) as u64);
        assert!(matches!(d_term.action, SolAction::Wait { .. }));
        assert_eq!(d_term.next_phase, SolPhase::Settled);
    }

    #[test]
    fn medium_8_selftest_b_bob_and_t6_rotation_guard_enforced() {
        let (secret, _alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0);
        bob.noid_funded_slot = Some((0, 1));

        let empty_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // 1. Missing client_r_selftest blocks Bob LockSol on SolDevnet!
        bob.clear_client_r_selftest();
        let d_no_st = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_no_st.action, SolAction::Wait { .. }));
        assert!(d_no_st.blockers.iter().any(|b| b.contains("self-test")));

        // Wrong build_id blocks LockSol!
        attach_valid_selftest(&mut bob, h0 + 21, t0 as u64);
        bob.client_r_selftest.as_mut().unwrap().build_id = "swap-cli 0.0.0+foreign".into();
        let d_bad_build = decide(&bob, &noid_obs(h0 + 20, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_bad_build.action, SolAction::Wait { .. }));
        assert!(d_bad_build.blockers.iter().any(|b| b.contains("another build")));

        // 2. B_bob window exceeded (tip > funded_h + 18 + b_bob = h0 + 38, while still <= lock_by = h0 + 51!) -> Abort!
        attach_valid_selftest(&mut bob, h0 + 40, t0 as u64);
        let d_bbob = decide(&bob, &noid_obs(h0 + 39, Some(10_000_000), None), &empty_sol, t0 as u64);
        assert!(matches!(d_bbob.action, SolAction::Abort { .. }));
        assert_eq!(d_bbob.next_phase, SolPhase::Aborted);
        assert!(d_bbob.blockers.iter().any(|b| b.contains("B_bob")));

        // 3. T6 rotation guard waits across epoch boundary on Bob ClaimNoid while preserving learned_secret!
        bob.phase = SolPhase::SolLocked;
        let timelock = t0 + 1_200;
        let claimed_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let claimed_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock.clone()), Some(6_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(claimed_lock), Some(6_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        // Find a tip inside [h0, deadline - 25] whose next_call_height = tip + 1 hits the 4-block rotation guard!
        let mut rot_tip = None;
        for cand in h0..(bob.public.deadline_height - 25) {
            if matches!(
                bob.public.sol.profile.gates().rotation_guard(cand + 1),
                RotationGuard::WaitForBoundary { .. }
            ) {
                rot_tip = Some(cand);
                break;
            }
        }
        let rot_tip = rot_tip.expect("epoch boundary inside swap window");
        let d_rot = decide(&bob, &noid_obs(rot_tip, Some(10_000_000), None), &claimed_sol, (t0 + 200) as u64);
        assert!(matches!(d_rot.action, SolAction::Wait { .. }), "{d_rot:?}");
        assert_eq!(d_rot.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_rot.learned_secret, Some(*secret.bytes()));
        assert!(d_rot.warnings.iter().any(|w| w.contains("epoch anchor rotates")));
    }

    #[test]
    fn open_lock_with_dual_issues_does_not_enter_sol_locked_and_genesis_override_gates() {
        let (_secret, mut alice, mut bob) =
            make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        alice.phase = SolPhase::NoidFunded;

        // Bob is NoidFunded holding a pending lock_sol intent while the Open escrow appears
        // on only one RPC (dual_node_issues non-empty).
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0 + 2);
        bob.noid_funded_slot = Some((0, 1));
        attach_valid_selftest(&mut bob, h0 + 21, t0 as u64);

        let open_lock = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Open,
            [0; 32],
            5_000_000 + ESCROW_RENT_LAMPORTS,
        );
        bob.set_pending_intent(SolPendingIntent {
            kind: "lock_sol".into(),
            lock_id_hex: hex::encode(open_lock.account.lock_id),
            escrow_pda: pubkey_b58(&open_lock.escrow_pda),
            timelock,
            created_at: t0 as u64,
            tx_signature: None,
        })
        .unwrap();

        let single_open_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 50, true, Some(open_lock.clone()), Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: false,
        };

        // 1a. Bob min_block_time < timelock with non-empty dual_issues MUST NOT enter SolLocked!
        let d_b_wait = decide(&bob, &noid_obs(h0 + 22, Some(10_000_000), None), &single_open_sol, (t0 + 50) as u64);
        assert!(matches!(d_b_wait.action, SolAction::Wait { .. }), "{d_b_wait:?}");
        assert_eq!(d_b_wait.next_phase, SolPhase::NoidFunded);
        assert!(d_b_wait.blockers.iter().any(|b| b.contains("second independent Solana RPC")), "{d_b_wait:?}");
        bob.phase = d_b_wait.next_phase;
        bob.validate().expect("NoidFunded + pending lock_sol must stay valid");

        // 1b. Bob refund maturity reached while still NoidFunded + non-empty dual_issues MUST NOT enter SolLocked!
        let refund_now = (timelock + 10) as u64;
        let single_refund_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 200, refund_now as i64, true, Some(open_lock.clone()), Some(1_000_000)),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        let d_b_ref = decide(&bob, &noid_obs(h0 + 25, Some(10_000_000), None), &single_refund_sol, refund_now);
        assert!(matches!(d_b_ref.action, SolAction::Wait { .. }), "{d_b_ref:?}");
        assert_eq!(d_b_ref.next_phase, SolPhase::NoidFunded);

        // 1c. Alice observing matching Open lock WITHOUT dual-node consensus MUST NOT enter SolLocked!
        let d_a_wait = decide(&alice, &noid_obs(h0 + 22, Some(10_000_000), None), &single_open_sol, (t0 + 50) as u64);
        assert!(matches!(d_a_wait.action, SolAction::Wait { .. }), "{d_a_wait:?}");
        assert_eq!(d_a_wait.next_phase, SolPhase::NoidFunded);

        // 2. Once dual-node consensus is clean, both Bob and Alice enter SolLocked.
        let dual_open_sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 50, true, Some(open_lock.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 121, t0 + 50, true, Some(open_lock.clone()), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_b_clean = decide(&bob, &noid_obs(h0 + 22, Some(10_000_000), None), &dual_open_sol, (t0 + 50) as u64);
        assert_eq!(d_b_clean.next_phase, SolPhase::SolLocked);
        let d_a_clean = decide(&alice, &noid_obs(h0 + 22, Some(10_000_000), None), &dual_open_sol, (t0 + 50) as u64);
        assert_eq!(d_a_clean.next_phase, SolPhase::SolLocked);

        // 2b. If Bob is ALREADY in SolLocked, transient second-node loss keeps him in SolLocked waiting.
        let mut bob_locked = bob.clone();
        bob_locked.pending_intent = None;
        bob_locked.phase = SolPhase::SolLocked;
        let d_b_stay = decide(&bob_locked, &noid_obs(h0 + 22, Some(10_000_000), None), &single_open_sol, (t0 + 50) as u64);
        assert!(matches!(d_b_stay.action, SolAction::Wait { .. }));
        assert_eq!(d_b_stay.next_phase, SolPhase::SolLocked);

        // 3. Issue 2: decide_with_genesis_override allows custom validator genesis hash on SolDevnet,
        //    and forbids any override on SolMainnet!
        let custom_genesis = pubkey_b58(&[0xaa; 32]);
        let mut bob_prelock = bob;
        bob_prelock.pending_intent = None;
        let custom_empty_sol = SolObservation {
            primary: base_snap(&custom_genesis, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(&custom_genesis, 101, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_no_ov = decide(&bob_prelock, &noid_obs(h0 + 21, Some(10_000_000), None), &custom_empty_sol, t0 as u64);
        assert!(matches!(d_no_ov.action, SolAction::Wait { .. }));
        let d_with_ov = decide_with_genesis_override(
            &bob_prelock,
            &noid_obs(h0 + 21, Some(10_000_000), None),
            &custom_empty_sol,
            t0 as u64,
            Some(&custom_genesis),
        );
        assert!(matches!(d_with_ov.action, SolAction::LockSol { .. }), "{d_with_ov:?}");

        let mut bob_mainnet = bob_prelock.clone();
        bob_mainnet.public.sol.profile = SolProfileName::SolMainnet;
        let h_m = bob_mainnet.public.h_create;
        let mainnet_sol = SolObservation {
            primary: base_snap(MAINNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(MAINNET_GENESIS_HASH, 101, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        let d_m_ov = decide_with_genesis_override(
            &bob_mainnet,
            &noid_obs(h_m + 21, Some(10_000_000), None),
            &mainnet_sol,
            t0 as u64,
            Some(&custom_genesis),
        );
        assert!(matches!(d_m_ov.action, SolAction::Wait { .. }));
        assert!(d_m_ov.blockers.iter().any(|b| b.contains("forbidden on sol-mainnet")), "{d_m_ov:?}");
    }

    // ------------------------------------------------------------ v0.8.2 Security Regressions

    #[test]
    fn v082_p1_4_sol_holds_sol_claimed_until_18_block_finality_and_reverts_on_reorg() {
        let (secret, _, mut bob) = make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 1_200;
        bob.phase = SolPhase::SolClaimed;
        bob.noid_funded_at_height = Some(h0 + 2);
        bob.noid_funded_slot = Some((0, 1));
        bob.noid_funded_final = true;
        let cl = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(cl.clone()), Some(1)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 120, t0 + 200, true, Some(cl), Some(1))),
            second_error: None,
            single_node_ok: false,
        };
        let now = (t0 + 200) as u64;

        // Claim included at h0+28, tip h0+28: ONE confirmation -> MUST stay SolClaimed & hold CloseSol!
        let inc_1 = noid_obs(
            h0 + 28,
            None,
            Some(ConfirmedTx { txid: "aa".repeat(32), height: h0 + 28 }),
        );
        let d1 = decide(&bob, &inc_1, &sol, now);
        assert_eq!(d1.next_phase, SolPhase::SolClaimed, "{d1:?}");
        assert!(matches!(d1.action, SolAction::Wait { .. }), "{d1:?}");
        assert_eq!(d1.observed_noid_closed_height, Some(h0 + 28));
        bob.phase = d1.next_phase;
        bob.noid_closed_at_height = d1.observed_noid_closed_height;

        // Reorg drops the claim and restores the NOID instance -> clears noid_closed_at_height & reverts to ClaimNoid!
        let d_reorg = decide(&bob, &noid_obs(h0 + 30, Some(10_000_000), None), &sol, now);
        assert_eq!(d_reorg.next_phase, SolPhase::SolClaimed);
        assert_eq!(d_reorg.observed_noid_closed_height, None);
        assert!(matches!(d_reorg.action, SolAction::ClaimNoid { .. }), "{d_reorg:?}");
        bob.noid_closed_at_height = d_reorg.observed_noid_closed_height;

        // Re-included at h0+31, still only 17 blocks deep at h0+48 -> still Wait!
        let inc_17 = noid_obs(
            h0 + 31 + params::NOID_FINALITY_DEPTH - 1,
            None,
            Some(ConfirmedTx { txid: "bb".repeat(32), height: h0 + 31 }),
        );
        let d_17 = decide(&bob, &inc_17, &sol, now);
        assert_eq!(d_17.next_phase, SolPhase::SolClaimed);
        assert!(matches!(d_17.action, SolAction::Wait { .. }));

        // At full 18 blocks deep (h0+49) on BOTH nodes -> Settled + CloseSol!
        let inc_18 = noid_obs(
            h0 + 31 + params::NOID_FINALITY_DEPTH,
            None,
            Some(ConfirmedTx { txid: "bb".repeat(32), height: h0 + 31 }),
        );
        let d_18 = decide(&bob, &inc_18, &sol, now);
        assert_eq!(d_18.next_phase, SolPhase::Settled);
        assert!(matches!(d_18.action, SolAction::CloseSol { .. }), "{d_18:?}");
    }

    #[test]
    fn v082_s14_lock_sol_fails_closed_when_noid_tip_time_missing_or_zero() {
        let (_, _, mut bob) = make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0 + 2);
        bob.noid_funded_slot = Some((0, 1));
        let sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 101, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // Missing tip_time on both nodes -> MUST return Wait (NOT LockSol)!
        let mut n_none = noid_obs(h0 + 20, Some(10_000_000), None);
        n_none.tip_time = None;
        n_none.second.as_mut().unwrap().tip_time = None;
        let d = decide(&bob, &n_none, &sol, t0 as u64);
        assert!(matches!(d.action, SolAction::Wait { .. }), "expected Wait on missing tip_time, got {d:?}");
        assert!(d.blockers.iter().any(|b| b.contains("tip header time unknown")), "{d:?}");

        // Zero tip_time on second node only -> MUST also fail closed!
        let mut n_zero_s2 = noid_obs(h0 + 20, Some(10_000_000), None);
        n_zero_s2.second.as_mut().unwrap().tip_time = Some(0);
        let d2 = decide(&bob, &n_zero_s2, &sol, t0 as u64);
        assert!(matches!(d2.action, SolAction::Wait { .. }), "{d2:?}");
        assert!(d2.blockers.iter().any(|b| b.contains("second Parano1d RPC tip header time unknown")), "{d2:?}");
    }

    #[test]
    fn v082_p1_2_and_p0_1_dual_node_abort_guard_and_last_verdict() {
        let (_, alice, mut bob) = make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let lock_by = bob.public.lock_by_height;
        let sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 100, t0, true, None, Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 101, t0, true, None, Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };

        // Primary lies tip > lock_by_height, second honestly below lock_by_height -> NEVER Aborted!
        let mut lying_unfunded = noid_obs(h0 + 10, None, None);
        lying_unfunded.tip = lock_by + 5;
        let d_a = decide(&alice, &lying_unfunded, &sol, t0 as u64);
        assert_ne!(d_a.next_phase, SolPhase::Aborted);
        assert!(matches!(d_a.action, SolAction::Wait { .. }), "{d_a:?}");

        let d_b = decide(&bob, &lying_unfunded, &sol, t0 as u64);
        assert_ne!(d_b.next_phase, SolPhase::Aborted);
        assert!(matches!(d_b.action, SolAction::Wait { .. }), "{d_b:?}");

        // Bob in NoidFunded with primary lying tip > lock_by_height & bob_window_end -> Wait (NOT Aborted, NOT LockSol)!
        bob.phase = SolPhase::NoidFunded;
        bob.noid_funded_at_height = Some(h0 + 2);
        bob.noid_funded_slot = Some((0, 1));
        bob.noid_funded_final = true;
        let mut lying_funded = noid_obs(h0 + 22, Some(10_000_000), None);
        lying_funded.tip = lock_by + 50;
        let d_b2 = decide(&bob, &lying_funded, &sol, t0 as u64);
        assert_eq!(d_b2.next_phase, SolPhase::NoidFunded);
        assert!(matches!(d_b2.action, SolAction::Wait { .. }), "{d_b2:?}");
        let v = build_last_verdict(&d_b2, &lying_funded, &sol, t0 as u64);
        assert_eq!(v.action, "wait");
        assert_eq!(v.noid_tip, h0 + 22);
        assert!(!v.blockers.is_empty());
        assert_eq!(v.recommended_timelock, None);

        // P0-1: Seller's 30-day timelock -> verdict records "wait" with "(I1) Bob unsafe" blocker!
        let mut bob_unsafe = bob.clone();
        bob_unsafe.public.sol.timelock = Some(t0 + 30 * 86_400);
        let d_unsafe = decide(&bob_unsafe, &noid_obs(h0 + 22, Some(10_000_000), None), &sol, t0 as u64);
        assert_eq!(d_unsafe.action.kind(), "wait");
        let v_unsafe = build_last_verdict(&d_unsafe, &noid_obs(h0 + 22, Some(10_000_000), None), &sol, t0 as u64);
        assert_eq!(v_unsafe.action, "wait");
        assert!(v_unsafe.blockers.iter().any(|b| b.contains("Bob unsafe")), "{v_unsafe:?}");
    }

    #[test]
    fn v082_phase2_p1_9_bob_claims_noid_when_primary_hides_instance_while_second_shows_open() {
        let (secret, _, mut bob) = make_pair(SolProfileName::SolDevnet, SolAsset::Sol, 5_000_000);
        let h0 = bob.public.h_create;
        let t0 = 1_700_000_000i64;
        let timelock = t0 + 3600;
        let claimed = make_lock(
            NATIVE_SOL_MINT,
            5_000_000,
            bob.public.hashlock,
            timelock,
            LockStatus::Claimed,
            *secret.bytes(),
            ESCROW_RENT_LAMPORTS,
        );
        let sol = SolObservation {
            primary: base_snap(DEVNET_GENESIS_HASH, 200, t0, true, Some(claimed.clone()), Some(1_000_000)),
            second: Some(base_snap(DEVNET_GENESIS_HASH, 200, t0, true, Some(claimed), Some(1_000_000))),
            second_error: None,
            single_node_ok: false,
        };
        bob.phase = SolPhase::SolClaimed;
        bob.noid_funded_final = true;
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));

        // Primary lies `instances: []` (hides funded instance), while second honestly shows it live -> ClaimNoid!
        let mut noid = noid_obs(h0 + 30, Some(10_000_000), None);
        noid.instances.clear();
        noid.instance = None;
        let d = decide(&bob, &noid, &sol, t0 as u64);
        assert!(matches!(d.action, SolAction::ClaimNoid { .. }), "Bob must ClaimNoid via second node: {d:?}");
        assert_eq!(d.next_phase, SolPhase::SolClaimed);
        assert_eq!(d.observed_noid_closed_height, None);
        assert!(d.warnings.iter().any(|w| w.contains("hides the funded instance")), "{:?}", d.warnings);
    }
}
