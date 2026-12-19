//! Pure deterministic decision engine for NOID <-> BTC atomic swaps.
//!
//! No I/O occurs here: `decide` maps `(BtcSwapFile, NoidObservation, BtcObservation, now_unix)`
//! into a `BtcDecision`, and `apply_decision` mutates `BtcSwapFile` safely before atomic persistence.

use serde::{Deserialize, Serialize};

use crate::btc_params::{ensure_profile_enabled, BtcGates, BtcProfileName};
use crate::btc_swapfile::{BtcLastVerdict, BtcPendingIntentKind, BtcPhase, BtcSwapFile};
use crate::engine::{noid_tip_time_blocker, MAX_OBSERVATION_AGE_S};
use crate::params::{self, ClaimHeight, RotationGuard};
use crate::secret::Secret;
use crate::state::Role;
use crate::swapfile::SwapFileError;
use crate::watch::btc::{BtcLockStatus, BtcObservation};
use crate::watch::{hexbytes, NoidInstanceStatus, NoidObservation};

// ---------------------------------------------------------------- actions & decisions

/// What the engine recommends after evaluating both chains.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BtcAction {
    Wait {
        reason: String,
    },
    FundNoid {
        contract_root: String,
        amount_micronoid: u64,
        deadline_height: u64,
    },
    LockBtc {
        p2wsh_address: String,
        redeem_script_hex: String,
        sats: u64,
        locktime: u32,
    },
    RevealBtc {
        funding_txid: String,
        funding_vout: u32,
        sats: u64,
        locktime: u32,
    },
    ClaimNoid {
        call_height: u64,
        fee_micronoid: u64,
        #[serde(with = "hexbytes")]
        preimage: [u8; 32],
    },
    RefundBtc {
        funding_txid: String,
        funding_vout: u32,
        sats: u64,
        locktime: u32,
    },
    RefundNoid {
        call_height: u64,
        fee_micronoid: u64,
    },
    Abort {
        reason: String,
    },
    Done {
        reason: String,
    },
}

impl BtcAction {
    pub fn kind(&self) -> &'static str {
        match self {
            BtcAction::Wait { .. } => "wait",
            BtcAction::FundNoid { .. } => "fund_noid",
            BtcAction::LockBtc { .. } => "lock_btc",
            BtcAction::RevealBtc { .. } => "reveal_btc",
            BtcAction::ClaimNoid { .. } => "claim_noid",
            BtcAction::RefundBtc { .. } => "refund_btc",
            BtcAction::RefundNoid { .. } => "refund_noid",
            BtcAction::Abort { .. } => "abort",
            BtcAction::Done { .. } => "done",
        }
    }

    pub fn reason(&self) -> Option<&str> {
        match self {
            BtcAction::Wait { reason }
            | BtcAction::Abort { reason }
            | BtcAction::Done { reason } => Some(reason.as_str()),
            _ => None,
        }
    }
}

/// Pure output of [`decide`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcDecision {
    pub next_phase: BtcPhase,
    pub action: BtcAction,
    /// Blocking reasons when the engine cannot proceed (empty on clean `LockBtc` / active action).
    #[serde(default)]
    pub blockers: Vec<String>,
    /// Conservative observed Parano1d tip (`min(primary, second)` if dual) at evaluation time.
    #[serde(default)]
    pub observed_noid_tip: u64,
    /// Conservative observed Bitcoin tip at evaluation time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_btc_tip: Option<u64>,
    /// Bob's verified swap secret learned from either BTC node (or already saved in the file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learned_secret: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_funding_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_funding_vout: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_noid_funded_height: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_noid_slot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_noid_creation_id: Option<u64>,
    pub observed_noid_final: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_noid_closed_height: Option<u64>,
    pub clear_pending_intent: bool,
    pub notes: Vec<String>,
}

// ---------------------------------------------------------------- helpers

/// Choose a valid Parano1d close fee for `file` given observed fee estimate and relay floor.
pub fn choose_noid_close_fee(file: &BtcSwapFile, noid: &NoidObservation) -> u64 {
    if file.public.contract_version.is_fixed_fee() {
        return file.public.max_fee_micronoid;
    }
    let est = noid.fee_estimate_1_1.unwrap_or(params::MIN_CLOSE_FEE);
    let floor = noid.fee_floor.unwrap_or(0);
    est.max(floor)
        .max(params::MIN_CLOSE_FEE)
        .min(file.public.max_fee_micronoid)
}

fn matching_noid_instances(file: &BtcSwapFile, noid: &NoidObservation) -> Vec<NoidInstanceStatus> {
    noid.all_instances()
        .into_iter()
        .filter(|st| {
            st.instance.amount_micronoid == file.public.amount_micronoid
                && st.matches_opening == Some(true)
        })
        .collect()
}

fn tracked_or_unique_noid_instance(
    file: &BtcSwapFile,
    noid: &NoidObservation,
) -> Option<NoidInstanceStatus> {
    let matches = matching_noid_instances(file, noid);
    if let (Some(slot), Some(cid)) = (file.noid_funded_slot, file.noid_funded_creation_id) {
        if let Some(found) = matches
            .iter()
            .find(|st| st.instance.slot_index == slot && st.instance.creation_id == cid)
        {
            return Some(found.clone());
        }
    }
    if matches.len() == 1 {
        Some(matches[0].clone())
    } else {
        None
    }
}

fn effective_noid_tip(noid: &NoidObservation) -> u64 {
    match &noid.second {
        Some(sec) => noid.tip.min(sec.tip),
        None => noid.tip,
    }
}

fn max_noid_tip(noid: &NoidObservation) -> u64 {
    match &noid.second {
        Some(sec) => noid.tip.max(sec.tip),
        None => noid.tip,
    }
}

pub(crate) fn noid_freshness_issues(noid: &NoidObservation, now_unix: u64) -> Vec<String> {
    let mut issues = Vec::new();
    match noid.observed_at {
        None => issues.push("noid.observed_at unknown".into()),
        Some(t) if t.abs_diff(now_unix) > MAX_OBSERVATION_AGE_S => issues.push(format!(
            "noid observation stale (observed_at {t}, now {now_unix}, limit {MAX_OBSERVATION_AGE_S} s)"
        )),
        Some(_) => {}
    }
    if let Some(why) = noid_tip_time_blocker(noid.tip_time, now_unix) {
        issues.push(why);
    }
    issues
}

pub(crate) fn noid_dual_node_issues(
    file: &BtcSwapFile,
    noid: &NoidObservation,
    gates: &BtcGates,
    now_unix: u64,
) -> Vec<String> {
    let mut issues = noid_freshness_issues(noid, now_unix);
    if noid.instances_truncated {
        issues.push("Parano1d contract root instance list is truncated".into());
    }
    if let Some(err) = &noid.second_error {
        issues.push(format!("second Parano1d node unreachable: {err}"));
    }
    match &noid.second {
        None => {
            if gates.requires_second_node {
                if gates.name == BtcProfileName::BtcMainnet {
                    issues.push(
                        "btc-mainnet requires a second independent Parano1d node (--single-node-ok is forbidden on mainnet)"
                            .into(),
                    );
                } else if !noid.single_node_ok {
                    issues.push(format!(
                        "{} requires a second independent Parano1d node (or --single-node-ok)",
                        gates.name
                    ));
                }
            }
        }
        Some(sec) => {
            match sec.observed_at {
                None => issues.push("second Parano1d node: observed_at unknown".into()),
                Some(t) if t.abs_diff(now_unix) > MAX_OBSERVATION_AGE_S => issues.push(format!(
                    "second Parano1d node observation stale (observed_at {t}, now {now_unix})"
                )),
                Some(_) => {}
            }
            if let Some(why) = noid_tip_time_blocker(sec.tip_time, now_unix) {
                issues.push(format!("second Parano1d node: {why}"));
            }
            let skew = noid.tip.abs_diff(sec.tip);
            if skew > gates.max_tip_skew {
                issues.push(format!(
                    "Parano1d tip skew {skew} exceeds limit {} (primary {}, second {})",
                    gates.max_tip_skew, noid.tip, sec.tip
                ));
            }
            let p_inst = tracked_or_unique_noid_instance(file, noid);
            let s_inst = tracked_or_unique_noid_instance(file, sec);
            match (p_inst, s_inst) {
                (Some(a), Some(b)) if a.instance == b.instance => {}
                (None, None) => {}
                _ => issues.push(
                    "primary and second Parano1d nodes disagree on the funded contract instance"
                        .into(),
                ),
            }
        }
    }
    issues
}

/// Extract confirmed funding outpoint `(txid_hex, vout, sats)` from `btc.primary.lock` if confirmed and matching expected `sats`.
fn confirmed_matching_btc_lock(
    file: &BtcSwapFile,
    btc: &BtcObservation,
) -> Option<(String, u32, u64)> {
    match btc.primary.lock {
        BtcLockStatus::Confirmed {
            txid, vout, sats, ..
        } if sats == file.public.sats => Some((hex::encode(txid), vout, sats)),
        _ => None,
    }
}

fn funding_outpoint_for_action(
    file: &BtcSwapFile,
    btc: &BtcObservation,
) -> Option<(String, u32)> {
    match btc.primary.lock {
        BtcLockStatus::Confirmed { txid, vout, .. }
        | BtcLockStatus::Unconfirmed { txid, vout, .. } => Some((hex::encode(txid), vout)),
        _ => match (&file.observed_funding_txid, file.observed_funding_vout) {
            (Some(t), Some(v)) => Some((t.clone(), v)),
            _ => None,
        },
    }
}

/// Check `epoch_anchor`, fee floor/estimate vs `max_fee`, and Parano1d freshness before recommending
/// `ClaimNoid` or `RefundNoid` (MEDIUM-3 & P1-9 `02:M4`).
///
/// For Bob's urgent `ClaimNoid` (`bob_urgent_claim == true`), primary-only missing/stale freshness is
/// ALWAYS downgraded to a warning note, and primary-only missing `epoch_anchor` or inflated
/// `fee_floor`/`fee_estimate_1_1` falls back to `noid.second` when `noid.second` is healthy.
/// Alice's `RefundNoid` (`bob_urgent_claim == false`) stays strictly fail-closed.
fn noid_close_blockers(
    file: &BtcSwapFile,
    noid: &NoidObservation,
    now_unix: u64,
    bob_urgent_claim: bool,
    notes: &mut Vec<String>,
) -> (u64, Vec<String>) {
    let max_fee = file.public.max_fee_micronoid;
    let second = noid.second.as_deref();
    let fee_obs = if bob_urgent_claim {
        let primary_fee_bad = noid.fee_estimate_1_1.is_none_or(|e| e > max_fee)
            || noid.fee_floor.is_some_and(|f| f > max_fee);
        if primary_fee_bad {
            second
                .filter(|s| {
                    s.fee_estimate_1_1.is_none_or(|e| e <= max_fee)
                        && s.fee_floor.is_none_or(|f| f <= max_fee)
                })
                .unwrap_or(noid)
        } else {
            noid
        }
    } else {
        noid
    };
    let fee = choose_noid_close_fee(file, fee_obs);
    let mut blockers = Vec::new();
    if noid.epoch_anchor.is_none() {
        if bob_urgent_claim && second.is_some_and(|s| s.epoch_anchor.is_some()) {
            notes.push(
                "WARNING: primary Parano1d node omitted epoch_anchor; falling back to second node for urgent ClaimNoid (P1-9)"
                    .into(),
            );
        } else {
            blockers.push("noid.epoch_anchor unknown".into());
        }
    }
    if fee < params::MIN_CLOSE_FEE {
        blockers.push(format!(
            "chosen Parano1d close fee {fee} is below MIN_CLOSE_FEE {}",
            params::MIN_CLOSE_FEE
        ));
    }
    if fee > max_fee {
        blockers.push(format!(
            "chosen Parano1d close fee {fee} exceeds contract max_fee {max_fee}"
        ));
    }
    if let Some(floor) = noid.fee_floor {
        if floor > max_fee {
            if bob_urgent_claim && second.is_some_and(|s| s.fee_floor.is_none_or(|f| f <= max_fee))
            {
                notes.push(format!(
                    "WARNING: primary Parano1d relay fee floor {floor} exceeds contract max_fee {max_fee}, but second node is within limit; proceeding with urgent ClaimNoid (P1-9)"
                ));
            } else {
                blockers.push(format!(
                    "Parano1d relay fee floor {floor} exceeds contract max_fee {max_fee}"
                ));
            }
        }
    }
    if let Some(est) = noid.fee_estimate_1_1 {
        if est > max_fee {
            if bob_urgent_claim
                && second.is_some_and(|s| s.fee_estimate_1_1.is_none_or(|e| e <= max_fee))
            {
                notes.push(format!(
                    "WARNING: primary Parano1d fee estimate {est} exceeds contract max_fee {max_fee}, but second node is within limit; proceeding with urgent ClaimNoid (P1-9)"
                ));
            } else {
                blockers.push(format!(
                    "Parano1d fee estimate {est} exceeds contract max_fee {max_fee}"
                ));
            }
        }
    }
    let fresh = noid_freshness_issues(noid, now_unix);
    if !fresh.is_empty() {
        if bob_urgent_claim {
            for issue in fresh {
                notes.push(format!(
                    "WARNING: {issue} (proceeding with urgent ClaimNoid, P1-9)"
                ));
            }
        } else {
            blockers.extend(fresh);
        }
    }
    (fee, blockers)
}

