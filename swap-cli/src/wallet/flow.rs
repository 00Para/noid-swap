//! Funding, recovery and sweep: every NOID step of the swap wallet, one function each, with every refusal, and the engine executors.
//!
//! The rule that runs through all three: **when the design is silent, send less.** A step that is not clearly allowed is refused; a step whose
//! outcome is unknown is never repeated as a NEW transaction, only as the same recorded bytes (see [`super::persist`]); a dry run builds, proves and
//! verifies the transaction and prints it, and writes and sends nothing.
//!
//! Nothing in here decides WHEN a step happens: the engine's decisions (the gates, the heights, the timeouts) are untouched. The executors only
//! perform the actions the engine already offers (`fund_noid`, `refund_noid`), and add refusals of their own.

use std::path::Path;

use htlc_harness as h;
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectOpening;

use super::chain::{NodeReads, SlotView, WalletSlot};
use super::contract::{build_recovery, RecoveryInputs};
use super::key::WalletKey;
use super::persist::{
    all_unspent, archive_record, instance_unspent, next_step, record_path, submit_bytes, Next, SendKind, SendRecord, SubmitReport, SubmitVerdict,
};
use super::send::{build_send, check_sweep_fee, select_for_payment, select_for_sweep, shape_for_inputs, SendInputs, SendPlan};
use super::WalletError;
use crate::client::IntentSubmitter;
use crate::engine::{close_fee_for, Action, ExecError, Executor};
use crate::params::{self, ContractVersion, RotationGuard};
use crate::sol_swapfile::{SolPhase, SolSwapFile};
use crate::state::{AlicePhase, Event, Phase, Role};
use crate::swapfile::{atomic_write, detect_contract_version, Passphrase, SwapFile, SwapFileError, WalletRecord};
use crate::watch::{JsonRpc, NoidInstance, NoidObservation};

/// Blocks a deposit must have been seen before it is spent (a reorg of the deposit then only makes the funding fail; nothing is lost).
pub const DEPOSIT_CONFIRMATIONS: u64 = 2;

/// Result of checking whether a swap file's current phase allows funding.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FundPhaseCheck {
    /// Phase allows building a new funding or resending a recorded one.
    Allowed,
    /// Funding was submitted by an external path (without a local `SendRecord`, hold).
    SubmittedExternally,
    /// Phase refuses funding altogether.
    Refused(String),
}

/// Minimal adapter implemented by both ETH [`SwapFile`] and Solana [`SolSwapFile`] so every
/// NOID swap-wallet step (`balance`, `fund`, `recover`, `sweep`, `export`, and atomic `SendRecord`
/// persistence) shares the exact same audited state machine.
pub trait NoidWalletTarget {
    fn role(&self) -> Role;
    fn phase_name(&self) -> String;
    fn wallet_record(&self) -> Option<&WalletRecord>;
    fn decrypt_wallet_key(&self, pass: &Passphrase) -> Result<WalletKey, SwapFileError>;
    fn public_digest(&self) -> [u8; 32];
    fn opening_hex(&self) -> &str;
    fn opening(&self) -> Result<ObjectOpening, SwapFileError>;
    fn contract_version(&self) -> ContractVersion;
    fn contract_root(&self) -> &str;
    fn alice_noid(&self) -> &str;
    fn amount_micronoid(&self) -> u64;
    fn max_fee_micronoid(&self) -> u64;
    fn deadline_height(&self) -> u64;
    fn lock_by_height(&self) -> u64;
    fn b_fund(&self) -> u64;
    fn b_final(&self) -> u64;
    fn rotation_guard(&self, child_height: u64) -> RotationGuard;
    fn rotation_guard_blocks(&self) -> u64;
    fn fund_phase_check(&self) -> FundPhaseCheck;
    fn fund_stop(&self, tip: u64) -> Option<String>;
    fn recovery_instance(&self) -> Result<NoidInstance, WalletError>;
    fn recorded_instance(&self) -> Option<NoidInstance>;
    fn sweep_blocker(
        &self,
        at_root: &[NoidInstance],
        fund_rec: Option<&SendRecord>,
        recover_rec: Option<&SendRecord>,
        view: &SlotView,
        tip: u64,
    ) -> Option<String>;
    fn tick_apply_hint(&self) -> &'static str;
    fn wallet_cmd_prefix(&self) -> &'static str;
}

impl NoidWalletTarget for SwapFile {
    fn role(&self) -> Role {
        self.role
    }
    fn phase_name(&self) -> String {
        self.phase.name()
    }
    fn wallet_record(&self) -> Option<&WalletRecord> {
        self.wallet.as_ref()
    }
    fn decrypt_wallet_key(&self, pass: &Passphrase) -> Result<WalletKey, SwapFileError> {
        self.decrypt_wallet(pass).map(WalletKey::from_secret)
    }
    fn public_digest(&self) -> [u8; 32] {
        self.public.digest()
    }
    fn opening_hex(&self) -> &str {
        &self.public.opening_hex
    }
    fn opening(&self) -> Result<ObjectOpening, SwapFileError> {
        self.public.opening()
    }
    fn contract_version(&self) -> ContractVersion {
        self.public.params.contract_version
    }
    fn contract_root(&self) -> &str {
        &self.public.contract_root
    }
    fn alice_noid(&self) -> &str {
        &self.public.params.alice_noid
    }
    fn amount_micronoid(&self) -> u64 {
        self.public.params.amount_micronoid
    }
    fn max_fee_micronoid(&self) -> u64 {
        self.public.params.max_fee_micronoid
    }
    fn deadline_height(&self) -> u64 {
        self.public.params.deadline_height
    }
    fn lock_by_height(&self) -> u64 {
        self.public.params.lock_by_height
    }
    fn b_fund(&self) -> u64 {
        self.public.params.profile.gates().b_fund
    }
    fn b_final(&self) -> u64 {
        self.public.params.profile.gates().b_final
    }
    fn rotation_guard(&self, child_height: u64) -> RotationGuard {
        self.public.params.profile.gates().rotation_guard(child_height)
    }
    fn rotation_guard_blocks(&self) -> u64 {
        self.public.params.profile.gates().rotation_guard_blocks()
    }
    fn fund_phase_check(&self) -> FundPhaseCheck {
        match &self.phase {
            Phase::Alice(AlicePhase::Created) => FundPhaseCheck::Allowed,
            Phase::Alice(AlicePhase::FundingSubmitted { .. }) => FundPhaseCheck::SubmittedExternally,
            other => FundPhaseCheck::Refused(format!(
                "the swap is in phase `{}`: the funding is made while it is `created` (or `funding_submitted`, to send the recorded one again)",
                other.name()
            )),
        }
    }
    fn fund_stop(&self, tip: u64) -> Option<String> {
        if matches!(self.phase, Phase::Alice(AlicePhase::Aborted { .. })) {
            return Some("the swap file is aborted".into());
        }
        let last = last_funding_tip(self);
        if tip > last {
            return Some(format!("the last funding height has passed (tip {tip}, last funding tip {last})"));
        }
        // F-30: enforce the engine's earliest funding height (`funding_opens_at`) so the wallet never locks NOID early.
        let (opens_at, trial_bound) = crate::engine::funding_opens_at(self);
        if tip.saturating_add(1) < opens_at {
            return Some(crate::engine::too_early_to_fund_text(self, tip, opens_at, trial_bound));
        }
        None
    }
    fn recovery_instance(&self) -> Result<NoidInstance, WalletError> {
        match &self.phase {
            Phase::Alice(AlicePhase::Refunded { .. } | AlicePhase::Aborted { .. } | AlicePhase::Created | AlicePhase::FundingSubmitted { .. }) => {
                refuse(format!("the swap is in phase `{}`: there is no instance of ours to recover", self.phase.name()))
            }
            Phase::Alice(p) => crate::engine::recovery_target(self)
                .or_else(|| p.instance().cloned())
                .ok_or_else(|| WalletError::Refused(format!("the swap file records no instance in phase `{}`", self.phase.name()))),
            Phase::Bob(_) => refuse("recovery belongs to Alice's file"),
        }
    }
    fn recorded_instance(&self) -> Option<NoidInstance> {
        match &self.phase {
            Phase::Alice(p) => p.instance().cloned(),
            Phase::Bob(_) => None,
        }
    }
    fn sweep_blocker(
        &self,
        at_root: &[NoidInstance],
        fund_rec: Option<&SendRecord>,
        _recover_rec: Option<&SendRecord>,
        view: &SlotView,
        tip: u64,
    ) -> Option<String> {
        if !self.phase.is_settled() {
            return Some(format!("the swap is in phase `{}`: the wallet is swept only after the swap is over", self.phase.name()));
        }
        if let Phase::Alice(AlicePhase::Done { instance: None, .. }) = &self.phase {
            return Some("the swap file (made before the instance was recorded in `done`) does not say which instance was ours; recover by hand".into());
        }
        if matches!(self.phase, Phase::Alice(AlicePhase::Refunded { .. })) {
            // The recovery close is final: the instance is closed by definition.
        } else if let Some(i) = self.recorded_instance() {
            if at_root.iter().any(|r| r.slot_index == i.slot_index && r.creation_id == i.creation_id) {
                return Some(format!("the swap's own instance (slot {}) is still at the contract: it is recovered first (`wallet recover`), and swept after it is closed", i.slot_index));
            }
        } else if let Some(r) = fund_rec {
            // No instance was ever recorded, but a funding was sent: it must be settled one way or the other (finality included).
            let cannot_land = all_unspent(r, &view.plain) && tip >= r.final_after_tip();
            if !cannot_land {
                return Some("a funding was sent and the swap file records no instance for it: it is not settled; run `tick --apply`, or wait until the funding can no longer land".into());
            }
        }
        None
    }
    fn tick_apply_hint(&self) -> &'static str {
        "tick --apply"
    }
    fn wallet_cmd_prefix(&self) -> &'static str {
        "wallet"
    }
}

