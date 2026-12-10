//! Pure deterministic decision engine for NOID <-> BTC atomic swaps.
//!
//! No I/O occurs here: `decide` maps `(BtcSwapFile, NoidObservation, BtcObservation, now_unix)`
//! into a `BtcDecision`, and `apply_decision` mutates `BtcSwapFile` safely before atomic persistence.

use serde::{Deserialize, Serialize};

use crate::btc_params::{ensure_profile_enabled, BtcGates, BtcProfileName};
use crate::btc_swapfile::{BtcPendingIntentKind, BtcPhase, BtcSwapFile};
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
}

/// Pure output of [`decide`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcDecision {
    pub next_phase: BtcPhase,
    pub action: BtcAction,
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

/// Check `epoch_anchor`, fee floor/estimate vs `max_fee`, and (unless urgent `LateButValid` claim)
/// Parano1d freshness before recommending `ClaimNoid` or `RefundNoid` (MEDIUM-3).
fn noid_close_blockers(
    file: &BtcSwapFile,
    noid: &NoidObservation,
    now_unix: u64,
    urgent_late_claim: bool,
    notes: &mut Vec<String>,
) -> (u64, Vec<String>) {
    let fee = choose_noid_close_fee(file, noid);
    let mut blockers = Vec::new();
    if noid.epoch_anchor.is_none() {
        blockers.push("noid.epoch_anchor unknown".into());
    }
    if fee < params::MIN_CLOSE_FEE {
        blockers.push(format!(
            "chosen Parano1d close fee {fee} is below MIN_CLOSE_FEE {}",
            params::MIN_CLOSE_FEE
        ));
    }
    if fee > file.public.max_fee_micronoid {
        blockers.push(format!(
            "chosen Parano1d close fee {fee} exceeds contract max_fee {}",
            file.public.max_fee_micronoid
        ));
    }
    if let Some(floor) = noid.fee_floor {
        if floor > file.public.max_fee_micronoid {
            blockers.push(format!(
                "Parano1d relay fee floor {floor} exceeds contract max_fee {}",
                file.public.max_fee_micronoid
            ));
        }
    }
    if let Some(est) = noid.fee_estimate_1_1 {
        if est > file.public.max_fee_micronoid {
            blockers.push(format!(
                "Parano1d fee estimate {est} exceeds contract max_fee {}",
                file.public.max_fee_micronoid
            ));
        }
    }
    let fresh = noid_freshness_issues(noid, now_unix);
    if !fresh.is_empty() {
        if urgent_late_claim {
            notes.extend(fresh);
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
    now_unix: u64,
) -> BtcDecision {
    let mut funded_height = file.noid_funded_at_height;
    let mut funded_slot = file.noid_funded_slot;
    let mut funded_cid = file.noid_funded_creation_id;
    let mut funded_final = file.noid_funded_final;
    let mut notes = Vec::new();

    // HIGH-3: Before 18-block finality, reorgs that remove or relocate the funded instance MUST reset
    // funding height/slot/creation_id, and finality requires BOTH primary & second nodes to agree!
    if !funded_final {
        match tracked_or_unique_noid_instance(file, noid) {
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
        learned_secret: None,
        observed_funding_txid: file.observed_funding_txid.clone(),
        observed_funding_vout: file.observed_funding_vout,
        observed_noid_funded_height: funded_height,
        observed_noid_slot: funded_slot,
        observed_noid_creation_id: funded_cid,
        observed_noid_final: funded_final,
        observed_noid_closed_height: file.noid_closed_at_height,
        clear_pending_intent: false,
        notes,
    }
}

// ---------------------------------------------------------------- main entry point

/// Pure deterministic decision function for both Alice and Bob on a NOID <-> BTC swap.
pub fn decide(
    file: &BtcSwapFile,
    noid: &NoidObservation,
    btc: &BtcObservation,
    now_unix: u64,
) -> BtcDecision {
    let gates = file.public.profile.gates();
    let mut dec = base_decision(file, gates, noid, now_unix);

    // 1. Fail-closed mainnet guard.
    if let Err(e) = ensure_profile_enabled(file.public.profile) {
        dec.action = BtcAction::Wait {
            reason: e.to_string(),
        };
        dec.notes.push(e.to_string());
        return dec;
    }

    // 2. Terminal preservation: Settled | Refunded | Aborted | Lost never regress.
    if file.phase.is_terminal() {
        dec.action = BtcAction::Done {
            reason: format!("swap is in terminal phase {}", file.phase),
        };
        return dec;
    }

    match file.role {
        Role::Alice => decide_alice(file, gates, noid, btc, now_unix, dec),
        Role::Bob => decide_bob(file, gates, noid, btc, now_unix, dec),
    }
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

    // Check if Bob's BTC refund is confirmed -> either Lost (if NOID gone before D AND finalized) or RefundNoid/Refunded.
    if btc.is_confirmed_refunded()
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

    // Created: advance to NoidFunded if matching instance exists, abort if past lock_by, else FundNoid.
    if cur_phase == BtcPhase::Created {
        if noid_inst.is_some() {
            cur_phase = BtcPhase::NoidFunded;
            dec.next_phase = BtcPhase::NoidFunded;
            dec.notes.push("observed funded Parano1d HTLC instance".into());
        } else if noid.tip > file.public.lock_by_height {
            dec.next_phase = BtcPhase::Aborted;
            dec.clear_pending_intent = file.pending_intent.is_some();
            dec.action = BtcAction::Abort {
                reason: format!(
                    "Parano1d tip {} is past lock_by_height {} before NOID funding",
                    noid.tip, file.public.lock_by_height
                ),
            };
            return dec;
        } else {
            let mut blockers = noid_fresh_issues.clone();
            if noid.epoch_anchor.is_none() {
                blockers.push("noid.epoch_anchor unknown".into());
            }
            blockers.extend(btc_dual_issues.clone());
            if !blockers.is_empty() {
                dec.notes.extend(blockers.clone());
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
        // Always auto-clear any pending lock_btc / refund_btc intent when entering BtcClaimed / learning secret
        // so Bob's learned secret is NEVER lost on save()!
        dec.clear_pending_intent = file.pending_intent.is_some();

        // Check if Bob's NOID claim is already confirmed/finalized (HIGH-2: 18-block finality + dual-node agreement,
        // and safe even after tip >= deadline_height if confirmed_tx.height < deadline_height!).
        if let Some(tx) = &noid.confirmed_tx {
            dec.next_phase = BtcPhase::BtcClaimed;
            if tx.height < file.public.deadline_height {
                match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                    Ok(h) => {
                        dec.next_phase = BtcPhase::Settled;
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
            let close_h_est = file.noid_closed_at_height.unwrap_or(effective_noid_tip(noid));
            if close_h_est < file.public.deadline_height {
                match check_noid_close_finalized(file, gates, noid, now_unix, &mut dec) {
                    Ok(h) => {
                        dec.next_phase = BtcPhase::Settled;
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

        dec.next_phase = BtcPhase::BtcClaimed;
        let call_height = noid.tip.saturating_add(1);
        match params::classify_claim_height(call_height, file.public.deadline_height) {
            ClaimHeight::TooLate => {
                dec.notes.push(format!(
                    "Parano1d claim branch closed: call_height {call_height} >= deadline {}",
                    file.public.deadline_height
                ));
                if btc.is_confirmed_refunded() && btc_dual_issues.is_empty() {
                    dec.next_phase = BtcPhase::Refunded;
                    dec.action = BtcAction::Done {
                        reason: "BTC refunded after NOID claim deadline closed".into(),
                    };
                } else if !btc.is_confirmed_claimed(&file.public.hashlock)
                    && !matches!(btc.primary.lock, BtcLockStatus::Refunded { .. })
                    && btc.conservative_tip_height() >= u64::from(file.public.locktime)
                {
                    // MEDIUM-2: If Alice's BTC claim never confirmed (e.g. mempool evicted) and T_b arrived,
                    // allow Bob to broadcast RefundBtc instead of deadlocking forever in Wait!
                    let mut blockers = Vec::new();
                    blockers.extend(btc_dual_issues);
                    blockers.extend(btc_fresh_issues);
                    if !blockers.is_empty() {
                        dec.notes.extend(blockers.clone());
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
                            noid_close_blockers(file, noid, now_unix, false, &mut dec.notes);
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
        } else if noid.tip > file.public.lock_by_height {
            dec.next_phase = BtcPhase::Aborted;
            dec.clear_pending_intent = file.pending_intent.is_some();
            dec.action = BtcAction::Abort {
                reason: format!(
                    "Alice did not fund NOID before lock_by_height {} (tip {})",
                    file.public.lock_by_height, noid.tip
                ),
            };
            return dec;
        } else {
            dec.action = BtcAction::Wait {
                reason: "waiting for Alice to fund the Parano1d HTLC".into(),
            };
            return dec;
        }
    }

    if cur_phase == BtcPhase::NoidFunded {
        // If Bob's BTC lock is already seen on-chain (confirmed or unconfirmed with expected sats) and dual-node clean:
        let seen_lock = match btc.primary.lock {
            BtcLockStatus::Confirmed { txid, vout, sats, .. }
            | BtcLockStatus::Unconfirmed { txid, vout, sats }
                if sats == file.public.sats =>
            {
                Some((hex::encode(txid), vout))
            }
            _ => None,
        };
        if let Some((txid, vout)) = seen_lock {
            if btc_dual_issues.is_empty() {
                cur_phase = BtcPhase::BtcLocked;
                dec.next_phase = BtcPhase::BtcLocked;
                dec.observed_funding_txid = Some(txid);
                dec.observed_funding_vout = Some(vout);
                if file
                    .pending_intent
                    .as_ref()
                    .is_some_and(|i| i.kind == BtcPendingIntentKind::LockBtc)
                {
                    dec.clear_pending_intent = true;
                }
                dec.notes.push("observed Bob's BTC HTLC lock on-chain".into());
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
        }
    }

    if cur_phase == BtcPhase::NoidFunded {
        // Check lock_by_height expiry if no lock_btc intent is pending.
        let lock_pending = file
            .pending_intent
            .as_ref()
            .is_some_and(|i| i.kind == BtcPendingIntentKind::LockBtc);
        if noid.tip > file.public.lock_by_height && !lock_pending {
            dec.next_phase = BtcPhase::Aborted;
            dec.action = BtcAction::Abort {
                reason: format!(
                    "Parano1d tip {} passed lock_by_height {} before Bob locked BTC",
                    noid.tip, file.public.lock_by_height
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
        if noid.tip > file.public.lock_by_height {
            blockers.push(format!(
                "Parano1d tip {} exceeds lock_by_height {}",
                noid.tip, file.public.lock_by_height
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
        let eff_noid_max = max_noid_tip(noid);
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
        blockers.extend(noid_dual_node_issues(file, noid, gates, now_unix));
        blockers.extend(btc_dual_issues);
        blockers.extend(btc_fresh_issues);
        if let Err(e) = gates.check_i3_btc(btc.max_tip_height(), file.public.locktime) {
            blockers.push(e.to_string());
        }

        if !blockers.is_empty() {
            dec.notes.extend(blockers.clone());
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
        if btc.is_confirmed_refunded() && btc_dual_issues.is_empty() {
            dec.next_phase = BtcPhase::Refunded;
            dec.clear_pending_intent = file.pending_intent.is_some();
            dec.action = BtcAction::Done {
                reason: "BTC HTLC refund confirmed".into(),
            };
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
    if decision.observed_noid_closed_height.is_some() {
        file.noid_closed_at_height = decision.observed_noid_closed_height;
    }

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
        || decision.learned_secret.is_some()
        || file.phase == BtcPhase::BtcClaimed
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

        // MEDIUM-3: Missing epoch_anchor or fee_floor > max_fee blocks ClaimNoid / RefundNoid!
        let mut no_anchor = noid_obs(300_030, true, true);
        no_anchor.epoch_anchor = None;
        let d_no_anc = decide(&bob, &no_anchor, &btc_claimed, NOW);
        assert!(matches!(d_no_anc.action, BtcAction::Wait { ref reason } if reason.contains("epoch_anchor")));

        let mut high_floor = noid_obs(300_030, true, true);
        high_floor.fee_floor = Some(bob.public.max_fee_micronoid + 1);
        let d_floor = decide(&bob, &high_floor, &btc_claimed, NOW);
        assert!(matches!(d_floor.action, BtcAction::Wait { ref reason } if reason.contains("fee floor")));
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
}