/// Gate terminal Parano1d close transitions (`Settled`, `Refunded`, `Lost`) behind BOTH 18-block
/// Parano1d finality AND clean dual-node agreement (HIGH-2).
fn check_noid_close_finalized(
    file: &BtcSwapFile,
    gates: &BtcGates,
    noid: &NoidObservation,
    now_unix: u64,
    dec: &mut BtcDecision,
) -> Result<u64, String> {
    let cons_tip = effective_noid_tip(noid);
    let close_h = noid
        .confirmed_tx
        .as_ref()
        .map(|t| t.height)
        .or(file.noid_closed_at_height)
        .unwrap_or(cons_tip);
    dec.observed_noid_closed_height = Some(close_h);

    let dual = noid_dual_node_issues(file, noid, gates, now_unix);
    if !dual.is_empty() {
        dec.notes.extend(dual.clone());
        return Err(format!(
            "Parano1d close observed at height {close_h}, waiting for dual-node agreement: {}",
            dual.join("; ")
        ));
    }
    if !params::noid_final(cons_tip, close_h) {
        let need = close_h.saturating_add(params::NOID_FINALITY_DEPTH);
        return Err(format!(
            "Parano1d close at height {close_h} is not yet final (tip {cons_tip}, need >= {need} for {}-block finality)",
            params::NOID_FINALITY_DEPTH
        ));
    }
    Ok(close_h)
}

fn base_decision(
    file: &BtcSwapFile,
    gates: &BtcGates,
    noid: &NoidObservation,
    btc: &BtcObservation,
    now_unix: u64,
) -> BtcDecision {
    let mut funded_height = file.noid_funded_at_height;
    let mut funded_slot = file.noid_funded_slot;
    let mut funded_cid = file.noid_funded_creation_id;
    let mut funded_final = file.noid_funded_final;
    let mut notes = Vec::new();
    let live_inst = tracked_or_unique_noid_instance(file, noid);
    let second_live_inst = noid
        .second
        .as_deref()
        .and_then(|sec| tracked_or_unique_noid_instance(file, sec));

    // C6 (`02:L2`) & P1-9: If the funded Parano1d contract instance is visible on-chain (e.g. restored
    // after a reorg, or visible on second node while Bob holds a verified secret), clear any stale
    // `noid_closed_at_height` so finality cannot be skipped later!
    let closed_height = if live_inst.is_some()
        || (file.role == Role::Bob
            && file.revealed_secret_bytes().is_some()
            && second_live_inst.is_some())
    {
        if file.noid_closed_at_height.is_some() {
            notes.push(
                "Parano1d contract instance is visible again (reorg); clearing recorded noid_closed_at_height"
                    .into(),
            );
        }
        None
    } else {
        file.noid_closed_at_height
    };

    // HIGH-3: Before 18-block finality, reorgs that remove or relocate the funded instance MUST reset
    // funding height/slot/creation_id, and finality requires BOTH primary & second nodes to agree!
    if !funded_final {
        match live_inst {
            None => {
                if funded_height.is_some() || funded_slot.is_some() || funded_cid.is_some() {
                    notes.push(
                        "pre-finality Parano1d funding disappeared (reorg); resetting funding height/slot"
                            .into(),
                    );
                }
                funded_height = None;
                funded_slot = None;
                funded_cid = None;
            }
            Some(inst) => {
                let same_instance = funded_slot == Some(inst.instance.slot_index)
                    && funded_cid == Some(inst.instance.creation_id);
                if !same_instance {
                    if funded_slot.is_some() || funded_cid.is_some() {
                        notes.push(
                            "pre-finality Parano1d funding moved to a different slot/creation_id; resetting finality clock"
                                .into(),
                        );
                    }
                    funded_height = Some(noid.tip);
                    funded_slot = Some(inst.instance.slot_index);
                    funded_cid = Some(inst.instance.creation_id);
                } else if funded_height.is_none() {
                    funded_height = Some(noid.tip);
                }
                let dual_ok = noid_dual_node_issues(file, noid, gates, now_unix).is_empty();
                let second_agrees_slot = match &noid.second {
                    Some(sec) => tracked_or_unique_noid_instance(file, sec)
                        .is_some_and(|s| s.instance == inst.instance),
                    None => !gates.requires_second_node || noid.single_node_ok,
                };
                if dual_ok && second_agrees_slot {
                    if let Some(h) = funded_height {
                        if params::noid_final(effective_noid_tip(noid), h) {
                            funded_final = true;
                        }
                    }
                }
            }
        }
    }

    BtcDecision {
        next_phase: file.phase,
        action: BtcAction::Wait {
            reason: "waiting".into(),
        },
        blockers: Vec::new(),
        observed_noid_tip: effective_noid_tip(noid),
        observed_btc_tip: Some(btc.conservative_tip_height()),
        learned_secret: None,
        observed_funding_txid: file.observed_funding_txid.clone(),
        observed_funding_vout: file.observed_funding_vout,
        observed_noid_funded_height: funded_height,
        observed_noid_slot: funded_slot,
        observed_noid_creation_id: funded_cid,
        observed_noid_final: funded_final,
        observed_noid_closed_height: closed_height,
        clear_pending_intent: false,
        notes,
    }
}

/// Pure deterministic decision function for both Alice and Bob on a NOID <-> BTC swap.
pub fn decide(
    file: &BtcSwapFile,
    noid: &NoidObservation,
    btc: &BtcObservation,
    now_unix: u64,
) -> BtcDecision {
    let gates = file.public.profile.gates();
    let mut dec = base_decision(file, gates, noid, btc, now_unix);

    // 1. Fail-closed mainnet guard.
    if let Err(e) = ensure_profile_enabled(file.public.profile) {
        let msg = e.to_string();
        dec.action = BtcAction::Wait {
            reason: msg.clone(),
        };
        dec.blockers.push(msg.clone());
        dec.notes.push(msg);
        return dec;
    }

    // 2. Terminal preservation: Settled | Refunded | Aborted | Lost never regress.
    if file.phase.is_terminal() {
        dec.action = BtcAction::Done {
            reason: format!("swap is in terminal phase {}", file.phase),
        };
        return dec;
    }

    let mut out = match file.role {
        Role::Alice => decide_alice(file, gates, noid, btc, now_unix, dec),
        Role::Bob => decide_bob(file, gates, noid, btc, now_unix, dec),
    };
    // Ensure `blockers` is populated whenever Wait/Abort and empty on active proceed actions.
    match &out.action {
        BtcAction::Wait { reason } | BtcAction::Abort { reason } => {
            if out.blockers.is_empty() {
                out.blockers.push(reason.clone());
            }
        }
        _ => {
            out.blockers.clear();
        }
    }
    out
}