impl NoidWalletTarget for SolSwapFile {
    fn role(&self) -> Role {
        self.role
    }
    fn phase_name(&self) -> String {
        self.phase.as_str().to_string()
    }
    fn wallet_record(&self) -> Option<&WalletRecord> {
        self.wallet.as_ref()
    }
    fn decrypt_wallet_key(&self, pass: &Passphrase) -> Result<WalletKey, SwapFileError> {
        self.decrypt_noid_wallet(pass)
    }
    fn public_digest(&self) -> [u8; 32] {
        self.public.digest()
    }
    fn opening_hex(&self) -> &str {
        &self.public.opening_hex
    }
    fn opening(&self) -> Result<ObjectOpening, SwapFileError> {
        self.public.opening()
    }
    fn contract_version(&self) -> ContractVersion {
        self.public.contract_version
    }
    fn contract_root(&self) -> &str {
        &self.public.contract_root
    }
    fn alice_noid(&self) -> &str {
        &self.public.alice_noid
    }
    fn amount_micronoid(&self) -> u64 {
        self.public.amount_micronoid
    }
    fn max_fee_micronoid(&self) -> u64 {
        self.public.max_fee_micronoid
    }
    fn deadline_height(&self) -> u64 {
        self.public.deadline_height
    }
    fn lock_by_height(&self) -> u64 {
        self.public.lock_by_height
    }
    fn b_fund(&self) -> u64 {
        self.public.sol.profile.gates().b_fund
    }
    fn b_final(&self) -> u64 {
        self.public.sol.profile.gates().b_final
    }
    fn rotation_guard(&self, child_height: u64) -> RotationGuard {
        self.public.sol.profile.gates().rotation_guard(child_height)
    }
    fn rotation_guard_blocks(&self) -> u64 {
        self.public.sol.profile.gates().rotation_guard_blocks()
    }
    fn fund_phase_check(&self) -> FundPhaseCheck {
        match self.phase {
            SolPhase::Created => FundPhaseCheck::Allowed,
            other => FundPhaseCheck::Refused(format!(
                "the swap is in phase `{other}`: the funding is made while it is `created`"
            )),
        }
    }
    fn fund_stop(&self, tip: u64) -> Option<String> {
        if self.phase == SolPhase::Aborted {
            return Some("the swap file is aborted".into());
        }
        let last = last_funding_tip(self);
        if tip > last {
            return Some(format!(
                "the last funding height has passed (tip {tip}, last funding tip {last})"
            ));
        }
        let gates = self.public.sol.profile.gates();
        let by_window = self.public.h_create.saturating_sub(gates.d_offset);
        let (opens_at, trial_bound) = if by_window >= params::TRIAL_START_HEIGHT {
            (by_window, false)
        } else {
            (params::TRIAL_START_HEIGHT, true)
        };
        if tip.saturating_add(1) < opens_at {
            return Some(if trial_bound {
                format!(
                    "too early to fund: the funding opens at height {opens_at} (tip {tip}), the trial start; no swap starts before it"
                )
            } else {
                format!(
                    "too early to fund: the funding opens at height {opens_at} (tip {tip}); a funding before it would lock the NOID for more than twice the swap's planned length (D {} is {} blocks after H_create {})",
                    self.public.deadline_height, gates.d_offset, self.public.h_create
                )
            });
        }
        None
    }
    fn recovery_instance(&self) -> Result<NoidInstance, WalletError> {
        if self.role != Role::Alice {
            return refuse("recovery belongs to Alice's file");
        }
        match self.phase {
            SolPhase::Created | SolPhase::Refunded | SolPhase::Aborted | SolPhase::Settled => {
                refuse(format!(
                    "the swap is in phase `{}`: there is no instance of ours to recover",
                    self.phase
                ))
            }
            SolPhase::NoidFunded | SolPhase::SolLocked | SolPhase::SolClaimed | SolPhase::Lost => {
                let Some((slot_index, creation_id)) = self.noid_funded_slot else {
                    return refuse(format!(
                        "the swap file records no funded NOID slot in phase `{}`; run `sol tick --write` first",
                        self.phase
                    ));
                };
                Ok(NoidInstance {
                    slot_index,
                    creation_id,
                    amount_micronoid: self.public.amount_micronoid,
                })
            }
        }
    }
    fn recorded_instance(&self) -> Option<NoidInstance> {
        self.noid_funded_slot.map(|(slot_index, creation_id)| NoidInstance {
            slot_index,
            creation_id,
            amount_micronoid: self.public.amount_micronoid,
        })
    }
    fn sweep_blocker(
        &self,
        at_root: &[NoidInstance],
        fund_rec: Option<&SendRecord>,
        recover_rec: Option<&SendRecord>,
        view: &SlotView,
        tip: u64,
    ) -> Option<String> {
        if !self.phase.is_terminal() {
            return Some(format!(
                "the swap is in phase `{}`: the wallet is swept only after the swap is over",
                self.phase
            ));
        }
        if let Some(i) = self.recorded_instance() {
            if at_root.iter().any(|r| r.slot_index == i.slot_index && r.creation_id == i.creation_id) {
                return Some(format!(
                    "the swap's own instance (slot {}) is still at the contract: it is recovered first (`sol wallet recover`), and swept after it is closed",
                    i.slot_index
                ));
            }
        }
        if let Some(r) = recover_rec {
            if instance_unspent(r, at_root) {
                return Some(
                    "a recovery transaction was sent and the contract instance is still open: wait until the recovery is confirmed and final"
                        .into(),
                );
            }
        }
        if let Some(r) = fund_rec {
            if self.recorded_instance().is_none() {
                let cannot_land = all_unspent(r, &view.plain) && tip >= r.final_after_tip();
                if !cannot_land {
                    return Some(
                        "a funding was sent and the swap file records no instance for it: it is not settled; run `sol tick --write`, or wait until the funding can no longer land"
                            .into(),
                    );
                }
            } else if all_unspent(r, &view.plain) && tip < r.final_after_tip() {
                return Some(
                    "a recorded funding transaction is still within its validity window and its inputs are unspent: wait until it settles or expires before sweeping"
                        .into(),
                );
            }
        }
        None
    }
    fn tick_apply_hint(&self) -> &'static str {
        "sol tick --write"
    }
    fn wallet_cmd_prefix(&self) -> &'static str {
        "sol wallet"
    }
}

/// Everything a step needs.
pub struct FlowEnv<'a, T: NoidWalletTarget + ?Sized = SwapFile> {
    /// The swap file's path (the records sit beside it).
    pub swap_path: &'a Path,
    pub file: &'a T,
    pub key: &'a WalletKey,
    pub rpc: &'a dyn JsonRpc,
    /// Where a transaction goes when `submit` is on; may be empty for a dry run.
    pub nodes: &'a [(&'a str, &'a dyn IntentSubmitter)],
    /// False = dry run: build, prove, verify, print; write nothing, send nothing.
    pub submit: bool,
    pub now: u64,
}

/// What a step did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Built and verified, not submitted, nothing written (a dry run).
    DryRun,
    /// At least one node holds the transaction.
    Sent,
    /// The transaction MAY HAVE BEEN SENT: treat it as sent.
    MaybeSent,
    /// Nothing was sent.
    NotSent,
    /// Nothing to send now: waiting (the text says for what).
    Hold,
    /// The step's purpose is already served on chain; nothing to send.
    Done,
}

/// The report of one step, printable as JSON.
#[derive(Clone, Debug)]
pub struct StepReport {
    pub kind: SendKind,
    pub outcome: Outcome,
    pub summary: String,
    pub txid: Option<String>,
    /// A new transaction was built by this call (not a resend of the recorded bytes).
    pub built_now: bool,
    pub amount: Option<u64>,
    pub fee: Option<u64>,
    pub change: Option<u64>,
    pub target: Option<String>,
    pub inputs: Option<usize>,
    pub child_height: Option<u64>,
    pub submit: Option<SubmitReport>,
    pub notes: Vec<String>,
}

impl StepReport {
    fn new(kind: SendKind, outcome: Outcome, summary: impl Into<String>) -> Self {
        Self {
            kind,
            outcome,
            summary: summary.into(),
            txid: None,
            built_now: false,
            amount: None,
            fee: None,
            change: None,
            target: None,
            inputs: None,
            child_height: None,
            submit: None,
            notes: Vec::new(),
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        let outcome = match self.outcome {
            Outcome::DryRun => "dry_run",
            Outcome::Sent => "sent",
            Outcome::MaybeSent => "maybe_sent",
            Outcome::NotSent => "not_sent",
            Outcome::Hold => "hold",
            Outcome::Done => "done",
        };
        serde_json::json!({
            "step": self.kind.name(),
            "outcome": outcome,
            "summary": self.summary,
            "txid": self.txid,
            "built_now": self.built_now,
            "amount_micronoid": self.amount,
            "fee_micronoid": self.fee,
            "change_micronoid": self.change,
            "target": self.target,
            "inputs": self.inputs,
            "child_height": self.child_height,
            "submit": self.submit.as_ref().map(|s| serde_json::json!({
                "accepted": s.accepted, "already_pending": s.already_pending, "rejected": s.rejected, "unknown": s.unknown,
            })),
            "notes": self.notes,
        })
    }
}

/// A transaction built and ready to be recorded: the record (not yet written), and what to print.
struct Built {
    record: SendRecord,
    amount: u64,
    fee: u64,
    change: u64,
    target: String,
    inputs: usize,
    child_height: u64,
    left_over: usize,
}

fn refuse<T>(m: impl Into<String>) -> Result<T, WalletError> {
    Err(WalletError::Refused(m.into()))
}

// ---------------------------------------------------------------- shared checks

/// The wallet must be this swap's: Alice's file, a wallet record, and the key must derive its address, which is the swap's recovery address.
fn check_wallet<T: NoidWalletTarget + ?Sized>(env: &FlowEnv<'_, T>) -> Result<(), WalletError> {
    let file = env.file;
    if file.role() != Role::Alice {
        return refuse("the NOID swap wallet belongs to Alice's file");
    }
    let Some(w) = file.wallet_record() else {
        return refuse("this swap file has no NOID swap wallet");
    };
    let own = env.key.address().to_bech32();
    if w.address != own || file.alice_noid() != own {
        return refuse("the wallet key is not the swap wallet of this file (its address is not the swap's recovery address)");
    }
    Ok(())
}

/// The file's opening, checked three ways: the guard, the contract version the file says, and the root the file says.
fn checked_opening<T: NoidWalletTarget + ?Sized>(file: &T) -> Result<ObjectOpening, WalletError> {
    let opening = file.opening().map_err(|e| WalletError::Refused(e.to_string()))?;
    h::check_opening(&opening).map_err(|e| WalletError::Refused(format!("tool guard: {e}")))?;
    if detect_contract_version(&opening) != Some(file.contract_version()) {
        return refuse("the swap file says one contract version but its opening is not that contract");
    }
    if opening.root().to_bech32() != file.contract_root() {
        return refuse("the swap file's contract root is not the root of its opening");
    }
    Ok(opening)
}

/// `tip + 1` and the epoch anchor that goes with it. The anchor is read between two reads of the tip, and the two must be in the same epoch, so
/// that the anchor is the one of the child block we build for.
fn height_and_anchor(reads: &NodeReads<'_>) -> Result<(u64, [u8; 32]), WalletError> {
    for _ in 0..3 {
        let before = reads.tip()?;
        let anchor = reads.epoch_anchor()?;
        let after = reads.tip()?;
        let child = before.checked_add(1).ok_or_else(|| WalletError::Decode("the tip overflows".into()))?;
        let later = after.checked_add(1).ok_or_else(|| WalletError::Decode("the tip overflows".into()))?;
        if params::epoch_anchor_height_for_child(child) == params::epoch_anchor_height_for_child(later) {
            return Ok((later, anchor));
        }
    }
    refuse("the epoch anchor rotated while it was being read; run the step again")
}

/// The T6 rotation guard and H-guard: no new transaction in the last blocks before an epoch
/// rotation or an owner-authorization version boundary.
fn rotation_hold<T: NoidWalletTarget + ?Sized>(file: &T, child_height: u64) -> Option<String> {
    if let RotationGuard::WaitForBoundary { blocks } = file.rotation_guard(child_height) {
        return Some(format!(
            "the transaction epoch rotates in {blocks} block(s) (the swap's rotation guard is {} blocks): a transaction built now could miss its window; wait for the rotation and run the step again",
            file.rotation_guard_blocks()
        ));
    }
    if let RotationGuard::WaitForBoundary { blocks } = params::auth_boundary_guard_with_blocks(
        child_height,
        file.rotation_guard_blocks(),
        params::AUTH_BOUNDARIES,
    ) {
        return Some(format!(
            "an owner-authorization version boundary activates in {blocks} block(s) (H-guard is {} blocks): a transaction built now could be evicted on version change; wait for activation and run the step again",
            file.rotation_guard_blocks()
        ));
    }
    None
}

// ---------------------------------------------------------------- balance

/// What the deposit box shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BalanceReport {
    pub address: String,
    pub tip: u64,
    pub plain_total: u64,
    pub plain_coins: usize,
    pub carriers: usize,
    /// The swap's amount.
    pub amount: u64,
    /// The fee of a funding with one coin and a change output, from `estimateFeeDetailed(1, 2)`.
    pub fee_reserve: u64,
    pub need: u64,
    /// The plain coins cover `need`.
    pub covers: bool,
}

pub fn balance<T: NoidWalletTarget + ?Sized>(file: &T, key: &WalletKey, rpc: &dyn JsonRpc) -> Result<BalanceReport, WalletError> {
    balance_for_address(file, &key.address(), rpc)
}

/// Read-only balance check for a validated swap wallet address (requires no passphrase).
pub fn balance_for_address<T: NoidWalletTarget + ?Sized>(file: &T, address: &Address, rpc: &dyn JsonRpc) -> Result<BalanceReport, WalletError> {
    let reads = NodeReads::new(rpc);
    let tip = reads.tip()?;
    let view = reads.slots_by_owner(address)?;
    let plain_total = view.plain_total().ok_or_else(|| WalletError::Decode("the amounts overflow".into()))?;
    let amount = file.amount_micronoid();
    let fee_reserve = reads.fee_for(1, 2)?;
    let need = amount.checked_add(fee_reserve).ok_or_else(|| WalletError::Refused("amount plus fee overflows".into()))?;
    Ok(BalanceReport {
        address: address.to_bech32(),
        tip,
        plain_total,
        plain_coins: view.plain.len(),
        carriers: view.carriers,
        amount,
        fee_reserve,
        need,
        covers: plain_total >= need,
    })
}

/// Read-only peek of the `.wallet-deposit.json` first-seen tip (never writes or deletes the file).
pub fn peek_deposit_first_seen(swap_path: &Path) -> Option<u64> {
    let mut s = swap_path.as_os_str().to_os_string();
    s.push(".wallet-deposit.json");
    let path = std::path::PathBuf::from(s);
    std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice::<DepositSeen>(&b).ok())
        .map(|d| d.first_seen_tip)
}

// ---------------------------------------------------------------- the common driver