fn decide_alice(
    file: &BtcSwapFile,
    gates: &BtcGates,
    noid: &NoidObservation,
    btc: &BtcObservation,
    now_unix: u64,
    mut dec: BtcDecision,
) -> BtcDecision {
    let btc_dual_issues = btc.dual_node_issues(gates);
    let btc_fresh_issues = btc.tip_freshness_issues(gates, now_unix);
    let noid_inst = tracked_or_unique_noid_instance(file, noid);
    let noid_fresh_issues = noid_freshness_issues(noid, now_unix);

    // Check if Alice's BTC claim is confirmed -> Settled!
    if btc.is_confirmed_claimed(&file.public.hashlock) && btc_dual_issues.is_empty() {
        dec.next_phase = BtcPhase::Settled;
        dec.clear_pending_intent = file.pending_intent.is_some();
        dec.action = BtcAction::Done {
            reason: "BTC HTLC claim confirmed; swap settled".into(),
        };
        return dec;
    }

    // Check if Alice's BTC claim is in mempool (unconfirmed, verified preimage) -> BtcClaimed.
    if btc.verified_revealed_secret(&file.public.hashlock).is_some()
        && matches!(
            file.phase,
            BtcPhase::NoidFunded | BtcPhase::BtcLocked | BtcPhase::BtcClaimed
        )
    {
        dec.next_phase = BtcPhase::BtcClaimed;
        dec.clear_pending_intent = file.pending_intent.is_some();
        dec.action = BtcAction::Wait {
            reason: "BTC claim seen in mempool; waiting for confirmation".into(),
        };
        return dec;
    }

    // Check if Bob's BTC refund is final (`min_confirmations`) -> either Lost (if NOID gone before D AND finalized) or RefundNoid/Refunded.
    if btc.is_refund_final(gates.min_confirmations)
        && btc_dual_issues.is_empty()
        && matches!(file.phase, BtcPhase::BtcLocked | BtcPhase::BtcClaimed)
    {
        if noid_inst.is_none() {
            let cons_tip = effective_noid_tip(noid);
            let close_h_est = noid
                .confirmed_tx
                .as_ref()
                .map(|t| t.height)
                .or(file.noid_closed_at_height)
                .unwrap_or(cons_tip);
            if close_h_est < file.public.deadline_height {
                match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                    Ok(_) => {
                        dec.next_phase = BtcPhase::Lost;
                        dec.clear_pending_intent = file.pending_intent.is_some();
                        dec.action = BtcAction::Done {
                            reason: "BTC lock was refunded and NOID instance close before deadline is final (Lost)"
                                .into(),
                        };
                    }
                    Err(reason) => {
                        dec.action = BtcAction::Wait { reason };
                    }
                }
                return dec;
            }
        }
    }

    // Track current effective phase for this tick.
    let mut cur_phase = file.phase;

    // HIGH-3: If Alice's pre-finality funding vanished in NoidFunded, drop cleanly back to Created.
    if cur_phase == BtcPhase::NoidFunded && !dec.observed_noid_final && noid_inst.is_none() {
        cur_phase = BtcPhase::Created;
        dec.next_phase = BtcPhase::Created;
    }

    // Created: advance to NoidFunded if matching instance exists, abort if past lock_by (dual-node agreed), else FundNoid.
    if cur_phase == BtcPhase::Created {
        if noid_inst.is_some() {
            cur_phase = BtcPhase::NoidFunded;
            dec.next_phase = BtcPhase::NoidFunded;
            dec.notes.push("observed funded Parano1d HTLC instance".into());
        } else {
            let min_tip = effective_noid_tip(noid);
            let max_tip = max_noid_tip(noid);
            let noid_dual = noid_dual_node_issues(file, noid, gates, now_unix);
            // P1-2 (`B-H4`): Never transition to terminal Aborted on primary-only tip or with dual-node issues!
            if min_tip > file.public.lock_by_height && noid_dual.is_empty() {
                dec.next_phase = BtcPhase::Aborted;
                dec.clear_pending_intent = file.pending_intent.is_some();
                dec.action = BtcAction::Abort {
                    reason: format!(
                        "Parano1d tip {min_tip} is past lock_by_height {} before NOID funding",
                        file.public.lock_by_height
                    ),
                };
                return dec;
            }
            if max_tip > file.public.lock_by_height {
                let mut blockers = noid_dual;
                blockers.push(format!(
                    "Parano1d tip (max {max_tip}, min {min_tip}) is past lock_by_height {} without clean dual-node agreement; refusing to fund or terminally abort",
                    file.public.lock_by_height
                ));
                dec.notes.extend(blockers.clone());
                dec.blockers = blockers.clone();
                dec.action = BtcAction::Wait {
                    reason: blockers.join("; "),
                };
                return dec;
            }
            let mut blockers = noid_fresh_issues.clone();
            if noid.epoch_anchor.is_none() {
                blockers.push("noid.epoch_anchor unknown".into());
            }
            blockers.extend(btc_dual_issues.clone());
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
                dec.blockers = blockers.clone();
                dec.action = BtcAction::Wait {
                    reason: format!("cannot fund NOID yet: {}", blockers.join("; ")),
                };
                return dec;
            }
            dec.action = BtcAction::FundNoid {
                contract_root: file.public.contract_root.clone(),
                amount_micronoid: file.public.amount_micronoid,
                deadline_height: file.public.deadline_height,
            };
            return dec;
        }
    }

    // NoidFunded: NEVER promote to BtcLocked while btc.dual_node_issues(gates) is non-empty!
    if cur_phase == BtcPhase::NoidFunded {
        if let Some((txid, vout, _sats)) = confirmed_matching_btc_lock(file, btc) {
            if btc_dual_issues.is_empty() {
                cur_phase = BtcPhase::BtcLocked;
                dec.next_phase = BtcPhase::BtcLocked;
                dec.observed_funding_txid = Some(txid);
                dec.observed_funding_vout = Some(vout);
                dec.notes
                    .push("observed confirmed BTC HTLC lock corroborated across BTC node(s)".into());
            } else {
                dec.notes.extend(btc_dual_issues.clone());
                dec.action = BtcAction::Wait {
                    reason: format!(
                        "refusing to promote to btc_locked while BTC dual-node check has issues: {}",
                        btc_dual_issues.join("; ")
                    ),
                };
                return dec;
            }
        } else {
            // Check for wrong sats amount warning
            if let BtcLockStatus::Confirmed { sats, .. } | BtcLockStatus::Unconfirmed { sats, .. } =
                btc.primary.lock
            {
                if sats != file.public.sats {
                    dec.notes.push(format!(
                        "BTC lock has wrong amount {sats} sats (expected {} sats); ignoring",
                        file.public.sats
                    ));
                }
            }
            // If Parano1d deadline reached, Alice can refund NOID (or mark Refunded once 18-block final + dual-node clean).
            let cons_tip = effective_noid_tip(noid);
            if cons_tip >= file.public.deadline_height {
                if noid_inst.is_none() {
                    match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                        Ok(_) => {
                            dec.next_phase = BtcPhase::Refunded;
                            dec.clear_pending_intent = file.pending_intent.is_some();
                            dec.action = BtcAction::Done {
                                reason: "NOID instance refund after deadline is final".into(),
                            };
                        }
                        Err(reason) => dec.action = BtcAction::Wait { reason },
                    }
                    return dec;
                }
                let (fee, blockers) = noid_close_blockers(file, noid, now_unix, false, &mut dec.notes);
                if !blockers.is_empty() {
                    dec.notes.extend(blockers.clone());
                    dec.action = BtcAction::Wait {
                        reason: format!("cannot refund NOID yet: {}", blockers.join("; ")),
                    };
                    return dec;
                }
                dec.action = BtcAction::RefundNoid {
                    call_height: noid.tip.saturating_add(1),
                    fee_micronoid: fee,
                };
                return dec;
            }
            if !btc_dual_issues.is_empty() {
                dec.notes.extend(btc_dual_issues.clone());
            }
            dec.action = BtcAction::Wait {
                reason: "waiting for Bob's confirmed BTC HTLC lock".into(),
            };
            return dec;
        }
    }

    // BtcLocked (Alice)
    if cur_phase == BtcPhase::BtcLocked {
        let cons_tip = effective_noid_tip(noid);
        // If NOID was already refunded after deadline and BTC wasn't claimed: require 18-block finality + dual-node clean!
        if cons_tip >= file.public.deadline_height && noid_inst.is_none() {
            match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                Ok(_) => {
                    dec.next_phase = BtcPhase::Refunded;
                    dec.clear_pending_intent = file.pending_intent.is_some();
                    dec.action = BtcAction::Done {
                        reason: "NOID refund after deadline is final".into(),
                    };
                }
                Err(reason) => dec.action = BtcAction::Wait { reason },
            }
            return dec;
        }

        // INFO-1: Inclusive boundary h_btc <= T_b - cutoff, matching design §3.3 step 10' & live.js.
        let max_tip = btc.max_tip_height();
        let cutoff_ok =
            max_tip.saturating_add(gates.alice_cutoff_blocks) <= u64::from(file.public.locktime);

        if !cutoff_ok {
            dec.notes.push(format!(
                "BTC tip {max_tip} + cutoff {} > locktime {}: Alice reveal cutoff passed",
                gates.alice_cutoff_blocks, file.public.locktime
            ));
            if cons_tip >= file.public.deadline_height && noid_inst.is_some() {
                let (fee, blockers) = noid_close_blockers(file, noid, now_unix, false, &mut dec.notes);
                if !blockers.is_empty() {
                    dec.notes.extend(blockers.clone());
                    dec.action = BtcAction::Wait {
                        reason: format!("cannot refund NOID yet: {}", blockers.join("; ")),
                    };
                } else {
                    dec.action = BtcAction::RefundNoid {
                        call_height: noid.tip.saturating_add(1),
                        fee_micronoid: fee,
                    };
                }
            } else {
                dec.action = BtcAction::Wait {
                    reason: format!(
                        "past Alice BTC reveal cutoff (tip {max_tip}, locktime {}); waiting for Parano1d deadline {} to refund NOID",
                        file.public.locktime, file.public.deadline_height
                    ),
                };
            }
            return dec;
        }

        // Check BTC lock confirmed + dual-node clean + fresh + min_confirmations
        if let Some((txid, vout, sats)) = confirmed_matching_btc_lock(file, btc) {
            dec.observed_funding_txid = Some(txid.clone());
            dec.observed_funding_vout = Some(vout);
            let mut blockers = Vec::new();
            blockers.extend(btc_dual_issues);
            blockers.extend(btc_fresh_issues);
            let confs = btc.conservative_confirmations().unwrap_or(0);
            if confs < gates.min_confirmations {
                blockers.push(format!(
                    "BTC lock has {confs} confirmation(s), need >= {}",
                    gates.min_confirmations
                ));
            }
            if file
                .pending_intent
                .as_ref()
                .is_some_and(|i| i.kind == BtcPendingIntentKind::RevealBtc)
            {
                blockers.push(
                    "reveal_btc intent is already pending; wait for claim tx or clear intent".into(),
                );
            }
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
                dec.action = BtcAction::Wait {
                    reason: blockers.join("; "),
                };
            } else {
                dec.action = BtcAction::RevealBtc {
                    funding_txid: txid,
                    funding_vout: vout,
                    sats,
                    locktime: file.public.locktime,
                };
            }
            return dec;
        }

        // Lock missing / reorged / refunded while in BtcLocked
        if cons_tip >= file.public.deadline_height && noid_inst.is_some() {
            let (fee, blockers) = noid_close_blockers(file, noid, now_unix, false, &mut dec.notes);
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
                dec.action = BtcAction::Wait {
                    reason: format!("cannot refund NOID yet: {}", blockers.join("; ")),
                };
            } else {
                dec.action = BtcAction::RefundNoid {
                    call_height: noid.tip.saturating_add(1),
                    fee_micronoid: fee,
                };
            }
        } else {
            dec.action = BtcAction::Wait {
                reason: "BTC lock is not currently confirmed with expected amount".into(),
            };
        }
        return dec;
    }

    // BtcClaimed (Alice): MEDIUM-2 — if Alice's unconfirmed BTC claim was evicted or refunded and
    // Parano1d deadline has passed, allow RefundNoid / finalized Refunded instead of deadlocking!
    if cur_phase == BtcPhase::BtcClaimed {
        let cons_tip = effective_noid_tip(noid);
        if cons_tip >= file.public.deadline_height {
            if noid_inst.is_none() {
                match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                    Ok(_) => {
                        dec.next_phase = BtcPhase::Refunded;
                        dec.clear_pending_intent = file.pending_intent.is_some();
                        dec.action = BtcAction::Done {
                            reason: "BTC claim did not confirm and NOID refund after deadline is final"
                                .into(),
                        };
                    }
                    Err(reason) => dec.action = BtcAction::Wait { reason },
                }
                return dec;
            }
            let (fee, blockers) = noid_close_blockers(file, noid, now_unix, false, &mut dec.notes);
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
                dec.action = BtcAction::Wait {
                    reason: format!("cannot refund NOID yet: {}", blockers.join("; ")),
                };
            } else {
                dec.notes.push(
                    "BTC claim was not confirmed and Parano1d deadline arrived; recovering NOID"
                        .into(),
                );
                dec.action = BtcAction::RefundNoid {
                    call_height: noid.tip.saturating_add(1),
                    fee_micronoid: fee,
                };
            }
            return dec;
        }
    }

    dec.action = BtcAction::Wait {
        reason: "waiting for BTC claim confirmation".into(),
    };
    dec
}