/// Run one step with a record: no record = build and (maybe) send; a record = what [`next_step`] says. `build(Some(rec))` is a rebuild on exactly
/// the record's coins. `judge` says what to report when the recorded coins are gone and the chain is final.
#[allow(clippy::too_many_arguments)]
fn drive<T: NoidWalletTarget + ?Sized>(
    env: &FlowEnv<'_, T>,
    kind: SendKind,
    rpath: &Path,
    existing: Option<SendRecord>,
    tip: u64,
    unspent: bool,
    stop: Option<String>,
    judge: impl FnOnce() -> Result<(Outcome, String), WalletError>,
    build: impl FnOnce(Option<&SendRecord>) -> Result<Built, WalletError>,
) -> Result<StepReport, WalletError> {
    let finish_built = |built: Built, built_now: bool| -> Result<StepReport, WalletError> {
        let mut rep = StepReport::new(kind, Outcome::DryRun, "");
        rep.txid = Some(built.record.txid.clone());
        rep.built_now = built_now;
        rep.amount = Some(built.amount);
        rep.fee = Some(built.fee);
        rep.change = Some(built.change);
        rep.target = Some(built.target.clone());
        rep.inputs = Some(built.inputs);
        rep.child_height = Some(built.child_height);
        if built.left_over > 0 {
            rep.notes.push(format!(
                "{} spendable coin(s) remain for another sweep (a single transaction spends at most {} coins); run `{} sweep` again after this sweep is final",
                built.left_over,
                super::MAX_INPUTS,
                env.file.wallet_cmd_prefix()
            ));
        }
        if !env.submit {
            rep.summary = format!("dry run: the {} transaction {} is built, proved and verified; nothing was written or sent", kind.name(), built.record.txid);
            return Ok(rep);
        }
        // The record is written BEFORE anything is submitted; if this fails, nothing is sent.
        built.record.save(rpath)?;
        let sub = submit_bytes(&built.record.txid, &built.record.intent_hex, env.nodes);
        rep.outcome = verdict_outcome(&sub);
        rep.summary = sub.describe();
        rep.submit = Some(sub);
        Ok(rep)
    };

    let Some(rec) = existing else {
        return finish_built(build(None)?, true);
    };
    match next_step(&rec, tip, unspent, stop) {
        Next::Resend => {
            let mut rep = StepReport::new(kind, Outcome::DryRun, "");
            rep.txid = Some(rec.txid.clone());
            rep.amount = Some(rec.amount);
            rep.fee = Some(rec.fee);
            rep.target = Some(rec.target.clone());
            rep.inputs = Some(rec.inputs.len());
            rep.child_height = Some(rec.child_height);
            if !env.submit {
                rep.summary = format!("dry run: the recorded {} transaction {} would be sent again, the same bytes; nothing was sent", kind.name(), rec.txid);
                return Ok(rep);
            }
            let sub = submit_bytes(&rec.txid, &rec.intent_hex, env.nodes);
            rep.outcome = verdict_outcome(&sub);
            rep.summary = sub.describe();
            rep.submit = Some(sub);
            Ok(rep)
        }
        Next::Rebuild => {
            let mut built = build(Some(&rec))?;
            built.record.created_at = env.now;
            let mut rep = finish_built(built, true)?;
            rep.notes.push(format!(
                "the recorded transaction {} had its window (anchor height {}) and every coin it spends is still unspent: this one spends exactly the same coins",
                rec.txid, rec.anchor_height
            ));
            Ok(rep)
        }
        Next::Wait { until_tip } => Ok(StepReport::new(
            kind,
            Outcome::Hold,
            format!(
                "a coin the recorded {} transaction {} spends is gone: it may have landed. Nothing is built and nothing is judged until the tip is {until_tip} (now {tip}), when everything it could have done is final",
                kind.name(),
                rec.txid
            ),
        )),
        Next::Judge => {
            let (outcome, text) = judge()?;
            let mut rep = StepReport::new(kind, outcome, text);
            rep.txid = Some(rec.txid.clone());
            Ok(rep)
        }
        Next::Stop { reason } => Ok(StepReport::new(kind, Outcome::Hold, format!("not sending the {} transaction: {reason}", kind.name()))),
    }
}

fn verdict_outcome(sub: &SubmitReport) -> Outcome {
    match sub.verdict() {
        SubmitVerdict::Sent => Outcome::Sent,
        SubmitVerdict::MaybeSent => Outcome::MaybeSent,
        SubmitVerdict::NotSent => Outcome::NotSent,
    }
}

fn built_from_send(kind: SendKind, digest: [u8; 32], plan: &SendPlan, target: &Address, now: u64) -> Built {
    Built {
        record: SendRecord::from_send(kind, digest, plan, &target.to_bech32(), now),
        amount: plan.amount,
        fee: plan.fee,
        change: plan.change,
        target: target.to_bech32(),
        inputs: plan.inputs.len(),
        child_height: plan.child_height,
        left_over: 0,
    }
}

// ---------------------------------------------------------------- funding

/// The last tip at which the engine still offers the funding: `tip + b_fund + b_final <= lock_by`.
pub fn last_funding_tip<T: NoidWalletTarget + ?Sized>(file: &T) -> u64 {
    file.lock_by_height().saturating_sub(file.b_fund().saturating_add(file.b_final()))
}

#[derive(serde::Serialize, serde::Deserialize)]
struct DepositSeen {
    first_seen_tip: u64,
    total_micronoid: u64,
}

/// The wallet must have been seen holding enough for [`DEPOSIT_CONFIRMATIONS`] blocks before a real funding is built. The first sighting is kept in a small file
/// beside the swap file. A dry run reads it and never writes it.
fn deposit_ready<T: NoidWalletTarget + ?Sized>(env: &FlowEnv<'_, T>, tip: u64, covered: bool, total: u64) -> Result<Option<String>, WalletError> {
    let path = {
        let mut s = env.swap_path.as_os_str().to_os_string();
        s.push(".wallet-deposit.json");
        std::path::PathBuf::from(s)
    };
    let stored: Option<DepositSeen> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok());
    if !covered {
        if env.submit {
            // Not covered any more: forget the sighting, so that a new deposit is waited for again.
            let _ = std::fs::remove_file(&path);
        }
        return Ok(None);
    }
    let first = match stored {
        Some(d) => d.first_seen_tip,
        None => {
            if env.submit {
                let body = serde_json::to_vec(&DepositSeen { first_seen_tip: tip, total_micronoid: total }).map_err(|e| WalletError::Persist(e.to_string()))?;
                atomic_write(&path, &body).map_err(|e| WalletError::Persist(e.to_string()))?;
            }
            tip
        }
    };
    let ready_at = first.saturating_add(DEPOSIT_CONFIRMATIONS);
    if env.submit && tip < ready_at {
        return Ok(Some(format!(
            "the deposit was first seen at tip {first}; it is spent only {DEPOSIT_CONFIRMATIONS} blocks later (tip {ready_at}, now {tip}): a reorg of the deposit would only make the funding fail, but nothing is rushed"
        )));
    }
    Ok(None)
}

/// Fund the contract from the swap wallet: a plain payment of exactly the swap's amount to the contract's address. With a record of an earlier
/// funding, only that funding is sent again, or rebuilt on exactly its coins (amendment B); a new one is never built beside it.
pub fn fund<T: NoidWalletTarget + ?Sized>(env: &FlowEnv<'_, T>) -> Result<StepReport, WalletError> {
    check_wallet(env)?;
    let file = env.file;
    let phase_state = file.fund_phase_check();
    if let FundPhaseCheck::Refused(msg) = &phase_state {
        return refuse(msg.clone());
    }
    let opening = checked_opening(file)?;
    let root = opening.root();
    let amount = file.amount_micronoid();
    let digest = file.public_digest();
    let rpath = record_path(env.swap_path, SendKind::Fund);
    let reads = NodeReads::new(env.rpc);
    let tip = reads.tip()?;
    let own = env.key.address();

    let existing = SendRecord::load(&rpath, &digest)?;
    if let Some(r) = &existing {
        if r.target != root.to_bech32() || r.amount != amount {
            return refuse("the recorded funding is not for this swap's contract root and amount; it is left alone");
        }
    }
    // A funding that was submitted by another path (the wallet program, the console) leaves the phase at `funding_submitted`; its pending payment is
    // invisible at the contract's address. Without a record of this wallet's own, a new funding would be a second one: nothing is built.
    if existing.is_none() && phase_state == FundPhaseCheck::SubmittedExternally {
        return Ok(StepReport::new(SendKind::Fund, Outcome::Hold, "this swap's funding was submitted by another path; the wallet does not fund"));
    }
    // Read the wallet's confirmed coins BEFORE the contract's instances so a funding mined between the two reads
    // cannot hide the spent coin while leaving the remaining coins selectable.
    // L-LOW-6: pass `existing.output_slot` as `tracked_slot` so a dust flood cannot hide a recorded funding output.
    let view = reads.slots_by_owner(&own)?;
    let (instances, _) = reads.root_instances_for_slot(file.opening_hex(), existing.as_ref().and_then(|r| r.output_slot))?;

    if !instances.is_empty() {
        let landed = existing.as_ref().is_some_and(|r| !all_unspent(r, &view.plain));
        let text = if landed {
            format!("the funding is at the contract ({} coin(s) at its address): there is nothing to send; run `{}` so the swap file records it", instances.len(), file.tick_apply_hint())
        } else {
            format!("{} coin(s) already sit at the contract's address and this wallet's funding is not what put them there: no second funding is made; check the contract with `tick`", instances.len())
        };
        return Ok(StepReport::new(SendKind::Fund, if landed { Outcome::Done } else { Outcome::Hold }, text));
    }

    let stop = file.fund_stop(tip);
    let unspent = existing.as_ref().is_some_and(|r| all_unspent(r, &view.plain));
    let judge = || {
        Ok((
            Outcome::Hold,
            "a coin the recorded funding spends is gone and nothing sits at the contract's address: the state is unknown. Nothing is sent and nothing is built; wait and look at the chain (the funding may have landed and been closed, or the coin may have gone another way)".to_string(),
        ))
    };
    let build = |fixed: Option<&SendRecord>| -> Result<Built, WalletError> {
        let (child, anchor) = height_and_anchor(&reads)?;
        if let Some(why) = rotation_hold(file, child) {
            return refuse(why);
        }
        let mut fee_for = |i: usize, o: usize| reads.fee_for(i, o);
        let sel = match fixed {
            Some(rec) => shape_for_inputs(&rec.inputs, amount, &mut fee_for)?,
            None => select_for_payment(&view.plain, amount, &mut fee_for)?,
        };
        let slots = reads.output_slots(&own, 1 + usize::from(sel.change > 0))?;
        let plan = build_send(SendInputs { key: env.key, inputs: &sel.inputs, target: root, amount, fee: sel.fee, output_slots: &slots, epoch_anchor: anchor, child_height: child })?;
        // The funding pays exactly the opening's root, exactly the swap's amount.
        let pays = plan.outputs.first();
        if pays.map(|o| (o.owner, o.amount)) != Some((root, amount)) {
            return Err(WalletError::Build("the built funding does not pay exactly the swap's amount to the contract's address".into()));
        }
        Ok(built_from_send(SendKind::Fund, digest, &plan, &root, env.now))
    };
    // A first funding: the wallet must hold enough and have held it for a few blocks, and the window must be open. Each of these is a "not yet", not an error.
    if existing.is_none() {
        if let Some(why) = &stop {
            return Ok(StepReport::new(SendKind::Fund, Outcome::Hold, format!("not funding: {why}")));
        }
        // A node that lags the clock (or cannot show its tip header) would build the funding on a stale tip and anchor: it holds, as `tick` does.
        if let Some(why) = crate::engine::noid_tip_time_blocker(reads.tip_time(tip), env.now) {
            return Ok(StepReport::new(SendKind::Fund, Outcome::Hold, format!("not funding: {why}")));
        }
        let total = view.plain_total().unwrap_or(0);
        // A node answer that fails a sanity check or a transient RPC failure is an error to show, never a reason to ask for a deposit or drop `.wallet-deposit.json`.
        let have_enough = match select_for_payment(&view.plain, amount, &mut |i, o| reads.fee_for(i, o)) {
            Ok(_) => true,
            Err(e @ (WalletError::Decode(_) | WalletError::Rpc(_))) => return Err(e),
            Err(_) => false,
        };
        if !have_enough {
            let _ = deposit_ready(env, tip, false, total)?;
            let mut rep = StepReport::new(
                SendKind::Fund,
                Outcome::Hold,
                format!("the wallet holds {total} micro-NOID of plain coins; the funding needs the amount {amount} and its fee. Deposit to {} and run this again", own.to_bech32()),
            );
            rep.notes.push(format!("{} native-asset carrier(s) in the wallet are never counted or spent", view.carriers));
            return Ok(rep);
        }
        if let Some(wait) = deposit_ready(env, tip, true, total)? {
            return Ok(StepReport::new(SendKind::Fund, Outcome::Hold, wait));
        }
    }
    drive(env, SendKind::Fund, &rpath, existing, tip, unspent, stop.clone(), judge, build)
}

// ---------------------------------------------------------------- recovery

/// The recovery close fee of this swap: exactly `max_fee` under contract v2, the node's current fee clamped to `[5,800, max_fee]` under v1
/// (the engine's own rule, [`close_fee_for`]).
pub fn recovery_fee<T: NoidWalletTarget + ?Sized>(file: &T, reads: &NodeReads<'_>) -> Result<u64, WalletError> {
    let est = reads.fee_for(1, 1)?;
    let obs = NoidObservation { fee_estimate_1_1: Some(est), fee_floor: Some(0), ..Default::default() };
    Ok(close_fee_for(file.contract_version(), &obs, file.max_fee_micronoid()))
}

/// Take the NOID back from the contract at or after the deadline (the contract pays its committed recovery recipient: the wallet). `fee` is the close fee
/// (the engine's `refund_noid` fee, or [`recovery_fee`]).
pub fn recover<T: NoidWalletTarget + ?Sized>(env: &FlowEnv<'_, T>, fee: u64) -> Result<StepReport, WalletError> {
    check_wallet(env)?;
    let file = env.file;
    let opening = checked_opening(file)?;
    let instance = file.recovery_instance()?;
    let digest = file.public_digest();
    let rpath = record_path(env.swap_path, SendKind::Recover);
    let reads = NodeReads::new(env.rpc);
    let tip = reads.tip()?;
    let own = env.key.address();
    let deadline = file.deadline_height();
    let existing = SendRecord::load(&rpath, &digest)?;
    if let Some(r) = &existing {
        let same = r.inputs.len() == 1
            && r.inputs[0] == WalletSlot { slot_index: instance.slot_index, amount: instance.amount_micronoid, creation_id: instance.creation_id };
        if !same {
            return refuse("the recorded recovery is for another instance than the one this swap file records; it is left alone");
        }
    }
    let (at_root, _) = reads.root_instances_for_slot(file.opening_hex(), Some(instance.slot_index))?;
    let listed = at_root.iter().any(|r| r.slot_index == instance.slot_index && r.creation_id == instance.creation_id && r.amount_micronoid == instance.amount_micronoid);
    if existing.is_none() && !listed {
        return Ok(StepReport::new(SendKind::Recover, Outcome::Hold, "the swap's instance is not at the contract's address (closed, or not visible on this node): nothing to recover from here; run `tick` to see what happened"));
    }
    if tip.saturating_add(1) < deadline {
        return Ok(StepReport::new(
            SendKind::Recover,
            Outcome::Hold,
            format!("the recovery branch opens at the deadline {deadline}; the next block is {}", tip.saturating_add(1)),
        ));
    }
    let unspent = existing.as_ref().map_or(listed, |r| instance_unspent(r, &at_root));
    let judge = || {
        Ok((
            Outcome::Done,
            format!("the instance is no longer at the contract and the recorded recovery is final on every block it could have been in: look at the wallet's coins with `{} balance`", file.wallet_cmd_prefix()),
        ))
    };
    let build = |_fixed: Option<&SendRecord>| -> Result<Built, WalletError> {
        let (child, anchor) = height_and_anchor(&reads)?;
        if let Some(why) = rotation_hold(file, child) {
            return refuse(why);
        }
        let slots = reads.output_slots(&own, 1)?;
        let plan = build_recovery(RecoveryInputs { opening: &opening, instance: &instance, key: env.key, output_slot: slots[0], fee, epoch_anchor: anchor, call_height: child })?;
        let rec = SendRecord::from_recovery(digest, &plan, env.now);
        Ok(Built { amount: plan.amount_out, fee: plan.fee, change: 0, target: plan.recipient.to_bech32(), inputs: 1, child_height: plan.call_height, record: rec, left_over: 0 })
    };
    drive(env, SendKind::Recover, &rpath, existing, tip, unspent, None, judge, build)
}

// ---------------------------------------------------------------- sweep