fn decide_bob(
    file: &BtcSwapFile,
    gates: &BtcGates,
    noid: &NoidObservation,
    btc: &BtcObservation,
    now_unix: u64,
    mut dec: BtcDecision,
) -> BtcDecision {
    let btc_dual_issues = btc.dual_node_issues(gates);
    let btc_fresh_issues = btc.tip_freshness_issues(gates, now_unix);
    let noid_inst = tracked_or_unique_noid_instance(file, noid);
    let second_noid_inst = noid
        .second
        .as_deref()
        .and_then(|sec| tracked_or_unique_noid_instance(file, sec));

    // =========================================================================
    // PRIORITY 1: Either-node verified preimage extraction!
    // Unconditionally extract Alice's secret from EITHER BTC node (even from an
    // unconfirmed mempool claim or with a degraded/censoring second node) and
    // recommend ClaimNoid (with T6 epoch rotation guard when OnTarget).
    // =========================================================================
    let revealed = btc
        .verified_revealed_secret(&file.public.hashlock)
        .or_else(|| file.revealed_secret_bytes());
    if let Some(secret) = revealed {
        let authority_ok = Secret::from_bytes(secret)
            .authority(file.public.variant)
            .to_bech32()
            == file.public.noid_claim_authority;
        if !authority_ok {
            dec.notes.push(
                "CRITICAL: BTC preimage matches SHA-256 hashlock but does NOT derive public.noid_claim_authority (equivalence failure)"
                    .into(),
            );
            dec.action = BtcAction::Wait {
                reason: "preimage authority mismatch; cannot claim NOID".into(),
            };
            return dec;
        }

        dec.learned_secret = Some(secret);
        // Always auto-clear any pending intent when Bob FIRST learns the secret (or any non-RefundBtc
        // intent like LockBtc), while preserving an explicit RefundBtc intent in BtcClaimed (P1-5).
        dec.clear_pending_intent = file.pending_intent.as_ref().is_some_and(|i| {
            file.revealed_secret_hex.is_none() || i.kind != BtcPendingIntentKind::RefundBtc
        });

        // Check if Bob's NOID claim is already confirmed/finalized (HIGH-2: 18-block finality + dual-node agreement,
        // and safe even after tip >= deadline_height if confirmed_tx.height < deadline_height!).
        if let Some(tx) = &noid.confirmed_tx {
            dec.next_phase = BtcPhase::BtcClaimed;
            if tx.height < file.public.deadline_height {
                match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                    Ok(h) => {
                        dec.next_phase = BtcPhase::Settled;
                        dec.clear_pending_intent = file.pending_intent.is_some();
                        dec.action = BtcAction::Done {
                            reason: format!("NOID claim {} finalized at height {h}", tx.txid),
                        };
                    }
                    Err(reason) => {
                        dec.action = BtcAction::Wait { reason };
                    }
                }
                return dec;
            }
        }
        if file.phase == BtcPhase::BtcClaimed && noid_inst.is_none() {
            if second_noid_inst.is_some() {
                // P1-9: Primary hides the funded instance while second node shows it live -> do NOT wait!
                dec.notes.push(
                    "WARNING: primary Parano1d node hides the funded instance, but second node shows it live: proceeding with urgent ClaimNoid (P1-9)"
                        .into(),
                );
            } else {
                let close_h_est = file.noid_closed_at_height.unwrap_or(effective_noid_tip(noid));
                if close_h_est < file.public.deadline_height {
                    match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                        Ok(h) => {
                            dec.next_phase = BtcPhase::Settled;
                            dec.clear_pending_intent = file.pending_intent.is_some();
                            dec.action = BtcAction::Done {
                                reason: format!(
                                    "NOID instance close at height {h} (< deadline {}) is final; swap settled",
                                    file.public.deadline_height
                                ),
                            };
                        }
                        Err(reason) => {
                            dec.next_phase = BtcPhase::BtcClaimed;
                            dec.action = BtcAction::Wait { reason };
                        }
                    }
                    return dec;
                }
            }
        }

        dec.next_phase = BtcPhase::BtcClaimed;
        // P1-2: Use conservative min_noid_tip for claim height so a lying primary claiming tip >= D
        // cannot block Bob from claiming NOID while the second node shows the claim branch open!
        let call_height = effective_noid_tip(noid).saturating_add(1);
        match params::classify_claim_height(call_height, file.public.deadline_height) {
            ClaimHeight::TooLate => {
                dec.notes.push(format!(
                    "Parano1d claim branch closed: call_height {call_height} >= deadline {}",
                    file.public.deadline_height
                ));
                if btc.is_refund_final(gates.min_confirmations) && btc_dual_issues.is_empty() {
                    dec.next_phase = BtcPhase::Refunded;
                    dec.clear_pending_intent = file.pending_intent.is_some();
                    dec.action = BtcAction::Done {
                        reason: "BTC refunded after NOID claim deadline closed".into(),
                    };
                } else if btc.is_confirmed_refunded() {
                    let confs = btc.conservative_refund_confirmations().unwrap_or(1);
                    let mut blockers = btc_dual_issues.clone();
                    if confs < gates.min_confirmations {
                        blockers.push(format!(
                            "BTC refund has {confs} confirmation(s), waiting for {} confirmations before finalizing",
                            gates.min_confirmations
                        ));
                    }
                    let reason = if blockers.is_empty() {
                        "BTC refund confirmed; waiting for finality".into()
                    } else {
                        dec.notes.extend(blockers.clone());
                        dec.blockers = blockers.clone();
                        blockers.join("; ")
                    };
                    dec.action = BtcAction::Wait { reason };
                } else if !btc.is_confirmed_claimed(&file.public.hashlock)
                    && !matches!(btc.primary.lock, BtcLockStatus::Refunded { .. })
                    && btc.conservative_tip_height() >= u64::from(file.public.locktime)
                {
                    // MEDIUM-2 & P1-5 (`B-H2`): If Alice's BTC claim never confirmed (e.g. mempool evicted) and T_b arrived,
                    // allow Bob to broadcast RefundBtc instead of deadlocking forever in Wait!
                    let mut blockers = Vec::new();
                    blockers.extend(btc_dual_issues);
                    blockers.extend(btc_fresh_issues);
                    if file
                        .pending_intent
                        .as_ref()
                        .is_some_and(|i| i.kind == BtcPendingIntentKind::RefundBtc)
                    {
                        blockers.push(
                            "refund_btc intent is already pending; wait for refund tx or clear intent"
                                .into(),
                        );
                    }
                    if !blockers.is_empty() {
                        dec.notes.extend(blockers.clone());
                        dec.blockers = blockers.clone();
                        dec.action = BtcAction::Wait {
                            reason: blockers.join("; "),
                        };
                    } else if let Some((txid, vout)) = funding_outpoint_for_action(file, btc) {
                        dec.action = BtcAction::RefundBtc {
                            funding_txid: txid,
                            funding_vout: vout,
                            sats: file.public.sats,
                            locktime: file.public.locktime,
                        };
                    } else {
                        dec.action = BtcAction::Wait {
                            reason: format!(
                                "NOID claim deadline {} passed and BTC locktime reached, but funding outpoint unknown",
                                file.public.deadline_height
                            ),
                        };
                    }
                } else {
                    dec.action = BtcAction::Wait {
                        reason: format!(
                            "NOID claim deadline {} passed (call_height {call_height})",
                            file.public.deadline_height
                        ),
                    };
                }
            }
            ClaimHeight::OnTarget => match gates.rotation_guard(call_height) {
                RotationGuard::WaitForBoundary { blocks } => {
                    dec.notes.push(format!(
                        "T6 epoch rotation guard: {blocks} block(s) until Parano1d anchor rotates; waiting before proving (still OnTarget)"
                    ));
                    dec.action = BtcAction::Wait {
                        reason: format!(
                            "T6 rotation guard: wait {blocks} block(s) for epoch boundary before claiming NOID"
                        ),
                    };
                }
                RotationGuard::ProveNow => match gates.auth_boundary_guard(call_height) {
                    RotationGuard::WaitForBoundary { blocks } => {
                        dec.notes.push(format!(
                            "H-guard: {blocks} block(s) until Parano1d owner-authorization version boundary; waiting before proving (still OnTarget)"
                        ));
                        dec.action = BtcAction::Wait {
                            reason: format!(
                                "H-guard: wait {blocks} block(s) for owner-authorization version boundary before claiming NOID"
                            ),
                        };
                    }
                    RotationGuard::ProveNow => {
                        let (fee, blockers) =
                            noid_close_blockers(file, noid, now_unix, true, &mut dec.notes);
                        if !blockers.is_empty() {
                            dec.notes.extend(blockers.clone());
                            dec.action = BtcAction::Wait {
                                reason: format!("cannot claim NOID yet: {}", blockers.join("; ")),
                            };
                        } else {
                            dec.action = BtcAction::ClaimNoid {
                                call_height,
                                fee_micronoid: fee,
                                preimage: secret,
                            };
                        }
                    }
                },
            },
            ClaimHeight::LateButValid => {
                dec.notes.push(format!(
                    "WARNING: claim height {call_height} is within {} blocks of deadline {} (LateButValid); skipping T6 wait and claiming immediately",
                    params::CLAIM_TARGET_MARGIN,
                    file.public.deadline_height
                ));
                let (fee, blockers) =
                    noid_close_blockers(file, noid, now_unix, true, &mut dec.notes);
                if !blockers.is_empty() {
                    dec.notes.extend(blockers.clone());
                    dec.action = BtcAction::Wait {
                        reason: format!("cannot claim NOID yet: {}", blockers.join("; ")),
                    };
                } else {
                    dec.action = BtcAction::ClaimNoid {
                        call_height,
                        fee_micronoid: fee,
                        preimage: secret,
                    };
                }
            }
        }
        return dec;
    }

    // =========================================================================
    // PRIORITY 2: Normal Bob flow (no secret revealed yet)
    // =========================================================================
    let mut cur_phase = file.phase;

    // HIGH-3: If Alice's pre-finality funding disappeared in NoidFunded, drop cleanly back to Created.
    if cur_phase == BtcPhase::NoidFunded && !dec.observed_noid_final && noid_inst.is_none() {
        cur_phase = BtcPhase::Created;
        dec.next_phase = BtcPhase::Created;
    }

    if cur_phase == BtcPhase::Created {
        if noid_inst.is_some() {
            cur_phase = BtcPhase::NoidFunded;
            dec.next_phase = BtcPhase::NoidFunded;
            dec.notes.push("observed Alice's funded Parano1d HTLC".into());
        } else {
            let min_tip = effective_noid_tip(noid);
            let max_tip = max_noid_tip(noid);
            let noid_dual = noid_dual_node_issues(file, noid, gates, now_unix);
            // P1-2 (`B-H4`): Never transition to terminal Aborted on primary-only tip or with dual-node issues!
            if min_tip > file.public.lock_by_height && noid_dual.is_empty() {
                dec.next_phase = BtcPhase::Aborted;
                dec.clear_pending_intent = file.pending_intent.is_some();
                dec.action = BtcAction::Abort {
                    reason: format!(
                        "Alice did not fund NOID before lock_by_height {} (tip {min_tip})",
                        file.public.lock_by_height
                    ),
                };
                return dec;
            }
            if max_tip > file.public.lock_by_height {
                let mut blockers = noid_dual;
                blockers.push(format!(
                    "Parano1d tip (max {max_tip}, min {min_tip}) exceeded lock_by_height {} without clean dual-node agreement; refusing terminal abort",
                    file.public.lock_by_height
                ));
                dec.notes.extend(blockers.clone());
                dec.blockers = blockers.clone();
                dec.action = BtcAction::Wait {
                    reason: blockers.join("; "),
                };
                return dec;
            }
            dec.action = BtcAction::Wait {
                reason: "waiting for Alice to fund the Parano1d HTLC".into(),
            };
            return dec;
        }
    }

    if cur_phase == BtcPhase::NoidFunded {
        // P1-1 (`02:H1`): Promote Bob to BtcLocked when his BTC lock is seen (unconfirmed or confirmed)
        // so he never double-locks, BUT DO NOT permanently pin observed_funding_txid/vout until
        // confirmations >= 1 (so an RBF replacement T2 is tracked cleanly instead of pinning dead T1)!
        let seen_lock = match btc.primary.lock {
            BtcLockStatus::Confirmed {
                txid,
                vout,
                sats,
                confirmations,
                ..
            } if sats == file.public.sats && confirmations >= 1 => {
                Some((Some((hex::encode(txid), vout)), true))
            }
            BtcLockStatus::Unconfirmed { sats, .. } if sats == file.public.sats => {
                Some((None, false))
            }
            _ => None,
        };
        if let Some((confirmed_outpoint, is_confirmed)) = seen_lock {
            if btc_dual_issues.is_empty() {
                cur_phase = BtcPhase::BtcLocked;
                dec.next_phase = BtcPhase::BtcLocked;
                if let Some((txid, vout)) = confirmed_outpoint {
                    dec.observed_funding_txid = Some(txid);
                    dec.observed_funding_vout = Some(vout);
                }
                if file
                    .pending_intent
                    .as_ref()
                    .is_some_and(|i| i.kind == BtcPendingIntentKind::LockBtc)
                {
                    dec.clear_pending_intent = true;
                }
                dec.notes.push(if is_confirmed {
                    "observed Bob's confirmed BTC HTLC lock on-chain".into()
                } else {
                    "observed Bob's unconfirmed BTC HTLC lock in mempool (outpoint not pinned until confirmed)".into()
                });
            } else {
                dec.notes.extend(btc_dual_issues.clone());
                dec.blockers = btc_dual_issues.clone();
                dec.action = BtcAction::Wait {
                    reason: format!(
                        "refusing to promote to btc_locked while BTC dual-node check has issues: {}",
                        btc_dual_issues.join("; ")
                    ),
                };
                return dec;
            }
        }
    }

    if cur_phase == BtcPhase::NoidFunded {
        // Check lock_by_height expiry if no lock_btc intent is pending.
        // P1-2 (`B-H4`): Only transition to terminal Aborted when dual-node is clean AND min_tip > lock_by_height!
        let lock_pending = file
            .pending_intent
            .as_ref()
            .is_some_and(|i| i.kind == BtcPendingIntentKind::LockBtc);
        let min_tip = effective_noid_tip(noid);
        let eff_noid_max = max_noid_tip(noid);
        let noid_dual = noid_dual_node_issues(file, noid, gates, now_unix);
        if min_tip > file.public.lock_by_height && !lock_pending && noid_dual.is_empty() {
            dec.next_phase = BtcPhase::Aborted;
            dec.action = BtcAction::Abort {
                reason: format!(
                    "Parano1d tip {min_tip} passed lock_by_height {} before Bob locked BTC",
                    file.public.lock_by_height
                ),
            };
            return dec;
        }

        let mut blockers = Vec::new();
        if !file.equiv_verified {
            blockers.push(
                "equivalence proof (SHA-256 <-> Poseidon2b) is NOT verified (equiv_verified = false): refusing to lock BTC"
                    .into(),
            );
        }
        if noid_inst.is_none() {
            blockers.push("Parano1d HTLC instance not visible or ambiguous".into());
        }
        if !dec.observed_noid_final {
            blockers.push("Alice's Parano1d funding is not yet final (18 confirmations)".into());
        }
        if lock_pending {
            blockers.push(
                "lock_btc intent is already pending; wait for funding tx to appear or clear intent"
                    .into(),
            );
        }
        if eff_noid_max > file.public.lock_by_height {
            blockers.push(format!(
                "Parano1d tip {eff_noid_max} exceeds lock_by_height {}",
                file.public.lock_by_height
            ));
        }
        // CRITICAL-2: Enforce BTC locktime upper bound (btc_span <= t_b_offset_blocks) AND dynamic (I1)
        // against max(primary, second) Parano1d tip BEFORE recommending LockBtc!
        let btc_span = u64::from(file.public.locktime).saturating_sub(btc.conservative_tip_height());
        if btc_span > gates.t_b_offset_blocks {
            blockers.push(format!(
                "BTC locktime span {btc_span} exceeds profile maximum t_b_offset_blocks {}",
                gates.t_b_offset_blocks
            ));
        }
        if let Err(e) = gates.check_i1(file.public.deadline_height, eff_noid_max) {
            blockers.push(e.to_string());
        }
        match gates.rhs_i1_for_btc_span(btc_span) {
            Ok(needed) => {
                let avail = file.public.deadline_height.saturating_sub(eff_noid_max);
                if avail < needed {
                    blockers.push(format!(
                        "(I1) dynamic BTC span check failed: D - H_b = {avail} Parano1d blocks < needed {needed} for btc_span {btc_span}"
                    ));
                }
            }
            Err(e) => blockers.push(e.to_string()),
        }
        blockers.extend(noid_dual);
        blockers.extend(btc_dual_issues);
        blockers.extend(btc_fresh_issues);
        if let Err(e) = gates.check_i3_btc(btc.max_tip_height(), file.public.locktime) {
            blockers.push(e.to_string());
        }

        if !blockers.is_empty() {
            dec.notes.extend(blockers.clone());
            dec.blockers = blockers.clone();
            dec.action = BtcAction::Wait {
                reason: blockers.join("; "),
            };
        } else {
            dec.action = BtcAction::LockBtc {
                p2wsh_address: file.public.p2wsh_address.clone(),
                redeem_script_hex: file.public.redeem_script_hex.clone(),
                sats: file.public.sats,
                locktime: file.public.locktime,
            };
        }
        return dec;
    }

    // BtcLocked (Bob)
    if cur_phase == BtcPhase::BtcLocked {
        // P1-1 (`02:H1`): Once a matching funding outpoint (including an RBF replacement T2) is
        // confirmed and dual-node clean, adopt/pin it in the swap file!
        if btc_dual_issues.is_empty() {
            if let Some((txid, vout, _sats)) = confirmed_matching_btc_lock(file, btc) {
                if dec.observed_funding_txid.as_deref() != Some(txid.as_str())
                    || dec.observed_funding_vout != Some(vout)
                {
                    dec.observed_funding_txid = Some(txid);
                    dec.observed_funding_vout = Some(vout);
                    dec.notes.push("adopted confirmed BTC HTLC funding outpoint".into());
                }
            }
        }

        // 02:L1: Wait `gates.min_confirmations` before transitioning to terminal `BtcPhase::Refunded`!
        if btc.is_refund_final(gates.min_confirmations) && btc_dual_issues.is_empty() {
            dec.next_phase = BtcPhase::Refunded;
            dec.clear_pending_intent = file.pending_intent.is_some();
            dec.action = BtcAction::Done {
                reason: "BTC HTLC refund finalized".into(),
            };
            return dec;
        }
        if btc.is_confirmed_refunded() {
            let confs = btc.conservative_refund_confirmations().unwrap_or(1);
            let mut blockers = btc_dual_issues.clone();
            if confs < gates.min_confirmations {
                blockers.push(format!(
                    "BTC refund has {confs} confirmation(s), waiting for {} confirmations before finalizing",
                    gates.min_confirmations
                ));
            }
            let reason = if blockers.is_empty() {
                "BTC refund confirmed; waiting for finality".into()
            } else {
                dec.notes.extend(blockers.clone());
                dec.blockers = blockers.clone();
                blockers.join("; ")
            };
            dec.action = BtcAction::Wait { reason };
            return dec;
        }
        if matches!(btc.primary.lock, BtcLockStatus::Refunded { confirmed: false, .. }) {
            dec.action = BtcAction::Wait {
                reason: "BTC refund seen in mempool; waiting for confirmation".into(),
            };
            return dec;
        }

        let min_tip = btc.conservative_tip_height();
        if min_tip >= u64::from(file.public.locktime) {
            let mut blockers = Vec::new();
            blockers.extend(btc_dual_issues);
            blockers.extend(btc_fresh_issues);
            if file
                .pending_intent
                .as_ref()
                .is_some_and(|i| i.kind == BtcPendingIntentKind::RefundBtc)
            {
                blockers.push(
                    "refund_btc intent is already pending; wait for refund tx or clear intent"
                        .into(),
                );
            }
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
                dec.action = BtcAction::Wait {
                    reason: blockers.join("; "),
                };
            } else if let Some((txid, vout)) = funding_outpoint_for_action(file, btc) {
                if matches!(btc.primary.lock, BtcLockStatus::Claimed { confirmed: false, .. }) {
                    dec.notes.push(
                        "unconfirmed conflicting claim in mempool without verified preimage; proceeding with competing RBF refund at T_b"
                            .into(),
                    );
                }
                dec.action = BtcAction::RefundBtc {
                    funding_txid: txid,
                    funding_vout: vout,
                    sats: file.public.sats,
                    locktime: file.public.locktime,
                };
            } else {
                dec.action = BtcAction::Wait {
                    reason: "BTC locktime reached, but funding outpoint (txid:vout) is unknown"
                        .into(),
                };
            }
            return dec;
        }

        dec.action = BtcAction::Wait {
            reason: format!(
                "BTC locked; waiting for Alice reveal or BTC locktime {} (current tip {min_tip})",
                file.public.locktime
            ),
        };
        return dec;
    }

    dec.action = BtcAction::Wait {
        reason: format!("waiting in phase {}", file.phase),
    };
    dec
}