/// Sweep everything spendable, minus the fee, to the payout address stored (and sealed) in the swap file.
pub fn sweep<T: NoidWalletTarget + ?Sized>(env: &FlowEnv<'_, T>) -> Result<StepReport, WalletError> {
    check_wallet(env)?;
    let file = env.file;
    let payout = match file.wallet_record().and_then(|w| w.payout.as_deref()) {
        Some(p) => Address::parse(p).map_err(|e| WalletError::Refused(format!("the payout address: {e}")))?,
        None => return refuse("this swap has no payout address: the sweep is refused"),
    };
    let own = env.key.address();
    if payout == own {
        return refuse("the payout address is the swap wallet itself");
    }
    let opening = checked_opening(file)?;
    if payout == opening.root() {
        return refuse("the payout address is the contract's address");
    }
    let digest = file.public_digest();
    let rpath = record_path(env.swap_path, SendKind::Sweep);
    let fund_rec = SendRecord::load(&record_path(env.swap_path, SendKind::Fund), &digest)?;
    let recover_rec = SendRecord::load(&record_path(env.swap_path, SendKind::Recover), &digest)?;
    let existing = SendRecord::load(&rpath, &digest)?;
    if let Some(r) = &existing {
        if r.target != payout.to_bech32() {
            return refuse("the recorded sweep goes to another address than this swap's payout address; it is left alone");
        }
    }
    let reads = NodeReads::new(env.rpc);
    let tip = reads.tip()?;
    let (at_root, _) = reads.root_instances_for_slot(file.opening_hex(), file.recorded_instance().map(|i| i.slot_index))?;
    let view = reads.slots_by_owner(&own)?;
    if let Some(why) = file.sweep_blocker(&at_root, fund_rec.as_ref(), recover_rec.as_ref(), &view, tip) {
        return Ok(StepReport::new(SendKind::Sweep, Outcome::Hold, why));
    }
    let unspent = existing.as_ref().is_some_and(|r| all_unspent(r, &view.plain));
    let build = |fixed: Option<&SendRecord>| -> Result<Built, WalletError> {
        let (child, anchor) = height_and_anchor(&reads)?;
        if let Some(why) = rotation_hold(file, child) {
            return refuse(why);
        }
        let mut fee_for = |i: usize, o: usize| reads.fee_for(i, o);
        let (inputs, fee, amount, left_over) = match fixed {
            Some(rec) => {
                let n = rec.inputs.len();
                let total = rec.inputs.iter().try_fold(0u64, |a, s| a.checked_add(s.amount)).ok_or_else(|| WalletError::Refused("overflow".into()))?;
                let fee = fee_for(n, 1)?;
                let amount = total.checked_sub(fee).filter(|a| *a > 0).ok_or(WalletError::Funds { need: fee.saturating_add(1), have: total })?;
                check_sweep_fee(fee, total)?;
                (rec.inputs.clone(), fee, amount, 0usize)
            }
            None => {
                let s = select_for_sweep(&view.plain, &mut fee_for)?;
                (s.inputs, s.fee, s.amount, s.left_over)
            }
        };
        let slots = reads.output_slots(&own, 1)?;
        let plan = build_send(SendInputs { key: env.key, inputs: &inputs, target: payout, amount, fee, output_slots: &slots, epoch_anchor: anchor, child_height: child })?;
        if plan.change != 0 || plan.outputs.len() != 1 || plan.outputs[0].owner != payout {
            return Err(WalletError::Build("the built sweep is not one output to the payout address".into()));
        }
        let mut built = built_from_send(SendKind::Sweep, digest, &plan, &payout, env.now);
        built.left_over = left_over;
        Ok(built)
    };
    // F-10: when an earlier sweep record is spent and final (`Next::Judge`), check whether more spendable coins
    // above the fee-share rule remain (e.g. >1,020 UTXOs or a late deposit). If so, retire the completed record
    // (on submit) and sweep the remainder instead of stranding coins behind `Outcome::Done`.
    let mut retired_note: Option<String> = None;
    let mut existing = existing;
    if let Some(rec) = &existing {
        if next_step(rec, tip, unspent, None) == Next::Judge {
            let mut fee_for = |i: usize, o: usize| reads.fee_for(i, o);
            match select_for_sweep(&view.plain, &mut fee_for) {
                Ok(_) => {
                    let prev_txid = rec.txid.clone();
                    let built = build(None)?;
                    if env.submit {
                        archive_record(&rpath, &prev_txid)?;
                    }
                    let mut rep = StepReport::new(SendKind::Sweep, Outcome::DryRun, "");
                    rep.txid = Some(built.record.txid.clone());
                    rep.built_now = true;
                    rep.amount = Some(built.amount);
                    rep.fee = Some(built.fee);
                    rep.change = Some(built.change);
                    rep.target = Some(built.target.clone());
                    rep.inputs = Some(built.inputs);
                    rep.child_height = Some(built.child_height);
                    rep.notes.push(format!(
                        "the previous sweep {prev_txid} is final and more spendable coins remain in the wallet: sweeping the remainder"
                    ));
                    if built.left_over > 0 {
                        rep.notes.push(format!(
                            "{} spendable coin(s) remain for another sweep (a single transaction spends at most {} coins); run `{} sweep` again after this sweep is final",
                            built.left_over,
                            super::MAX_INPUTS,
                            file.wallet_cmd_prefix()
                        ));
                    }
                    if !env.submit {
                        rep.summary = format!(
                            "dry run: the sweep transaction {} is built, proved and verified; nothing was written or sent",
                            built.record.txid
                        );
                    } else {
                        built.record.save(&rpath)?;
                        let sub = submit_bytes(&built.record.txid, &built.record.intent_hex, env.nodes);
                        rep.outcome = verdict_outcome(&sub);
                        rep.summary = sub.describe();
                        rep.submit = Some(sub);
                    }
                    if view.carriers > 0 {
                        rep.notes.push(format!("{} native-asset carrier(s) are left in the wallet: the tool never spends them (import the wallet secret into the stock wallet to move them)", view.carriers));
                    }
                    return Ok(rep);
                }
                Err(e @ (WalletError::Rpc(_) | WalletError::Decode(_))) => return Err(e),
                Err(_) => {
                    if !view.plain.is_empty() {
                        retired_note = Some(format!(
                            "{} dust plain coin(s) remain in the wallet below the fee-share rule and are left unswept",
                            view.plain.len()
                        ));
                    }
                    existing = Some(rec.clone());
                }
            }
        }
    }
    let judge = || Ok((Outcome::Done, "the recorded sweep's coins are spent and final: the payout address has them".to_string()));
    let mut rep = drive(env, SendKind::Sweep, &rpath, existing, tip, unspent, None, judge, build)?;
    if let Some(note) = retired_note {
        rep.notes.push(note);
    }
    if view.carriers > 0 {
        rep.notes.push(format!("{} native-asset carrier(s) are left in the wallet: the tool never spends them (import the wallet secret into the stock wallet to move them)", view.carriers));
    }
    Ok(rep)
}

// ---------------------------------------------------------------- export

/// The backup of the wallet: `m` and the 699-byte opening (amendment D). The caller prints them once and only on an explicit flag.
pub struct Export {
    pub address: String,
    pub master_secret_hex: zeroize::Zeroizing<String>,
    pub opening_hex: String,
}

pub fn export<T: NoidWalletTarget + ?Sized>(file: &T, pass: &Passphrase) -> Result<Export, WalletError> {
    let key = file.decrypt_wallet_key(pass).map_err(|e| WalletError::Refused(e.to_string()))?;
    if key.address().to_bech32() != file.alice_noid() {
        return refuse("the wallet secret does not derive the swap's recovery address");
    }
    Ok(Export {
        address: key.address().to_bech32(),
        master_secret_hex: zeroize::Zeroizing::new(hex::encode(key.master().bytes())),
        opening_hex: file.opening_hex().to_string(),
    })
}

// ---------------------------------------------------------------- the engine executors

/// Performs the engine's `fund_noid` and `refund_noid` from the swap wallet. Every other action is refused. The decisions are the engine's; this adds
/// refusals only. A submit whose outcome is unknown is reported as such (the runner then holds a funding and retries a recovery with the same bytes).
pub struct WalletExecutor<R: JsonRpc> {
    pub swap_path: std::path::PathBuf,
    pub rpc: R,
    pub nodes: Vec<(String, Box<dyn IntentSubmitter>)>,
    pub passphrase: Passphrase,
    /// The report of the last step, for the operator.
    pub last_report: Option<StepReport>,
}

impl<R: JsonRpc> WalletExecutor<R> {
    pub fn new(swap_path: std::path::PathBuf, rpc: R, nodes: Vec<(String, Box<dyn IntentSubmitter>)>, passphrase: Passphrase) -> Self {
        Self { swap_path, rpc, nodes, passphrase, last_report: None }
    }

    fn run(&mut self, file: &SwapFile, now: u64, step: impl FnOnce(&FlowEnv<'_>) -> Result<StepReport, WalletError>) -> Result<StepReport, ExecError> {
        let m = file.decrypt_wallet(&self.passphrase).map_err(|e| ExecError::not_sent(e.to_string()))?;
        let key = WalletKey::from_secret(m);
        let refs: Vec<(&str, &dyn IntentSubmitter)> = self.nodes.iter().map(|(n, s)| (n.as_str(), s.as_ref())).collect();
        let env = FlowEnv { swap_path: &self.swap_path, file, key: &key, rpc: &self.rpc, nodes: &refs, submit: true, now };
        step(&env).map_err(|e| ExecError::not_sent(e.to_string()))
    }
}

impl<R: JsonRpc> Executor for WalletExecutor<R> {
    fn execute(&mut self, file: &SwapFile, action: &Action, now: u64) -> Result<Option<Event>, ExecError> {
        let rep = match action {
            Action::FundNoid { amount_micronoid } => {
                if *amount_micronoid != file.public.params.amount_micronoid {
                    return Err(ExecError::not_sent("the engine's funding amount is not the swap file's amount"));
                }
                self.run(file, now, fund)?
            }
            Action::RefundNoid { fee_micronoid, .. } => {
                let fee = *fee_micronoid;
                self.run(file, now, move |env| recover(env, fee))?
            }
            other => return Err(ExecError::not_sent(format!("the swap wallet does not perform {}", other.kind()))),
        };
        let txid = rep.txid.clone();
        let height = rep.child_height;
        let outcome = rep.outcome;
        let summary = rep.summary.clone();
        self.last_report = Some(rep);
        match (outcome, action) {
            (Outcome::Sent, Action::FundNoid { .. }) => Ok(Some(Event::FundingSubmitted { txid })),
            (Outcome::Sent, Action::RefundNoid { call_height, .. }) => Ok(Some(Event::NoidRefundSubmitted { txid, call_height: height.unwrap_or(*call_height) })),
            (Outcome::MaybeSent, _) => Err(ExecError::unknown(summary)),
            (Outcome::Done, _) => Ok(None),
            _ => Err(ExecError::not_sent(summary)),
        }
    }
}

#[cfg(test)]
mod sol_wallet_tests {
    use std::cell::RefCell;

    use serde_json::{json, Value};

    use super::*;
    use crate::secret::Secret;
    use crate::sol_params::{SolAsset, SolProfileName};
    use crate::sol_swapfile::SolSwapPublic;
    use crate::solkey::pubkey_b58;
    use crate::swapfile::KdfParams;
    use crate::watch::RpcError;

    struct MockNoidNode {
        tip: RefCell<u64>,
        tip_time: RefCell<Option<u64>>,
        anchor: RefCell<[u8; 32]>,
        wallet_slots: RefCell<Vec<(u32, u64, u64, String)>>, // (slot, value, creation_id, owner)
        contract_instances: RefCell<Vec<NoidInstance>>,
        contract_root: String,
        fee_1_1: u64,
        fee_1_2: u64,
        submitted: RefCell<Vec<String>>,
    }

    impl MockNoidNode {
        fn new(tip: u64, tip_time: u64, contract_root: String) -> Self {
            Self {
                tip: RefCell::new(tip),
                tip_time: RefCell::new(Some(tip_time)),
                anchor: RefCell::new([0x33u8; 32]),
                wallet_slots: RefCell::new(Vec::new()),
                contract_instances: RefCell::new(Vec::new()),
                contract_root,
                fee_1_1: 10_000,
                fee_1_2: 12_000,
                submitted: RefCell::new(Vec::new()),
            }
        }

        fn add_wallet_coin(&self, slot: u32, value: u64, creation_id: u64, owner: &Address) {
            self.wallet_slots
                .borrow_mut()
                .push((slot, value, creation_id, owner.to_bech32()));
        }

        fn set_contract_instances(&self, instances: Vec<NoidInstance>) {
            *self.contract_instances.borrow_mut() = instances;
        }
    }

    impl JsonRpc for MockNoidNode {
        fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
            match method {
                "paranoid_blockCount" => Ok(json!(*self.tip.borrow())),
                "paranoid_getBlockHeader" => match *self.tip_time.borrow() {
                    Some(ts) => Ok(json!({ "timestamp": ts })),
                    None => Ok(Value::Null),
                },
                "paranoid_getEpochAnchor" => Ok(json!(hex::encode(*self.anchor.borrow()))),
                "paranoid_estimateFeeDetailed" => {
                    let n_out = params.get(1).and_then(Value::as_u64).unwrap_or(1);
                    let fee = if n_out >= 2 { self.fee_1_2 } else { self.fee_1_1 };
                    Ok(json!({ "fee_micronoid": fee }))
                }
                "paranoid_getSlotHintsSalted" => {
                    let count = params.get(0).and_then(Value::as_u64).unwrap_or(1) as u32;
                    let hints: Vec<u32> = (500..500 + count).collect();
                    Ok(json!(hints))
                }
                "paranoid_getSlotsByOwner" => {
                    let owner = params.get(0).and_then(Value::as_str).unwrap_or("");
                    let list: Vec<Value> = self
                        .wallet_slots
                        .borrow()
                        .iter()
                        .filter(|(_, _, _, o)| o == owner)
                        .map(|(s, v, cid, o)| {
                            json!({
                                "slot_index": s,
                                "value": v,
                                "creation_id": cid,
                                "owner": o,
                                "empty": false,
                            })
                        })
                        .collect();
                    Ok(json!(list))
                }
                "paranoid_getObjectInstances" => {
                    let slots: Vec<Value> = self
                        .contract_instances
                        .borrow()
                        .iter()
                        .map(|i| {
                            json!({
                                "slot_index": i.slot_index,
                                "value": i.amount_micronoid,
                                "creation_id": i.creation_id,
                                "owner": self.contract_root,
                                "empty": false,
                            })
                        })
                        .collect();
                    Ok(json!({
                        "height": *self.tip.borrow(),
                        "slots": slots,
                        "next_slot": Value::Null,
                    }))
                }
                other => Err(RpcError::Decode(format!("unexpected mock RPC method {other}"))),
            }
        }
    }

    impl IntentSubmitter for MockNoidNode {
        fn submit_tx_intent(&self, intent_hex: &str) -> Result<String, RpcError> {
            let bytes = hex::decode(intent_hex).map_err(|e| RpcError::Decode(e.to_string()))?;
            let txid = if let Ok(p) = noid_tx::PagedSpendIntent::from_bytes(&bytes) {
                noid_tx::hash_paged_spend(&p.pages).unwrap()
            } else {
                let obj = noid_tx::experimental_object::ObjectIntent::from_bytes(&bytes).unwrap();
                noid_tx::hash_paged_spend(&obj.spend.pages).unwrap()
            };
            let txid_hex = hex::encode(txid.0);
            self.submitted.borrow_mut().push(txid_hex.clone());
            Ok(txid_hex)
        }
    }

    fn make_sol_alice_with_wallet() -> (tempfile::TempDir, std::path::PathBuf, SolSwapFile, WalletKey, Address, Passphrase) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alice.sol.json");
        let pass = Passphrase::new("sol-wallet-flow-test-pass-123");
        let kdf = KdfParams::fast_for_tests();

        let claim_secret = Secret::from_bytes([0x42u8; 32]);
        let wallet_key = WalletKey::from_secret(Secret::from_bytes([0x77u8; 32]));
        let alice_noid = wallet_key.address();
        let bob_noid = h::addr([0xbb; 32]);
        let payout = h::addr([0xcc; 32]);
        let prog = pubkey_b58(&[0x11u8; 32]);
        let alice_sol = pubkey_b58(&[0x22u8; 32]);
        let bob_sol = pubkey_b58(&[0x33u8; 32]);