// ---------------------------------------------------------------- state persistence mutation

/// Apply `decision` to `file` in place (used by `swap-cli btc tick --write`).
/// Auto-clears `pending_intent` whenever `clear_pending_intent`, `learned_secret.is_some()`,
/// `next_phase == BtcClaimed`, `next_phase.is_terminal()`, or the existing intent is no longer valid
/// in `next_phase` so Bob's learned secret is never lost on `save()`.
pub fn apply_decision(
    file: &mut BtcSwapFile,
    decision: &BtcDecision,
    now_unix: u64,
) -> Result<(), SwapFileError> {
    let old_phase = file.phase;
    file.phase = decision.next_phase;

    if let (Some(txid), Some(vout)) = (
        &decision.observed_funding_txid,
        decision.observed_funding_vout,
    ) {
        file.observed_funding_txid = Some(txid.clone());
        file.observed_funding_vout = Some(vout);
    }
    file.noid_funded_at_height = decision.observed_noid_funded_height;
    file.noid_funded_slot = decision.observed_noid_slot;
    file.noid_funded_creation_id = decision.observed_noid_creation_id;
    file.noid_funded_final = decision.observed_noid_final;
    // C6 (`02:L2`): Unconditionally sync `noid_closed_at_height` so reorgs clear stale close heights!
    file.noid_closed_at_height = decision.observed_noid_closed_height;

    // P0-2: Always persist the latest engine verdict so UI/deposit QR never see stale Lock state!
    file.last_verdict = Some(BtcLastVerdict {
        action: decision.action.kind().to_string(),
        reason: decision.action.reason().map(str::to_string),
        blockers: decision.blockers.clone(),
        noid_tip: decision.observed_noid_tip,
        checked_at: now_unix,
        btc_tip: decision.observed_btc_tip,
    });

    let mut learned_new_secret = false;
    if let Some(secret) = decision.learned_secret {
        if file.revealed_secret_hex.is_none() {
            file.revealed_secret_hex = Some(hex::encode(secret));
            learned_new_secret = true;
        }
    }

    let intent_now_illegal = file
        .pending_intent
        .as_ref()
        .is_some_and(|i| file.check_intent_allowed(i.kind).is_err());
    if decision.clear_pending_intent
        || learned_new_secret
        || file.phase.is_terminal()
        || intent_now_illegal
    {
        if file.pending_intent.take().is_some() {
            file.record_history("pending_intent_cleared", old_phase, file.phase, now_unix);
        }
    }

    if old_phase != file.phase {
        file.record_history(
            format!("phase_{}_to_{}", old_phase.as_str(), file.phase.as_str()),
            old_phase,
            file.phase,
            now_unix,
        );
    } else if learned_new_secret {
        file.record_history("secret_learned", old_phase, file.phase, now_unix);
    }

    file.validate()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::btc_params::{BtcProfileName, BTC_REGTEST, BTC_SIGNET};
    use crate::btc_swapfile::{BtcBobTerms, BtcPendingIntent, BtcSwapBuildArgs, BtcSwapPublic};
    use crate::btckey::parse_pubkey;
    use crate::params::ContractVersion;
    use crate::secret::Variant;
    use crate::swapfile::{KdfParams, Passphrase};
    use crate::watch::btc::BtcNodeSnapshot;
    use crate::watch::NoidInstance;

    const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const PUB_2G: &str = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
    const NOW: u64 = 1_700_000_100;

    fn make_pair(profile: BtcProfileName, equiv_verified: bool) -> (BtcSwapFile, BtcSwapFile, Secret) {
        let cast = htlc_harness::Cast::new();
        let secret = Secret::from_bytes(htlc_harness::seq_bytes(0x77));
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
        let pass = Passphrase::new("test-passphrase-engine");
        let alice = BtcSwapFile::new_alice(
            public.clone(),
            &secret,
            &pass,
            &KdfParams::fast_for_tests(),
            NOW,
        )
        .unwrap();
        let terms = BtcBobTerms {
            profile,
            variant: Some(Variant::Raw),
            contract_version: Some(ContractVersion::V1),
            bob_noid: cast.bob,
            amount_micronoid: 10_000_000,
            sats: 100_000,
            locktime: 250_000,
            alice_btc_pubkey: parse_pubkey(PUB_G).unwrap(),
            bob_btc_pubkey: parse_pubkey(PUB_2G).unwrap(),
        };
        let (rsha, img) = if equiv_verified && profile != BtcProfileName::BtcRegtest {
            (
                Some("aa".repeat(32)),
                Some(hex::encode(crate::params::EQUIV_IMAGE_ID)),
            )
        } else {
            (None, None)
        };
        let bob = BtcSwapFile::new_bob(public, &terms, rsha, img, equiv_verified, NOW).unwrap();
        (alice, bob, secret)
    }

    fn noid_obs(tip: u64, funded: bool, dual: bool) -> NoidObservation {
        let inst = NoidInstance {
            slot_index: 7,
            creation_id: 99,
            amount_micronoid: 10_000_000,
        };
        let make = || NoidObservation {
            observed_at: Some(NOW),
            tip,
            next_call_height: tip + 1,
            epoch_anchor: Some([0x33; 32]),
            fee_floor: Some(5_800),
            fee_estimate_1_1: Some(6_000),
            instance: funded.then(|| inst.clone()),
            instance_matches_opening: funded.then_some(true),
            instances: if funded {
                vec![NoidInstanceStatus {
                    instance: inst.clone(),
                    matches_opening: Some(true),
                    active_authority: Some("o1claim".into()),
                }]
            } else {
                Vec::new()
            },
            instance_count: usize::from(funded),
            tip_time: Some(NOW - 10),
            ..Default::default()
        };
        let mut o = make();
        if dual {
            o.second = Some(Box::new(make()));
        }
        o
    }

    fn btc_obs(
        profile: BtcProfileName,
        tip_height: u64,
        lock: BtcLockStatus,
        dual: bool,
    ) -> BtcObservation {
        let gen = profile.network().genesis_hash().to_string();
        let snap = BtcNodeSnapshot {
            genesis_hash: gen,
            tip_height,
            tip_hash: "aa".repeat(32),
            tip_time: NOW - 60,
            observed_at: NOW,
            block_hash_at_common: None,
            lock,
            fee_rate_sat_vb: Some(5),
        };
        BtcObservation {
            primary: snap.clone(),
            second: dual.then_some(snap),
            second_error: None,
            single_node_ok: false,
        }
    }

    #[test]
    fn alice_never_promotes_to_btc_locked_when_dual_node_has_issues_and_enforces_cutoff() {
        let (mut alice, _, _secret) = make_pair(BtcProfileName::BtcSignet, true);
        alice.phase = BtcPhase::NoidFunded;

        let lock = BtcLockStatus::Confirmed {
            txid: [0x11; 32],
            vout: 0,
            sats: 100_000,
            confirmations: 3,
            block_height: 249_980,
        };

        // Missing second node on signet -> MUST NOT promote to BtcLocked!
        let bad_btc = btc_obs(BtcProfileName::BtcSignet, 249_982, lock.clone(), false);
        let d1 = decide(&alice, &noid_obs(300_030, true, true), &bad_btc, NOW);
        assert_eq!(d1.next_phase, BtcPhase::NoidFunded);
        assert!(matches!(d1.action, BtcAction::Wait { .. }));

        // Clean dual-node, 3 confs, tip = 249_994 (249_994 + 6 = 250_000 <= 250_000, INFO-1 inclusive cutoff!) -> RevealBtc!
        let ok_btc = btc_obs(BtcProfileName::BtcSignet, 249_994, lock.clone(), true);
        let d2 = decide(&alice, &noid_obs(300_030, true, true), &ok_btc, NOW);
        assert_eq!(d2.next_phase, BtcPhase::BtcLocked);
        assert!(matches!(d2.action, BtcAction::RevealBtc { .. }));

        // Past cutoff: tip = 249_995 (249_995 + 6 = 250_001 > 250_000) -> REFUSED (Wait)!
        let late_btc = btc_obs(BtcProfileName::BtcSignet, 249_995, lock, true);
        let d3 = decide(&alice, &noid_obs(300_030, true, true), &late_btc, NOW);
        assert!(matches!(d3.action, BtcAction::Wait { .. }));

        // Once Parano1d tip reaches deadline -> RefundNoid!
        let d4 = decide(
            &alice,
            &noid_obs(alice.public.deadline_height, true, true),
            &late_btc,
            NOW,
        );
        assert!(matches!(d4.action, BtcAction::RefundNoid { .. }));
    }

    #[test]
    fn bob_refuses_lock_without_equiv_verified_and_extracts_secret_from_either_node_clearing_intent() {
        // 1. Bob with equiv_verified = false refuses LockBtc even when everything else is ready.
        let (_, mut bob_unv, _) = make_pair(BtcProfileName::BtcRegtest, false);
        bob_unv.phase = BtcPhase::NoidFunded;
        bob_unv.noid_funded_at_height = Some(300_005);
        bob_unv.noid_funded_final = true;
        let d_unv = decide(
            &bob_unv,
            &noid_obs(300_025, true, false),
            &btc_obs(BtcProfileName::BtcRegtest, 249_990, BtcLockStatus::Missing, false),
            NOW,
        );
        assert!(matches!(d_unv.action, BtcAction::Wait { ref reason } if reason.contains("equiv_verified")));

        // 2. Bob with equiv_verified = true and valid BTC span (15 <= 18) -> LockBtc!
        let (_, mut bob, secret) = make_pair(BtcProfileName::BtcSignet, true);
        bob.phase = BtcPhase::NoidFunded;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_final = true;
        let d_lock = decide(
            &bob,
            &noid_obs(300_025, true, true),
            &btc_obs(BtcProfileName::BtcSignet, 249_985, BtcLockStatus::Missing, true),
            NOW,
        );
        assert!(matches!(d_lock.action, BtcAction::LockBtc { .. }), "{d_lock:?}");

        // CRITICAL-2: Bob refuses LockBtc when btc_span (20) > t_b_offset_blocks (18)!
        let d_span = decide(
            &bob,
            &noid_obs(300_025, true, true),
            &btc_obs(BtcProfileName::BtcSignet, 249_980, BtcLockStatus::Missing, true),
            NOW,
        );
        assert!(
            matches!(d_span.action, BtcAction::Wait { ref reason } if reason.contains("t_b_offset_blocks")),
            "{d_span:?}"
        );

        // 3. Bob in BtcLocked with pending refund_btc intent; primary censors, second shows UNCONFIRMED claim!
        bob.phase = BtcPhase::BtcLocked;
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);
        bob.pending_intent = Some(BtcPendingIntent {
            kind: BtcPendingIntentKind::RefundBtc,
            created_at: NOW,
            note: None,
        });
        let mut censored_btc = btc_obs(BtcProfileName::BtcSignet, 250_000, BtcLockStatus::Missing, true);
        censored_btc.second.as_mut().unwrap().lock = BtcLockStatus::Claimed {
            txid: [0x22; 32],
            confirmed: false,
            revealed_secret: *secret.bytes(),
            preimage_valid: true,
        };
        // Pick a Parano1d tip far from epoch rotation boundary (300_030: child 300_031, anchor 299_952, 66 blocks left).
        let d_claim = decide(&bob, &noid_obs(300_030, true, true), &censored_btc, NOW);
        assert_eq!(d_claim.next_phase, BtcPhase::BtcClaimed);
        assert_eq!(d_claim.learned_secret, Some(*secret.bytes()));
        assert!(d_claim.clear_pending_intent);
        assert!(matches!(d_claim.action, BtcAction::ClaimNoid { .. }));

        // apply_decision auto-clears refund_btc and persists revealed_secret_hex validly!
        apply_decision(&mut bob, &d_claim, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::BtcClaimed);
        assert!(bob.pending_intent.is_none());
        assert_eq!(bob.revealed_secret_bytes(), Some(*secret.bytes()));
    }

    #[test]
    fn high2_high3_medium2_medium3_audit_regressions() {
        let (mut alice, mut bob, secret) = make_pair(BtcProfileName::BtcSignet, true);

        // HIGH-3: Pre-finality reorg removing funded instance resets height/slot and drops back to Created.
        bob.phase = BtcPhase::NoidFunded;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.noid_funded_final = false;
        let d_reorg = decide(
            &bob,
            &noid_obs(300_015, false, true),
            &btc_obs(BtcProfileName::BtcSignet, 249_985, BtcLockStatus::Missing, true),
            NOW,
        );
        assert_eq!(d_reorg.next_phase, BtcPhase::Created);
        assert_eq!(d_reorg.observed_noid_funded_height, None);
        assert_eq!(d_reorg.observed_noid_slot, None);
        assert!(!d_reorg.observed_noid_final);

        // HIGH-3: Pre-finality slot/creation_id change resets finality clock.
        let mut moved_noid = noid_obs(300_025, true, true);
        moved_noid.instances[0].instance.slot_index = 42;
        moved_noid.second.as_mut().unwrap().instances[0].instance.slot_index = 42;
        let d_moved = decide(
            &bob,
            &moved_noid,
            &btc_obs(BtcProfileName::BtcSignet, 249_985, BtcLockStatus::Missing, true),
            NOW,
        );
        assert_eq!(d_moved.observed_noid_funded_height, Some(300_025));
        assert_eq!(d_moved.observed_noid_slot, Some(42));
        assert!(!d_moved.observed_noid_final, "must NOT mark final on relocated instance");

        // HIGH-2: Terminal Settled for Bob requires 18-block finality + dual-node agreement, AND works past D!
        bob.phase = BtcPhase::BtcClaimed;
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));
        bob.noid_funded_final = true;
        let close_h = bob.public.deadline_height - 5;
        let mut noid_close_unfinal = noid_obs(close_h + 10, false, true);
        noid_close_unfinal.confirmed_tx = Some(crate::watch::ConfirmedTx {
            txid: "aa".repeat(32),
            height: close_h,
        });
        let btc_claimed = btc_obs(
            BtcProfileName::BtcSignet,
            249_990,
            BtcLockStatus::Claimed {
                txid: [0x22; 32],
                confirmed: true,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            true,
        );
        let d_unfinal = decide(&bob, &noid_close_unfinal, &btc_claimed, NOW);
        assert_eq!(d_unfinal.next_phase, BtcPhase::BtcClaimed, "must NOT settle before 18-block finality");
        assert!(matches!(d_unfinal.action, BtcAction::Wait { .. }));

        // At tip >= deadline_height (close_h + 18 = D + 13), Bob's confirmed_tx at close_h < D MUST settle!
        let mut noid_close_final = noid_obs(close_h + 18, false, true);
        noid_close_final.confirmed_tx = Some(crate::watch::ConfirmedTx {
            txid: "aa".repeat(32),
            height: close_h,
        });
        let d_final = decide(&bob, &noid_close_final, &btc_claimed, NOW);
        assert_eq!(d_final.next_phase, BtcPhase::Settled);
        assert!(matches!(d_final.action, BtcAction::Done { .. }));

        // MEDIUM-2: Alice in BtcClaimed whose BTC claim was evicted recovers NOID at deadline!
        alice.phase = BtcPhase::BtcClaimed;
        alice.noid_funded_final = true;
        let d_evict_alice = decide(
            &alice,
            &noid_obs(alice.public.deadline_height, true, true),
            &btc_obs(BtcProfileName::BtcSignet, 250_005, BtcLockStatus::Missing, true),
            NOW,
        );
        assert!(matches!(d_evict_alice.action, BtcAction::RefundNoid { .. }), "{d_evict_alice:?}");

        // MEDIUM-2: Bob in TooLate with unconfirmed BTC claim evicted at T_b -> RefundBtc!
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);
        let d_evict_bob = decide(
            &bob,
            &noid_obs(bob.public.deadline_height, true, true),
            &btc_obs(
                BtcProfileName::BtcSignet,
                250_000,
                BtcLockStatus::Confirmed {
                    txid: [0x11; 32],
                    vout: 0,
                    sats: 100_000,
                    confirmations: 10,
                    block_height: 249_991,
                },
                true,
            ),
            NOW,
        );
        assert!(matches!(d_evict_bob.action, BtcAction::RefundBtc { .. }), "{d_evict_bob:?}");

        // MEDIUM-3 & P1-9: Missing epoch_anchor or fee_floor > max_fee on BOTH nodes blocks ClaimNoid,
        // while primary-only lies with a healthy second node fall back and allow Bob's urgent ClaimNoid!
        let mut no_anchor_both = noid_obs(300_030, true, true);
        no_anchor_both.epoch_anchor = None;
        no_anchor_both.second.as_mut().unwrap().epoch_anchor = None;
        let d_no_anc = decide(&bob, &no_anchor_both, &btc_claimed, NOW);
        assert!(matches!(d_no_anc.action, BtcAction::Wait { ref reason } if reason.contains("epoch_anchor")));

        let mut no_anchor_primary_only = noid_obs(300_030, true, true);
        no_anchor_primary_only.epoch_anchor = None;
        let d_no_anc_fb = decide(&bob, &no_anchor_primary_only, &btc_claimed, NOW);
        assert!(matches!(d_no_anc_fb.action, BtcAction::ClaimNoid { .. }), "{d_no_anc_fb:?}");

        let mut high_floor_both = noid_obs(300_030, true, true);
        high_floor_both.fee_floor = Some(bob.public.max_fee_micronoid + 1);
        high_floor_both.second.as_mut().unwrap().fee_floor = Some(bob.public.max_fee_micronoid + 1);
        let d_floor = decide(&bob, &high_floor_both, &btc_claimed, NOW);
        assert!(matches!(d_floor.action, BtcAction::Wait { ref reason } if reason.contains("fee floor")));

        let mut high_floor_primary_only = noid_obs(300_030, true, true);
        high_floor_primary_only.fee_floor = Some(bob.public.max_fee_micronoid + 1);
        let d_floor_fb = decide(&bob, &high_floor_primary_only, &btc_claimed, NOW);
        assert!(matches!(d_floor_fb.action, BtcAction::ClaimNoid { .. }), "{d_floor_fb:?}");
    }

    #[test]
    fn bob_t6_rotation_guard_waits_when_on_target_and_refunds_at_locktime() {
        let (_, mut bob, secret) = make_pair(BtcProfileName::BtcRegtest, true);
        bob.phase = BtcPhase::BtcLocked;
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);

        // Near epoch boundary: 144 * 2084 = 300_096, so child_height = 300_095 has 2 blocks until rotation (<= 4)!
        let tip_near_rot = 300_094;
        assert!(matches!(
            BTC_REGTEST.rotation_guard(tip_near_rot + 1),
            RotationGuard::WaitForBoundary { .. }
        ));
        let claim_btc = btc_obs(
            BtcProfileName::BtcRegtest,
            249_990,
            BtcLockStatus::Claimed {
                txid: [0x22; 32],
                confirmed: false,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            false,
        );
        let d_t6 = decide(&bob, &noid_obs(tip_near_rot, true, false), &claim_btc, NOW);
        assert_eq!(d_t6.learned_secret, Some(*secret.bytes()));
        assert!(matches!(d_t6.action, BtcAction::Wait { ref reason } if reason.contains("T6")));

        // RefundBtc once btc_tip >= locktime (250_000) and dual-node clean (even with bogus unconfirmed claim!)
        let bogus_claim = btc_obs(
            BtcProfileName::BtcRegtest,
            250_000,
            BtcLockStatus::Claimed {
                txid: [0x33; 32],
                confirmed: false,
                revealed_secret: [0x99; 32], // bogus preimage
                preimage_valid: false,
            },
            false,
        );
        let d_ref = decide(&bob, &noid_obs(300_030, true, false), &bogus_claim, NOW);
        assert!(matches!(d_ref.action, BtcAction::RefundBtc { .. }), "{d_ref:?}");

        // Terminal preservation check
        for term in [BtcPhase::Settled, BtcPhase::Refunded, BtcPhase::Aborted, BtcPhase::Lost] {
            let mut f = bob.clone();
            f.phase = term;
            let d = decide(&f, &noid_obs(300_030, true, false), &claim_btc, NOW);
            assert_eq!(d.next_phase, term);
            assert!(matches!(d.action, BtcAction::Done { .. }));
        }
    }

    #[test]
    fn signet_gates_constant_sanity() {
        assert!(BTC_SIGNET.validate().is_ok());
    }

    // ------------------------------------------------------------ v0.8.2 Security Regressions

    #[test]
    fn v082_p0_2_persists_last_verdict_even_on_wait_bob_unsafe() {
        let p = BtcProfileName::BtcSignet;
        let (_, mut bob, _) = make_pair(p, true);
        bob.phase = BtcPhase::NoidFunded;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.noid_funded_final = true;

        // Span 4000 blocks exceeds signet max (18) -> engine returns Wait ("Bob unsafe")
        // AND `apply_decision` MUST persist `last_verdict` with action="wait" & non-empty blockers!
        let d_unsafe = decide(
            &bob,
            &noid_obs(300_025, true, true),
            &btc_obs(p, 246_000, BtcLockStatus::Missing, true),
            NOW,
        );
        assert_eq!(d_unsafe.action.kind(), "wait");
        apply_decision(&mut bob, &d_unsafe, NOW).unwrap();
        let v = bob.last_verdict.as_ref().expect("last_verdict must be persisted on Wait");
        assert_eq!(v.action, "wait");
        assert!(v.reason.as_deref().unwrap_or("").contains("t_b_offset_blocks"));
        assert!(!v.blockers.is_empty());
        assert_eq!(v.noid_tip, 300_025);
        assert_eq!(v.btc_tip, Some(246_000));
        assert_eq!(v.checked_at, NOW);

        // Safe span (15 <= 18) -> action="lock_btc", empty blockers.
        let d_safe = decide(
            &bob,
            &noid_obs(300_025, true, true),
            &btc_obs(p, 249_985, BtcLockStatus::Missing, true),
            NOW + 5,
        );
        assert_eq!(d_safe.action.kind(), "lock_btc");
        apply_decision(&mut bob, &d_safe, NOW + 5).unwrap();
        let v2 = bob.last_verdict.as_ref().unwrap();
        assert_eq!(v2.action, "lock_btc");
        assert!(v2.blockers.is_empty());
        assert_eq!(v2.checked_at, NOW + 5);
    }

    #[test]
    fn v082_p1_1_bob_does_not_pin_unconfirmed_t1_and_adopts_confirmed_rbf_t2() {
        let p = BtcProfileName::BtcSignet;
        let (mut alice, mut bob, secret) = make_pair(p, true);
        for f in [&mut alice, &mut bob] {
            f.phase = BtcPhase::NoidFunded;
            f.noid_funded_at_height = Some(300_005);
            f.noid_funded_final = true;
            f.noid_funded_slot = Some(7);
            f.noid_funded_creation_id = Some(99);
        }
        let n = noid_obs(300_030, true, true);
        let t1 = BtcLockStatus::Unconfirmed {
            txid: [0x11; 32],
            vout: 0,
            sats: 100_000,
        };
        let o1 = btc_obs(p, 249_980, t1, true);
        let d_bob1 = decide(&bob, &n, &o1, NOW);
        apply_decision(&mut bob, &d_bob1, NOW).unwrap();
        // Bob moves to BtcLocked so he won't double-lock, but MUST NOT pin unconfirmed T1!
        assert_eq!(bob.phase, BtcPhase::BtcLocked);
        assert!(
            bob.observed_funding_txid.is_none() && bob.observed_funding_vout.is_none(),
            "unconfirmed T1 must not be pinned: {:?}",
            bob.observed_funding_txid
        );

        // RBF replacement T2 confirms -> Bob adopts T2's confirmed outpoint cleanly!
        let t2 = BtcLockStatus::Confirmed {
            txid: [0x22; 32],
            vout: 1,
            sats: 100_000,
            confirmations: 2,
            block_height: 249_982,
        };
        let d_bob2 = decide(&bob, &n, &btc_obs(p, 249_983, t2, true), NOW);
        apply_decision(&mut bob, &d_bob2, NOW).unwrap();
        assert_eq!(bob.observed_funding_txid.as_deref(), Some("22".repeat(32).as_str()));
        assert_eq!(bob.observed_funding_vout, Some(1));

        // Legacy file with T1 already pinned ALSO adopts confirmed T2 once watcher discovers it!
        let mut legacy = bob.clone();
        legacy.observed_funding_txid = Some("11".repeat(32));
        legacy.observed_funding_vout = Some(0);
        let d_leg = decide(
            &legacy,
            &n,
            &btc_obs(
                p,
                249_984,
                BtcLockStatus::Confirmed {
                    txid: [0x22; 32],
                    vout: 0,
                    sats: 100_000,
                    confirmations: 3,
                    block_height: 249_982,
                },
                true,
            ),
            NOW,
        );
        apply_decision(&mut legacy, &d_leg, NOW).unwrap();
        assert_eq!(legacy.observed_funding_txid.as_deref(), Some("22".repeat(32).as_str()));

        // Edited outpoint file loads & unblinds Bob (inject3.py regression)
        let path = std::env::temp_dir().join(format!("v082-audit3-{}.json", std::process::id()));
        legacy.observed_funding_txid = Some("11".repeat(32));
        legacy.save(&path).unwrap();
        let txt = std::fs::read_to_string(&path)
            .unwrap()
            .replace(&"11".repeat(32), &"22".repeat(32));
        std::fs::write(&path, txt).unwrap();
        let mut reloaded = BtcSwapFile::load(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        let claimed = BtcLockStatus::Claimed {
            txid: [0x33; 32],
            confirmed: true,
            revealed_secret: *secret.bytes(),
            preimage_valid: true,
        };
        let d_cl = decide(&reloaded, &noid_obs(300_100, true, true), &btc_obs(p, 249_990, claimed, true), NOW);
        apply_decision(&mut reloaded, &d_cl, NOW).unwrap();
        assert_eq!(reloaded.revealed_secret_bytes(), Some(*secret.bytes()));
        assert!(matches!(d_cl.action, BtcAction::ClaimNoid { .. }));
    }

    #[test]
    fn v082_p1_2_single_lying_primary_noid_tip_never_aborts_btc_swap() {
        let p = BtcProfileName::BtcSignet;
        let (alice, mut bob, secret) = make_pair(p, true);
        let lock_by = alice.public.lock_by_height;

        // Primary lies tip = lock_by + 10, second honestly reports tip = lock_by - 20.
        let mut lying_noid = noid_obs(lock_by - 20, false, true);
        lying_noid.tip = lock_by + 10;
        lying_noid.next_call_height = lock_by + 11;

        let empty_btc = btc_obs(p, 249_985, BtcLockStatus::Missing, true);

        // 1. Alice in Created: MUST NOT terminally abort (and MUST NOT fund)!
        let d_a = decide(&alice, &lying_noid, &empty_btc, NOW);
        assert_eq!(d_a.next_phase, BtcPhase::Created);
        assert!(matches!(d_a.action, BtcAction::Wait { .. }), "{d_a:?}");

        // 2. Bob in Created: MUST NOT terminally abort!
        let d_b1 = decide(&bob, &lying_noid, &empty_btc, NOW);
        assert_eq!(d_b1.next_phase, BtcPhase::Created);
        assert!(matches!(d_b1.action, BtcAction::Wait { .. }), "{d_b1:?}");

        // 3. Bob in NoidFunded: MUST NOT terminally abort (and MUST NOT lock)!
        bob.phase = BtcPhase::NoidFunded;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.noid_funded_final = true;
        let mut lying_funded = noid_obs(lock_by - 20, true, true);
        lying_funded.tip = lock_by + 10;
        lying_funded.next_call_height = lock_by + 11;
        let d_b2 = decide(&bob, &lying_funded, &empty_btc, NOW);
        assert_eq!(d_b2.next_phase, BtcPhase::NoidFunded);
        assert!(matches!(d_b2.action, BtcAction::Wait { .. }), "{d_b2:?}");

        // 4. Bob post-secret (BtcClaimed): primary lies tip = D, second shows open -> MUST still offer ClaimNoid!
        bob.phase = BtcPhase::BtcClaimed;
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));
        let mut lying_d = noid_obs(300_030, true, true);
        lying_d.tip = bob.public.deadline_height;
        lying_d.next_call_height = bob.public.deadline_height + 1;
        let claimed_btc = btc_obs(
            p,
            249_990,
            BtcLockStatus::Claimed {
                txid: [0x33; 32],
                confirmed: true,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            true,
        );
        let d_claim = decide(&bob, &lying_d, &claimed_btc, NOW);
        assert!(matches!(d_claim.action, BtcAction::ClaimNoid { .. }), "{d_claim:?}");
    }

    #[test]
    fn v082_l1_one_conf_btc_refund_not_terminal_and_reorg_to_claim_extracts_secret() {
        let p = BtcProfileName::BtcSignet; // min_confirmations = 3
        let (_, mut bob, secret) = make_pair(p, true);
        bob.phase = BtcPhase::BtcLocked;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_final = true;
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);
        let n = noid_obs(300_100, true, true);

        // 1 confirmation (< 3): MUST NOT become terminal `Refunded`!
        let ref_1 = BtcLockStatus::Refunded {
            txid: [0x44; 32],
            confirmed: true,
            confirmations: Some(1),
        };
        let d1 = decide(&bob, &n, &btc_obs(p, 250_001, ref_1, true), NOW);
        apply_decision(&mut bob, &d1, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::BtcLocked);
        assert!(matches!(d1.action, BtcAction::Wait { .. }), "{d1:?}");

        // 1-block reorg replaces Bob's refund with Alice's claim -> Bob learns secret and gets ClaimNoid!
        let claimed = BtcLockStatus::Claimed {
            txid: [0x33; 32],
            confirmed: true,
            revealed_secret: *secret.bytes(),
            preimage_valid: true,
        };
        let d_reorg = decide(&bob, &n, &btc_obs(p, 250_002, claimed, true), NOW);
        assert_eq!(d_reorg.learned_secret, Some(*secret.bytes()));
        assert!(matches!(d_reorg.action, BtcAction::ClaimNoid { .. }), "{d_reorg:?}");

        // Once 3 confirmations reached -> terminal Refunded!
        let ref_3 = BtcLockStatus::Refunded {
            txid: [0x44; 32],
            confirmed: true,
            confirmations: Some(3),
        };
        let d3 = decide(&bob, &n, &btc_obs(p, 250_003, ref_3, true), NOW);
        apply_decision(&mut bob, &d3, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::Refunded);
        assert!(matches!(d3.action, BtcAction::Done { .. }));
    }

    #[test]
    fn v082_c6_reorg_clears_noid_closed_at_height_and_restarts_finality_count() {
        let p = BtcProfileName::BtcSignet;
        let (_, mut bob, secret) = make_pair(p, true);
        bob.phase = BtcPhase::BtcClaimed;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_final = true;
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));
        let claimed_btc = btc_obs(
            p,
            249_990,
            BtcLockStatus::Claimed {
                txid: [0x33; 32],
                confirmed: true,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            true,
        );

        // First disappearance at 300_100: records noid_closed_at_height = Some(300_100), stays BtcClaimed.
        let d1 = decide(&bob, &noid_obs(300_100, false, true), &claimed_btc, NOW);
        apply_decision(&mut bob, &d1, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::BtcClaimed);
        assert_eq!(bob.noid_closed_at_height, Some(300_100));

        // Reorg restores instance at 300_101 -> MUST clear noid_closed_at_height to None!
        let d2 = decide(&bob, &noid_obs(300_101, true, true), &claimed_btc, NOW);
        apply_decision(&mut bob, &d2, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::BtcClaimed);
        assert_eq!(bob.noid_closed_at_height, None);

        // Still live at 300_118 -> still None.
        let d3 = decide(&bob, &noid_obs(300_118, true, true), &claimed_btc, NOW);
        apply_decision(&mut bob, &d3, NOW).unwrap();
        assert_eq!(bob.noid_closed_at_height, None);

        // Disappears again at 300_119 -> MUST NOT settle immediately (fresh 18-block count from 300_119)!
        let d4 = decide(&bob, &noid_obs(300_119, false, true), &claimed_btc, NOW);
        apply_decision(&mut bob, &d4, NOW).unwrap();
        assert_eq!(bob.phase, BtcPhase::BtcClaimed);
        assert_eq!(bob.noid_closed_at_height, Some(300_119));
        assert!(matches!(d4.action, BtcAction::Wait { .. }), "{d4:?}");
    }

    #[test]
    fn v082_p1_5_bob_in_btc_claimed_can_hold_refund_intent_and_refund_after_evicted_claim() {
        let p = BtcProfileName::BtcSignet;
        let (_, mut bob, secret) = make_pair(p, true);
        bob.phase = BtcPhase::BtcClaimed;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_final = true;
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.observed_funding_txid = Some("11".repeat(32));
        bob.observed_funding_vout = Some(0);
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));

        let unspent_btc = btc_obs(
            p,
            250_000,
            BtcLockStatus::Confirmed {
                txid: [0x11; 32],
                vout: 0,
                sats: 100_000,
                confirmations: 10,
                block_height: 249_991,
            },
            true,
        );
        let past_d = noid_obs(bob.public.deadline_height + 2, true, true);
        let d_ref = decide(&bob, &past_d, &unspent_btc, NOW);
        assert!(matches!(d_ref.action, BtcAction::RefundBtc { .. }), "{d_ref:?}");

        // Setting RefundBtc pending intent in BtcClaimed is valid and preserved across ticks until refund finalizes!
        bob.pending_intent = Some(BtcPendingIntent {
            kind: BtcPendingIntentKind::RefundBtc,
            created_at: NOW,
            note: None,
        });
        assert!(bob.validate().is_ok());
        let d_wait = decide(&bob, &past_d, &unspent_btc, NOW);
        assert!(matches!(d_wait.action, BtcAction::Wait { ref reason } if reason.contains("refund_btc intent is already pending")));
        apply_decision(&mut bob, &d_wait, NOW).unwrap();
        assert_eq!(bob.pending_intent.as_ref().map(|i| i.kind), Some(BtcPendingIntentKind::RefundBtc));
    }

    #[test]
    fn v082_phase2_p1_9_bob_claims_noid_when_primary_hides_instance_or_lies_freshness_fee_anchor() {
        let p = BtcProfileName::BtcSignet;
        let (mut alice, mut bob, secret) = make_pair(p, true);
        bob.phase = BtcPhase::BtcClaimed;
        bob.noid_funded_at_height = Some(300_005);
        bob.noid_funded_final = true;
        bob.noid_funded_slot = Some(7);
        bob.noid_funded_creation_id = Some(99);
        bob.revealed_secret_hex = Some(hex::encode(secret.bytes()));

        let btc_claimed = btc_obs(
            p,
            249_990,
            BtcLockStatus::Claimed {
                txid: [0x22; 32],
                confirmed: true,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            true,
        );

        // 1. Primary hides NOID instance (`instances: []`), omits `epoch_anchor`, omits/stales `tip_time`,
        //    and lies `fee_floor`/`fee_estimate_1_1 > max_fee`, while `noid.second` is healthy (OnTarget!).
        //    Bob MUST still get `ClaimNoid` (NEVER Wait)!
        let mut hostile_primary = noid_obs(300_030, true, true);
        hostile_primary.instances.clear();
        hostile_primary.instance = None;
        hostile_primary.tip_time = None;
        hostile_primary.epoch_anchor = None;
        hostile_primary.fee_floor = Some(bob.public.max_fee_micronoid + 500);
        hostile_primary.fee_estimate_1_1 = Some(bob.public.max_fee_micronoid + 500);
        let d_bob = decide(&bob, &hostile_primary, &btc_claimed, NOW);
        assert!(matches!(d_bob.action, BtcAction::ClaimNoid { .. }), "Bob must ClaimNoid via second node: {d_bob:?}");
        assert!(d_bob.notes.iter().any(|n| n.contains("hides the funded instance")), "{:?}", d_bob.notes);

        // 2. Primary stale `tip_time` in `OnTarget` (even single-node!) must NOT block Bob's urgent ClaimNoid.
        let mut stale_primary = noid_obs(300_030, true, false);
        stale_primary.tip_time = Some(NOW - 600);
        let d_bob_stale = decide(&bob, &stale_primary, &btc_claimed, NOW);
        assert!(matches!(d_bob_stale.action, BtcAction::ClaimNoid { .. }), "{d_bob_stale:?}");

        // 3. Alice `RefundNoid` under those exact same primary faults MUST STAY STRICTLY FAIL-CLOSED!
        alice.phase = BtcPhase::NoidFunded;
        alice.noid_funded_at_height = Some(300_005);
        alice.noid_funded_final = true;
        let mut alice_bad = noid_obs(alice.public.deadline_height, true, true);
        alice_bad.epoch_anchor = None;
        alice_bad.fee_floor = Some(alice.public.max_fee_micronoid + 1);
        let d_alice = decide(&alice, &alice_bad, &btc_obs(p, 250_005, BtcLockStatus::Missing, true), NOW);
        assert!(matches!(d_alice.action, BtcAction::Wait { .. }), "Alice must remain fail-closed: {d_alice:?}");
    }
}