        // Pick an h_create well away from an epoch rotation boundary (multiple of 144 + 20)
        let base = ((params::TRIAL_START_HEIGHT / params::B_EPOCH) + 2) * params::B_EPOCH + 20;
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
            base,
        )
        .unwrap();

        let mut file = SolSwapFile::new_alice(public, &claim_secret, &pass, &kdf, 1_750_000_000).unwrap();
        file.attach_noid_wallet(&wallet_key, &payout.to_bech32(), &pass, &kdf)
            .unwrap();
        file.save_new(&path).unwrap();
        (dir, path, file, wallet_key, payout, pass)
    }

    #[test]
    fn sol_wallet_balance_fund_dry_run_submit_deposit_confirmations_and_guards() {
        let (_dir, path, file, key, _payout, pass) = make_sol_alice_with_wallet();
        let h0 = file.public.h_create;
        let now = 1_750_000_100u64;
        let node = MockNoidNode::new(h0, now - 10, file.public.contract_root.clone());

        // Export works strictly via SolSwapFile::decrypt_noid_wallet
        let exp = export(&file, &pass).unwrap();
        assert_eq!(exp.address, key.address().to_bech32());
        assert_eq!(exp.master_secret_hex.as_str(), hex::encode(key.master().bytes()));
        assert_eq!(exp.opening_hex, file.public.opening_hex);

        // 1. Empty wallet: balance reports covers=false; carriers are excluded from plain_total
        node.add_wallet_coin(1, 50_000_000, noid_tx::native_assets::NATIVE_CREATION_TAG | 1, &key.address());
        let b0 = balance(&file, &key, &node).unwrap();
        assert_eq!(b0.plain_total, 0);
        assert_eq!(b0.carriers, 1);
        assert!(!b0.covers);

        // Fund holds when balance insufficient
        let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &node)];
        let env_dry = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: false, now };
        let r_insufficient = fund(&env_dry).unwrap();
        assert_eq!(r_insufficient.outcome, Outcome::Hold);
        assert!(r_insufficient.summary.contains("Deposit to"));

        // 2. Deposit sufficient plain NOID
        node.add_wallet_coin(10, 12_000_000, 100, &key.address());
        let b1 = balance_for_address(&file, &key.address(), &node).unwrap();
        assert_eq!(b1.plain_total, 12_000_000);
        assert_eq!(b1.plain_coins, 1);
        assert_eq!(b1.need, 10_012_000);
        assert!(b1.covers);

        // 3. Stale tip header (> MAX_NOID_TIP_LAG_S) holds funding
        *node.tip_time.borrow_mut() = Some(now - crate::sol_engine::MAX_NOID_TIP_LAG_S - 60);
        let r_stale = fund(&env_dry).unwrap();
        assert_eq!(r_stale.outcome, Outcome::Hold);
        assert!(r_stale.summary.contains("not funding"), "{}", r_stale.summary);
        *node.tip_time.borrow_mut() = Some(now - 10);

        // 4. Past last_funding_tip = lock_by_height - (b_fund + b_final) holds funding
        let last = last_funding_tip(&file);
        assert_eq!(
            last,
            file.public.lock_by_height
                - (file.public.sol.profile.gates().b_fund + file.public.sol.profile.gates().b_final)
        );
        *node.tip.borrow_mut() = last + 1;
        let r_late = fund(&env_dry).unwrap();
        assert_eq!(r_late.outcome, Outcome::Hold);
        assert!(r_late.summary.contains("last funding height has passed"), "{}", r_late.summary);
        *node.tip.borrow_mut() = h0;

        // 5. T6 rotation guard refuses building in last rotation_guard_blocks of epoch
        let epoch_end = ((h0 / params::B_EPOCH) + 1) * params::B_EPOCH;
        *node.tip.borrow_mut() = epoch_end - 2;
        if last >= epoch_end - 2 {
            let err = fund(&env_dry).unwrap_err();
            assert!(err.to_string().contains("rotates in"), "{err}");
        }
        *node.tip.borrow_mut() = h0;

        // 6. Dry-run builds, proves, verifies, and writes NOTHING / sends NOTHING
        let r_dry = fund(&env_dry).unwrap();
        assert_eq!(r_dry.outcome, Outcome::DryRun);
        assert!(r_dry.built_now);
        assert_eq!(r_dry.amount, Some(10_000_000));
        assert_eq!(r_dry.target.as_deref(), Some(file.public.contract_root.as_str()));
        assert!(!record_path(&path, SendKind::Fund).exists());
        assert!(node.submitted.borrow().is_empty());

        // 7. Submit enforces DEPOSIT_CONFIRMATIONS = 2 before building & writing SendRecord
        let env_sub = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: true, now };
        let r_wait0 = fund(&env_sub).unwrap();
        assert_eq!(r_wait0.outcome, Outcome::Hold);
        assert_eq!(peek_deposit_first_seen(&path), Some(h0));
        assert!(!record_path(&path, SendKind::Fund).exists());

        *node.tip.borrow_mut() = h0 + 1;
        let r_wait1 = fund(&env_sub).unwrap();
        assert_eq!(r_wait1.outcome, Outcome::Hold);
        assert!(!record_path(&path, SendKind::Fund).exists());

        *node.tip.borrow_mut() = h0 + DEPOSIT_CONFIRMATIONS;
        let r_sent = fund(&env_sub).unwrap();
        assert_eq!(r_sent.outcome, Outcome::Sent);
        assert!(r_sent.built_now);
        let fund_rec_path = record_path(&path, SendKind::Fund);
        assert!(fund_rec_path.exists());
        let saved_rec = SendRecord::load(&fund_rec_path, &file.public.digest())
            .unwrap()
            .unwrap();
        assert_eq!(Some(saved_rec.txid.clone()), r_sent.txid);
        assert_eq!(node.submitted.borrow().len(), 1);

        // 8. Re-running fund --submit inside epoch window resends EXACT same txid/bytes (never builds a 2nd funding)
        let r_resend = fund(&env_sub).unwrap();
        assert_eq!(r_resend.outcome, Outcome::Sent);
        assert!(!r_resend.built_now);
        assert_eq!(r_resend.txid, r_sent.txid);
        assert_eq!(node.submitted.borrow().len(), 2);
        assert_eq!(node.submitted.borrow()[0], node.submitted.borrow()[1]);
    }

    #[test]
    fn sol_wallet_recover_and_sweep_lifecycle_with_f10_multi_sweep() {
        let (_dir, path, mut file, key, payout, _pass) = make_sol_alice_with_wallet();
        let d = file.public.deadline_height;
        let now = 1_750_000_500u64;
        // Pick a tip right at deadline - 1 so next block == deadline (and make sure it's not inside rotation guard)
        let recover_tip = {
            let mut t = d - 1;
            while matches!(file.rotation_guard(t + 1), RotationGuard::WaitForBoundary { .. }) {
                t += 1;
            }
            t
        };
        let node = MockNoidNode::new(d - 5, now - 10, file.public.contract_root.clone());
        let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &node)];

        // 1. Recover refused in Created phase
        let env_dry = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: false, now };
        assert!(recover(&env_dry, file.public.max_fee_micronoid).is_err());

        // Move to NoidFunded without slot -> refused
        file.phase = SolPhase::NoidFunded;
        let env_no_slot = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: false, now };
        assert!(recover(&env_no_slot, file.public.max_fee_micronoid).is_err());

        // Set funded slot and place instance on chain
        file.noid_funded_slot = Some((42, 777));
        node.set_contract_instances(vec![NoidInstance {
            slot_index: 42,
            creation_id: 777,
            amount_micronoid: file.public.amount_micronoid,
        }]);

        // 2. recovery_fee returns exact HashTimeLockV2 max_fee_micronoid
        let rfee = recovery_fee(&file, &NodeReads::new(&node)).unwrap();
        assert_eq!(rfee, file.public.max_fee_micronoid);

        // 3. Before deadline: recover returns Outcome::Hold
        let env_pre = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: false, now };
        let r_early = recover(&env_pre, rfee).unwrap();
        assert_eq!(r_early.outcome, Outcome::Hold);
        assert!(r_early.summary.contains("opens at the deadline"), "{}", r_early.summary);

        // 4. At/after deadline: dry-run builds & verifies, writes nothing; submit writes .wallet-recover.json BEFORE broadcast
        *node.tip.borrow_mut() = recover_tip;
        let r_rec_dry = recover(&env_pre, rfee).unwrap();
        assert_eq!(r_rec_dry.outcome, Outcome::DryRun);
        assert_eq!(r_rec_dry.fee, Some(file.public.max_fee_micronoid));
        assert_eq!(
            r_rec_dry.amount,
            Some(file.public.amount_micronoid - file.public.max_fee_micronoid)
        );
        assert!(!record_path(&path, SendKind::Recover).exists());

        let env_rec_sub = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: true, now };
        let r_rec_sub = recover(&env_rec_sub, rfee).unwrap();
        assert_eq!(r_rec_sub.outcome, Outcome::Sent);
        assert!(record_path(&path, SendKind::Recover).exists());

        // 5. Sweep blocked while phase is non-terminal (NoidFunded)
        node.add_wallet_coin(50, 9_900_000, 888, &key.address());
        let r_sw_nonterm = sweep(&env_pre).unwrap();
        assert_eq!(r_sw_nonterm.outcome, Outcome::Hold);
        assert!(r_sw_nonterm.summary.contains("only after the swap is over"), "{}", r_sw_nonterm.summary);

        // 6. Sweep blocked even in terminal Refunded phase if contract slot is still open!
        file.phase = SolPhase::Refunded;
        let env_term_dry = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: false, now };
        let r_sw_open = sweep(&env_term_dry).unwrap();
        assert_eq!(r_sw_open.outcome, Outcome::Hold);
        assert!(r_sw_open.summary.contains("still at the contract"), "{}", r_sw_open.summary);

        // 7. Contract slot closed -> sweep dry-run & submit succeed strictly to AAD-pinned payout
        node.set_contract_instances(vec![]);
        let r_sw_dry = sweep(&env_term_dry).unwrap();
        assert_eq!(r_sw_dry.outcome, Outcome::DryRun);
        assert_eq!(r_sw_dry.target.as_deref(), Some(payout.to_bech32().as_str()));
        assert!(!record_path(&path, SendKind::Sweep).exists());

        let env_term_sub = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: true, now };
        let r_sw_sub = sweep(&env_term_sub).unwrap();
        assert_eq!(r_sw_sub.outcome, Outcome::Sent);
        assert_eq!(r_sw_sub.target.as_deref(), Some(payout.to_bech32().as_str()));
        let sweep_rec_path = record_path(&path, SendKind::Sweep);
        let first_sweep = SendRecord::load(&sweep_rec_path, &file.public.digest())
            .unwrap()
            .unwrap();

        // 8. F-10 multi-sweep archiving: first sweep coin spent & final, new late coin arrives -> archives first record and sweeps remainder!
        node.wallet_slots.borrow_mut().clear();
        node.add_wallet_coin(60, 2_000_000, 999, &key.address());
        let mut final_tip = first_sweep.final_after_tip();
        while matches!(file.rotation_guard(final_tip + 1), RotationGuard::WaitForBoundary { .. }) {
            final_tip += 1;
        }
        *node.tip.borrow_mut() = final_tip;

        let r_sw2 = sweep(&env_term_sub).unwrap();
        assert_eq!(r_sw2.outcome, Outcome::Sent);
        assert_ne!(r_sw2.txid, r_sw_sub.txid);
        let archived = path
            .parent()
            .unwrap()
            .read_dir()
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .any(|name| name.contains(".wallet-sweep.") && name.ends_with(".done.json"));
        assert!(archived, "expected F-10 archived .done.json sweep record");
    }

    #[test]
    fn sol_wallet_recover_next_judge_preserves_recorded_txid() {
        let (_dir, path, mut file, key, _payout, _pass) = make_sol_alice_with_wallet();
        let d = file.public.deadline_height;
        let now = 1_750_000_900u64;
        let mut recover_tip = d - 1;
        while matches!(file.rotation_guard(recover_tip + 1), RotationGuard::WaitForBoundary { .. }) {
            recover_tip += 1;
        }
        let node = MockNoidNode::new(recover_tip, now - 10, file.public.contract_root.clone());
        let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &node)];

        file.phase = SolPhase::NoidFunded;
        file.noid_funded_slot = Some((42, 777));
        node.set_contract_instances(vec![NoidInstance {
            slot_index: 42,
            creation_id: 777,
            amount_micronoid: file.public.amount_micronoid,
        }]);

        let rfee = recovery_fee(&file, &NodeReads::new(&node)).unwrap();
        let env_sub = FlowEnv { swap_path: &path, file: &file, key: &key, rpc: &node, nodes: &nodes, submit: true, now };
        let r_sub = recover(&env_sub, rfee).unwrap();
        assert_eq!(r_sub.outcome, Outcome::Sent);
        let rec = SendRecord::load(&record_path(&path, SendKind::Recover), &file.public.digest())
            .unwrap()
            .unwrap();
        assert_eq!(r_sub.txid.as_deref(), Some(rec.txid.as_str()));

        // Close the contract slot and advance past `final_after_tip` so `next_step` returns `Next::Judge`.
        node.set_contract_instances(vec![]);
        *node.tip.borrow_mut() = rec.final_after_tip();

        let r_done = recover(&env_sub, rfee).unwrap();
        assert_eq!(r_done.outcome, Outcome::Done, "{}", r_done.summary);
        assert_eq!(
            r_done.txid,
            Some(rec.txid.clone()),
            "Next::Judge must preserve the recorded recovery txid"
        );
    }
}
