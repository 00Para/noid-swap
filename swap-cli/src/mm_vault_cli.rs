//! Live Parano1d `period_budget_wallet` (`mm_vault`) CLI and testable lifecycle operations.
//!
//! Subcommands (`swap-cli mm-vault <cmd>`):
//! - `create`    : validate parameters, enforce 8x-occupancy fee floor, compile `period_budget_wallet`,
//!                 write `mm-vault.json` atomically (`0600`, no overwrite), print root + RPC definition.
//! - `fund`      : fund `initial_root_address` from a sealed `WalletFile` via `wallet/send.rs`
//!                 with crash-safe pre-submit `SendRecord` persistence and automatic record archiving.
//! - `sync`      : query `paranoid_blockCount`, `paranoid_getObjectInstances`, `paranoid_getObjectStatus`,
//!                 enforce 18-block Parano1d finality before advancing successor openings / recoveries
//!                 or clearing expired `pending_tx`, and persist reconciled state atomically.
//! - `status`    : read-only status (live RPC when `--noid-rpc` / `--noid-fixture` supplied, else offline).
//! - `fund-htlc` : preflight-gated, busy-shard-safe, cold-refund-guarded, deadline/lock_by/T9-guarded
//!                 continuing spend (`prove_continuing_spend`) with crash-safe `pending_tx` persistence
//!                 BEFORE `paranoid_submitTxIntent` and exact-window `--retry-pending`.
//! - `match-wallet`: scan a directory (`wallet.key` + `wallet.meta` and `*.wallet`/`*.json`) for
//!                 cold recovery credentials matching `params.recovery_key`.
//! - `recover`   : strictly fail-closed before `recover_at`; terminal cold-key close (`prove_recovery_close`)
//!                 sweeping `balance - fee` to `recovery_key`.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use htlc_harness::mm_vault::{
    build_mm_vault, check_mm_vault_opening, prove_continuing_spend, prove_recovery_close,
    state_counters, verify_mm_vault_call, MIN_CONTINUING_PAYMENT_FEE_BASE,
};
use htlc_harness::MIN_CLOSE_FEE;
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::{ObjectIntent, ObjectOpening};
use noid_tx::TxInput;
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};

use crate::btc_swapfile::open_btc_bundle;
use crate::bundle::open_bundle;
use crate::client::raw::encode_intent;
use crate::client::{IntentSubmitter, RpcSubmitter};
use crate::engine::{MAX_NOID_TIP_DIFF, MAX_NOID_TIP_LAG_S};
use crate::maker::cli::scrub_sensitive_urls;
use crate::maker::config::{parse_noid_address, MmVaultConfig};
use crate::mm_vault_store::{
    append_successor_log, decode_mm_vault_opening, verify_successor_log_intact, MmVaultState, PendingVaultSend, SuccessorLogEntry,
    VaultTransitionRecord, VaultTxKind,
    DEFAULT_MAX_EPOCH_WARN_BLOCKS, DEFAULT_VAULT_LOCK_TIMEOUT_SECS, MAX_RETAINED_HISTORY,
    MAX_VALID_NOID_TIP, SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
};
use crate::params;
use crate::parano1d_ext::preflight::{
    evaluate_preflight_with_freshness, NodeStatusInfo, PreflightOptions,
    MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS,
};
use crate::parano1d_ext::{
    normalize_fixed_hex, read_regular_file_bounded, read_secret_file_0600, redact_url,
    system_now_unix,
};
use crate::secret::{sha256, Secret, SecretError};
use crate::sol_swapfile::SolSwapPublic;
use crate::swapfile::{detect_contract_version, Passphrase};
use crate::wallet::chain::NodeReads;
use crate::wallet::key::{
    RecoveryAuthority, WalletFile, WalletKey, MAX_WALLET_FILE_BYTES, WALLET_FILE_VERSION,
};
use crate::wallet::persist::{
    all_unspent, archive_record, next_step, submit_bytes, Next, SendKind, SendRecord, SubmitReport,
    SubmitVerdict,
};
use crate::wallet::send::{build_send, select_for_payment, shape_for_inputs, SendInputs};
use crate::watch::exec::ExecJsonRpc;
use crate::watch::http::{is_loopback_http, normalize_endpoint, HttpJsonRpc, HttpUrl};
use crate::watch::{FixtureRpc, JsonRpc, NoidInstance};

type Res<T> = Result<T, String>;

const MAX_RPC_TIMEOUT_SECS: u64 = 600;
const MAX_LOCK_TIMEOUT_SECS: u64 = 1800;
const MAX_BUNDLE_FILE_BYTES: usize = 512 * 1024;
const MAX_PASSPHRASE_FILE_BYTES: usize = 4 * 1024;
const NOID_PLAIN_KEY_MAGIC: &[u8; 16] = b"noid_plain_key_1";
const NOID_PLAIN_KEY_LEN: usize = 48;
const DEFAULT_MATCH_MAX_INDEX: u32 = 64;
const MAX_MATCH_MAX_INDEX: u32 = 256;
const MAX_MATCH_DIR_ENTRIES: usize = 128;
const MAX_RECOVERY_SECRET_STDIN_BYTES: usize = 4 * 1024;

const MM_VAULT_USAGE: &str = "usage:
  swap-cli mm-vault create --out FILE --vault-id ID
                           (--spending-key ADDR | --spending-wallet FILE)
                           --recovery-key ADDR [--payout-recipient ADDR]
                           --start-height N --period-blocks N --budget-micronoid N
                           --max-payout-micronoid N --max-fee-micronoid N
                           --min-retained-micronoid N --recover-at N
                           [--expected-claim-fee-micronoid N] [--allow-low-occupancy-fee] [--json]
  swap-cli mm-vault fund --vault FILE --wallet WALLETFILE --amount-micronoid N
                         (--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE]) [--submit-rpc URL]...
                         [--single-node-ok] [--require-dual-node]
                         [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                         [--passphrase-env VAR | --passphrase-file FILE]
                         [--dry-run] [--now UNIX] [--lock-timeout-secs 1..=1800]
                         [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--json]
  swap-cli mm-vault sync --vault FILE (--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE])
                         [--single-node-ok] [--require-dual-node]
                         [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                         [--dry-run] [--lock-timeout-secs 1..=1800]
                         [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--json]
  swap-cli mm-vault status --vault FILE [--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE]]
                           [--single-node-ok] [--require-dual-node]
                           [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                           [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--json]
  swap-cli mm-vault fund-htlc --vault FILE
                              (--alice-bundle FILE --spending-wallet FILE [--to ADDR] [--amount-micronoid N] | --retry-pending)
                              (--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE]) [--submit-rpc URL]...
                              [--single-node-ok] [--require-dual-node]
                              [--passphrase-env VAR | --passphrase-file FILE]
                              [--allow-hot-htlc-refund] [--allow-unchecked-bundle]
                              [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                              [--dry-run] [--lock-timeout-secs 1..=1800] [--json-refusals]
                              [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--json]
  swap-cli mm-vault match-wallet --vault FILE --dir DIR [--max-index 0..=256] [--json]
  swap-cli mm-vault recover --vault FILE
                            (--recovery-wallet FILE | --recovery-key-file FILE [--recovery-index N] [--max-index 0..=256] | --recovery-secret-stdin [--max-index 0..=256] | --retry-pending)
                            (--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE]) [--submit-rpc URL]...
                            [--single-node-ok] [--require-dual-node]
                            [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                            [--passphrase-env VAR | --passphrase-file FILE | --passphrase-stdin]
                            [--dry-run] [--lock-timeout-secs 1..=1800]
                            [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--json]";

// ---------------------------------------------------------------- strict JSON (no duplicate keys)

struct StrictJsonSeed;

impl<'de> DeserializeSeed<'de> for StrictJsonSeed {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(StrictJsonVisitor)
    }
}

struct StrictJsonVisitor;

impl<'de> Visitor<'de> for StrictJsonVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a valid JSON value without duplicate object keys")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }

    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        serde_json::Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| de::Error::custom("non-finite JSON number"))
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_string()))
    }

    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }

    fn visit_none<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut out = Vec::new();
        while let Some(item) = seq.next_element_seed(StrictJsonSeed)? {
            out.push(item);
        }
        Ok(Value::Array(out))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if out.contains_key(&key) {
                return Err(de::Error::custom(format!("duplicate JSON key {key:?}")));
            }
            let val = map.next_value_seed(StrictJsonSeed)?;
            out.insert(key, val);
        }
        Ok(Value::Object(out))
    }
}

fn parse_strict_json(raw: &str) -> Res<Value> {
    let mut de = serde_json::Deserializer::from_str(raw);
    let val = StrictJsonSeed
        .deserialize(&mut de)
        .map_err(|e| format!("invalid JSON: {e}"))?;
    de.end()
        .map_err(|e| format!("trailing characters after JSON value: {e}"))?;
    Ok(val)
}

// ---------------------------------------------------------------- public request/report types

/// Parameters for creating a new `mm-vault.json` shard state file.
#[derive(Clone, Debug)]
pub struct CreateVaultRequest {
    pub out_path: PathBuf,
    pub vault_id: String,
    pub spending_key: String,
    pub recovery_key: String,
    pub payout_recipient: Option<String>,
    pub start_height: u64,
    pub period_blocks: u64,
    pub budget_micronoid: u64,
    pub max_payout_micronoid: u64,
    pub max_fee_micronoid: u64,
    pub min_retained_micronoid: u64,
    pub recover_at: u64,
    pub expected_claim_fee_micronoid: Option<u64>,
    pub allow_low_occupancy_fee: bool,
}

/// Result of `create_vault`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CreateVaultReport {
    pub ok: bool,
    pub vault_path: String,
    pub vault_id: String,
    pub root_address: String,
    pub initial_opening_hex: String,
    pub next_boundary_height: u64,
    pub warnings: Vec<String>,
    pub rpc_definition_json: Value,
}

/// Request for `fund_vault` (standard `WalletFile` -> `initial_root_address`).
#[derive(Clone, Debug)]
pub struct FundVaultRequest {
    pub vault_path: PathBuf,
    pub amount_micronoid: u64,
    pub dry_run: bool,
    pub lock_timeout: Duration,
}

/// Structured submission outcome shared by `fund`, `fund-htlc`, and `recover`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitSummary {
    pub verdict: String,
    pub accepted: Vec<String>,
    pub already_pending: Vec<String>,
    pub rejected: Vec<(String, String)>,
    pub unknown: Vec<(String, String)>,
    pub summary: String,
}

impl SubmitSummary {
    fn from_report(rep: &SubmitReport) -> Self {
        let verdict = match rep.verdict() {
            SubmitVerdict::Sent => "sent",
            SubmitVerdict::MaybeSent => "maybe_sent",
            SubmitVerdict::NotSent => "not_sent",
        };
        let mut out = Self {
            verdict: verdict.to_string(),
            accepted: rep.accepted.clone(),
            already_pending: rep.already_pending.clone(),
            rejected: rep.rejected.clone(),
            unknown: rep.unknown.clone(),
            summary: rep.describe(),
        };
        out.scrub_urls(&[]);
        out
    }

    /// Scrub all inline and explicit sensitive RPC URLs from every field (H-8).
    pub fn scrub_urls(&mut self, urls: &[&str]) {
        for s in &mut self.accepted {
            *s = scrub_sensitive_urls(s, urls);
        }
        for s in &mut self.already_pending {
            *s = scrub_sensitive_urls(s, urls);
        }
        for (n, msg) in &mut self.rejected {
            *n = scrub_sensitive_urls(n, urls);
            *msg = scrub_sensitive_urls(msg, urls);
        }
        for (n, msg) in &mut self.unknown {
            *n = scrub_sensitive_urls(n, urls);
            *msg = scrub_sensitive_urls(msg, urls);
        }
        self.summary = scrub_sensitive_urls(&self.summary, urls);
    }

    fn is_ok(&self) -> bool {
        self.verdict != "not_sent"
    }
}

/// Result of `fund_vault`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FundVaultReport {
    pub ok: bool,
    pub dry_run: bool,
    pub resent_existing: bool,
    pub vault_id: String,
    pub target_root: String,
    pub txid: String,
    pub amount_micronoid: u64,
    pub fee_micronoid: u64,
    pub change_micronoid: u64,
    pub child_height: u64,
    pub record_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit: Option<SubmitSummary>,
    pub warnings: Vec<String>,
}

/// Result of `sync_vault` / `offline_vault_status`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VaultStatusReport {
    pub ok: bool,
    pub synced_live: bool,
    pub persisted: bool,
    pub vault_id: String,
    pub vault_path: String,
    pub current_root_address: String,
    pub current_slot: Option<u64>,
    pub current_creation_id: Option<u64>,
    pub balance_micronoid: u64,
    pub remaining_budget_micronoid: u64,
    pub spent_in_period_micronoid: u64,
    pub max_sell_payout_micronoid: u64,
    pub next_boundary_height: u64,
    pub tip_height: u64,
    pub start_height: u64,
    pub recover_at: u64,
    pub blocks_until_recover: u64,
    pub in_recovery_phase: bool,
    pub closed: bool,
    pub busy_pending_tx: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_kind: Option<VaultTxKind>,
    #[serde(default)]
    pub pending_observed_confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_inclusion_height: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_block_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_payout_recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_payout_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconciled_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_payout_recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_payout_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleared_pending_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleared_pending_kind: Option<String>,
    pub history_len: usize,
    pub warnings: Vec<String>,
}

/// Request for `fund_htlc_from_vault`.
#[derive(Clone, Debug)]
pub struct FundHtlcRequest {
    pub vault_path: PathBuf,
    pub alice_bundle_path: Option<PathBuf>,
    pub to_override: Option<String>,
    pub amount_override: Option<u64>,
    pub allow_hot_htlc_refund: bool,
    pub allow_unchecked_bundle: bool,
    pub retry_pending: bool,
    pub dry_run: bool,
    pub preflight_opts: PreflightOptions,
    pub lock_timeout: Duration,
}

/// Default poll interval while waiting for `tip` to reach `call_height - 1` after a period-reset pre-prove.
pub const DEFAULT_PERIOD_RESET_POLL_INTERVAL: Duration = Duration::from_secs(1);

/// Default maximum bounded wait after a period-reset pre-prove before aborting cleanly without persisting `pending_tx`.
pub const DEFAULT_PERIOD_RESET_MAX_WAIT: Duration = Duration::from_secs(120);

/// Configuration for live RPC period-reset pre-proving (`call_height = tip + 3` + bounded tip wait).
///
/// On Parano1d, `period_budget_wallet` commits `State1_new = call_height + period_blocks` whenever
/// `call_height >= next_boundary_height`, so a period-resetting call is valid ONLY at exact block
/// `call_height`. Because GKR proving takes ~18-25s (~1 block on live Parano1d), live RPC callers
/// pre-prove for `tip + 3`, observe the chain still below `call_height - 1` after proving, and wait
/// for `tip` to tick to `tip + 2` (`call_height - 1`) before persisting and submitting at T+0.5s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PeriodResetPreproveConfig {
    pub poll_interval: Duration,
    pub max_wait: Duration,
}

impl Default for PeriodResetPreproveConfig {
    fn default() -> Self {
        Self {
            poll_interval: DEFAULT_PERIOD_RESET_POLL_INTERVAL,
            max_wait: DEFAULT_PERIOD_RESET_MAX_WAIT,
        }
    }
}

/// Result of `fund_htlc_from_vault`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FundHtlcReport {
    pub ok: bool,
    pub dry_run: bool,
    pub retried_pending: bool,
    /// Structured pending indicator for Wave 3 `--retry-pending` alignment (`Some(false)` when no
    /// pending_tx exists; `Some(true)` when a pending_tx is tracked).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<bool>,
    /// Machine-readable status (`"submitted"`, `"dry_run"`, `"no_pending_tx"`, `"awaiting_finality"`,
    /// `"rolled_back_not_sent"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub vault_id: String,
    pub txid: String,
    pub call_height: u64,
    pub anchor_height: u64,
    pub payout_recipient: String,
    pub payout_micronoid: u64,
    pub fee_micronoid: u64,
    pub expected_successor_root: String,
    pub expected_successor_slot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit: Option<SubmitSummary>,
    pub warnings: Vec<String>,
}

/// Request for `recover_vault`.
#[derive(Clone, Debug)]
pub struct RecoverVaultRequest {
    pub vault_path: PathBuf,
    pub retry_pending: bool,
    pub dry_run: bool,
    pub lock_timeout: Duration,
}

/// Result of `recover_vault`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecoverVaultReport {
    pub ok: bool,
    pub dry_run: bool,
    pub retried_pending: bool,
    pub vault_id: String,
    pub txid: String,
    pub call_height: u64,
    pub anchor_height: u64,
    pub recovery_recipient: String,
    pub swept_micronoid: u64,
    pub fee_micronoid: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit: Option<SubmitSummary>,
    pub warnings: Vec<String>,
}

/// Request for `match_vault_wallets` (`mm-vault match-wallet`).
#[derive(Clone, Debug)]
pub struct MatchWalletRequest {
    pub vault_path: PathBuf,
    pub dir: PathBuf,
    pub max_index: u32,
}

/// Matched wallet entry inside a scanned directory (basename only, never full paths).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalletMatchEntry {
    pub kind: String,
    pub filename: String,
    pub index: Option<u32>,
}

/// Result of `match_vault_wallets` (`mm-vault match-wallet`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchWalletReport {
    pub ok: bool,
    pub recovery_address: String,
    pub matches: Vec<WalletMatchEntry>,
    pub unique: bool,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------- shared RPC & verification helpers

#[derive(Deserialize)]
struct ObjectStatusSlotWire {
    slot_index: u32,
    value: u64,
    creation_id: u64,
    #[serde(default)]
    empty: bool,
}

#[derive(Deserialize)]
struct ObjectStatusWire {
    matches_opening: bool,
    #[serde(default)]
    #[allow(dead_code)]
    active_authority: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    tip_height: u64,
    #[serde(default)]
    slot: Option<ObjectStatusSlotWire>,
}

#[derive(Deserialize)]
struct TxInfoWire {
    tx_hash: String,
    height: u64,
    block_hash: String,
    #[serde(default)]
    #[allow(dead_code)]
    tx_position: Option<u32>,
}

#[derive(Deserialize)]
struct SecondBlockHeaderWire {
    timestamp: u64,
    #[serde(default)]
    height: Option<u64>,
    #[serde(default)]
    hash: Option<String>,
}

/// Maximum number of spendable (`> MIN_CLOSE_FEE`) and dust (`<= MIN_CLOSE_FEE`) UTXOs verified via
/// `paranoid_getObjectStatus` when no `tracked_slot` hit occurs, preventing dust-flood RPC DoS (H-1).
const MAX_VERIFIED_SPENDABLE_CANDIDATES: usize = 32;
const MAX_VERIFIED_DUST_CANDIDATES: usize = 16;

/// Direct 1-RPC `paranoid_getObjectStatus([opening_hex, slot_index])` check (H-1 + L1).
/// Fails closed if `matches_opening == true` alongside `slot: null` or mismatched `slot_index`.
fn verify_single_object_slot(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
    slot_index: u32,
) -> Res<Option<NoidInstance>> {
    let raw = rpc
        .call("paranoid_getObjectStatus", json!([opening_hex, slot_index]))
        .map_err(|e| format!("paranoid_getObjectStatus(slot={slot_index}) failed: {e}"))?;
    let st: ObjectStatusWire = serde_json::from_value(raw)
        .map_err(|e| format!("paranoid_getObjectStatus decode failed: {e}"))?;
    if !st.matches_opening {
        return Ok(None);
    }
    let Some(slot) = st.slot else {
        return Err(format!(
            "paranoid_getObjectStatus(slot={slot_index}) returned null slot alongside matches_opening=true"
        ));
    };
    if slot.empty {
        return Ok(None);
    }
    if slot.slot_index != slot_index {
        return Err(format!(
            "paranoid_getObjectStatus mismatch for slot {slot_index}: returned slot_index={}",
            slot.slot_index
        ));
    }
    Ok(Some(NoidInstance {
        slot_index: slot.slot_index,
        creation_id: slot.creation_id,
        amount_micronoid: slot.value,
    }))
}

/// Query live instances for `opening_hex` and verify via `paranoid_getObjectStatus`.
///
/// H-1 dust-flood protection:
/// - When `tracked_slot` is `Some(slot)`, queries `paranoid_getObjectStatus(opening_hex, slot)`
///   DIRECTLY FIRST (1 RPC call, avoiding paginated dust scans entirely when the tracked UTXO is live).
/// - When scanning via `paranoid_getObjectInstances`, prioritizes spendable (`> MIN_CLOSE_FEE`)
///   UTXOs sorted descending by amount and bounds `getObjectStatus` verification calls so a dust
///   flood can never DoS the caller.
fn query_verified_object_instances(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
    tracked_slot: Option<u32>,
) -> Res<Vec<NoidInstance>> {
    if let Some(slot) = tracked_slot {
        if let Some(inst) = verify_single_object_slot(rpc, opening_hex, slot)? {
            return Ok(vec![inst]);
        }
    }

    let reads = NodeReads::new(rpc);
    let (instances, _height) = reads
        .root_instances_for_slot(opening_hex, tracked_slot)
        .map_err(|e| format!("paranoid_getObjectInstances failed: {e}"))?;

    // Partition into spendable (> MIN_CLOSE_FEE) and dust (<= MIN_CLOSE_FEE), verifying top candidates.
    let mut spendable: Vec<NoidInstance> = Vec::new();
    let mut dust: Vec<NoidInstance> = Vec::new();
    for inst in instances {
        if inst.amount_micronoid > MIN_CLOSE_FEE {
            spendable.push(inst);
        } else {
            dust.push(inst);
        }
    }
    spendable.sort_by_key(|i| (std::cmp::Reverse(i.amount_micronoid), i.slot_index));
    dust.sort_by_key(|i| (std::cmp::Reverse(i.amount_micronoid), i.slot_index));

    let candidates = spendable
        .into_iter()
        .take(MAX_VERIFIED_SPENDABLE_CANDIDATES)
        .chain(dust.into_iter().take(MAX_VERIFIED_DUST_CANDIDATES));

    let mut verified = Vec::new();
    for inst in candidates {
        let Some(checked) = verify_single_object_slot(rpc, opening_hex, inst.slot_index)? else {
            continue;
        };
        if checked.slot_index != inst.slot_index
            || checked.creation_id != inst.creation_id
            || checked.amount_micronoid != inst.amount_micronoid
        {
            return Err(format!(
                "paranoid_getObjectStatus mismatch for slot {}: instances reported (cid={}, value={}), status reported (slot={}, cid={}, value={})",
                inst.slot_index,
                inst.creation_id,
                inst.amount_micronoid,
                checked.slot_index,
                checked.creation_id,
                checked.amount_micronoid
            ));
        }
        verified.push(inst);
    }
    Ok(verified)
}

/// Query `paranoid_getBlockHash [height]` and strictly require a canonical 64-char lowercase hex hash.
fn query_block_hash_strict(rpc: &dyn JsonRpc, height: u64, label: &str) -> Res<String> {
    let raw = rpc
        .call("paranoid_getBlockHash", json!([height]))
        .map_err(|e| format!("{label}: paranoid_getBlockHash({height}) failed: {e}"))?;
    let hash_str = raw
        .as_str()
        .ok_or_else(|| format!("{label}: paranoid_getBlockHash({height}) returned null/non-string"))?;
    normalize_fixed_hex(&format!("{label}.block_hash({height})"), hash_str, 32)
}

/// Query `paranoid_getTx(txid)` and cross-check `paranoid_getBlockHash(inclusion_height) == block_hash`
/// on the canonical chain (C-7). Returns `Ok(Some((inclusion_height, canonical_block_hash)))` ONLY
/// when the exact `txid` is confirmed in a block whose hash is currently canonical at that height.
fn query_canonical_tx_inclusion(
    rpc: &dyn JsonRpc,
    expected_txid: &str,
    label: &str,
) -> Res<Option<(u64, String)>> {
    let raw = rpc
        .call("paranoid_getTx", json!([expected_txid]))
        .map_err(|e| format!("{label}: paranoid_getTx({expected_txid}) failed: {e}"))?;
    if raw.is_null() {
        return Ok(None);
    }
    let info: TxInfoWire = serde_json::from_value(raw)
        .map_err(|e| format!("{label}: paranoid_getTx decode failed: {e}"))?;
    let got_txid = normalize_fixed_hex(&format!("{label}.getTx.tx_hash"), &info.tx_hash, 32)?;
    if got_txid != expected_txid {
        return Err(format!(
            "{label}: paranoid_getTx returned mismatched tx_hash {got_txid} (expected {expected_txid})"
        ));
    }
    if info.height == 0 || info.height >= MAX_VALID_NOID_TIP {
        return Err(format!(
            "{label}: paranoid_getTx({expected_txid}) returned out-of-range height {}",
            info.height
        ));
    }
    let tx_block_hash =
        normalize_fixed_hex(&format!("{label}.getTx.block_hash"), &info.block_hash, 32)?;

    let canon_raw = rpc
        .call("paranoid_getBlockHash", json!([info.height]))
        .map_err(|e| format!("{label}: paranoid_getBlockHash({}) failed: {e}", info.height))?;
    if canon_raw.is_null() {
        return Ok(None);
    }
    let canon_str = canon_raw.as_str().ok_or_else(|| {
        format!(
            "{label}: paranoid_getBlockHash({}) returned non-string",
            info.height
        )
    })?;
    let canon_hash = normalize_fixed_hex(
        &format!("{label}.getBlockHash({})", info.height),
        canon_str,
        32,
    )?;
    if canon_hash != tx_block_hash {
        // Block containing tx is not on the canonical chain (orphaned/reorged).
        return Ok(None);
    }
    Ok(Some((info.height, tx_block_hash)))
}

/// F5 second-node health, tip skew (`<= 2`), header timestamp freshness, and canonical
/// `paranoid_getBlockHash` cross-check at common and finalized heights (C-8).
fn check_second_node_f5(
    rpc: &dyn JsonRpc,
    second: &dyn JsonRpc,
    preflight_opts: &PreflightOptions,
    tip1: u64,
) -> Res<u64> {
    let status_val = second
        .call("paranoid_getNodeStatus", json!([]))
        .map_err(|e| format!("F5 second node paranoid_getNodeStatus failed: {e}"))?;
    let st2: NodeStatusInfo = serde_json::from_value(status_val)
        .map_err(|e| format!("F5 second node paranoid_getNodeStatus decode failed: {e}"))?;
    if !st2.synced {
        return Err("F5 second Parano1d node is not synced (synced = false)".to_string());
    }
    if st2.isolated_mining == Some(true) {
        return Err("F5 second Parano1d node reports isolated_mining = true".to_string());
    }
    if !preflight_opts.allow_testnet && st2.testnet == Some(true) {
        return Err(
            "F5 second Parano1d node reports testnet = true (pass --allow-testnet only for testnet)"
                .to_string(),
        );
    }

    let tip2 = NodeReads::new(second)
        .tip()
        .map_err(|e| format!("F5 second node paranoid_blockCount failed: {e}"))?;
    if tip2 >= MAX_VALID_NOID_TIP {
        return Err(format!(
            "F5 second Parano1d node reported out-of-range tip {tip2} (>= {MAX_VALID_NOID_TIP})"
        ));
    }
    let skew = tip1.abs_diff(tip2);
    if skew > MAX_NOID_TIP_DIFF {
        return Err(format!(
            "F5 dual-node tip skew too large: primary tip={tip1}, secondary tip={tip2} (skew={skew} > {MAX_NOID_TIP_DIFF})"
        ));
    }

    let hdr2_raw = second
        .call("paranoid_getBlockHeader", json!([tip2]))
        .map_err(|e| format!("F5 second node paranoid_getBlockHeader({tip2}) failed: {e}"))?;
    if hdr2_raw.is_null() {
        return Err(format!(
            "F5 second node paranoid_getBlockHeader({tip2}) returned null; cannot verify freshness"
        ));
    }
    let hdr2: SecondBlockHeaderWire = serde_json::from_value(hdr2_raw)
        .map_err(|e| format!("F5 second node paranoid_getBlockHeader decode failed: {e}"))?;
    if let Some(h) = hdr2.height {
        if h != tip2 {
            return Err(format!(
                "F5 second node paranoid_getBlockHeader({tip2}) returned mismatched height {h}"
            ));
        }
    }
    if let Some(raw_h) = hdr2.hash.as_deref() {
        normalize_fixed_hex("F5 second node header.hash", raw_h, 32)?;
    }
    let now = system_now_unix();
    let lag2 = now.saturating_sub(hdr2.timestamp);
    if hdr2.timestamp == 0 {
        return Err("F5 second node tip block header timestamp is 0".to_string());
    }
    if lag2 > MAX_NOID_TIP_LAG_S {
        return Err(format!(
            "F5 second node tip block header timestamp {} trails wall clock {} by {lag2} s (limit {MAX_NOID_TIP_LAG_S} s)",
            hdr2.timestamp, now
        ));
    }
    if hdr2.timestamp > now.saturating_add(MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS) {
        return Err(format!(
            "F5 second node tip block header timestamp {} is more than {MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS} s ahead of wall clock {}",
            hdr2.timestamp, now
        ));
    }

    let common_h = tip1.min(tip2);
    let h1_common = query_block_hash_strict(rpc, common_h, "F5 primary")?;
    let h2_common = query_block_hash_strict(second, common_h, "F5 secondary")?;
    if h1_common != h2_common {
        return Err(format!(
            "F5 dual-node chain fork at common height {common_h}: primary hash {h1_common} != secondary hash {h2_common}"
        ));
    }
    if common_h >= params::NOID_FINALITY_DEPTH {
        let finalized_h = common_h - params::NOID_FINALITY_DEPTH;
        let h1_fin = query_block_hash_strict(rpc, finalized_h, "F5 primary")?;
        let h2_fin = query_block_hash_strict(second, finalized_h, "F5 secondary")?;
        if h1_fin != h2_fin {
            return Err(format!(
                "F5 dual-node chain fork at finalized height {finalized_h}: primary hash {h1_fin} != secondary hash {h2_fin}"
            ));
        }
    }

    Ok(tip2)
}

/// Run mandatory Parano1d preflight (including wall-clock tip header timestamp freshness) on the
/// primary node and, when a second independent node (`rpc2`) is supplied, enforce F5 dual-node
/// consensus checks (synced, !isolated_mining, !testnet, tip skew <= 2, header timestamp freshness
/// on node 2, and matching `paranoid_getBlockHash` at common & finalized heights) (C-8).
fn run_preflight_and_f5(
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    preflight_opts: &PreflightOptions,
    tip1: u64,
    action_label: &str,
    warnings: &mut Vec<String>,
) -> Res<Option<u64>> {
    let preflight = evaluate_preflight_with_freshness(rpc, preflight_opts, true, None)
        .map_err(|e| format!("Parano1d preflight RPC failed (refusing {action_label}): {e}"))?;
    if !preflight.ok {
        return Err(format!(
            "Parano1d preflight failed (refusing {action_label}): {}",
            preflight.reasons.join("; ")
        ));
    }
    warnings.extend(preflight.warnings);

    match rpc2 {
        Some(second) => check_second_node_f5(rpc, second, preflight_opts, tip1).map(Some),
        None => Ok(None),
    }
}

/// Cross-check a specific object slot on the second F5 node, failing closed if the second node
/// disagrees on existence, `creation_id`, or `amount_micronoid` (C-8).
fn cross_check_object_slot_f5(
    second: &dyn JsonRpc,
    opening_hex: &str,
    slot_index: u32,
    expected: Option<&NoidInstance>,
    label: &str,
) -> Res<()> {
    let got = verify_single_object_slot(second, opening_hex, slot_index)
        .map_err(|e| format!("F5 second node {label} object status check failed: {e}"))?;
    match (expected, got) {
        (Some(exp), Some(sec))
            if sec.slot_index == exp.slot_index
                && sec.creation_id == exp.creation_id
                && sec.amount_micronoid == exp.amount_micronoid =>
        {
            Ok(())
        }
        (None, None) => Ok(()),
        (exp, sec) => Err(format!(
            "F5 dual-node object state mismatch for {label} (slot {slot_index}): primary={exp:?}, secondary={sec:?}"
        )),
    }
}

/// Select the active live UTXO for a vault shard from verified instances.
fn select_vault_instance(
    state: &MmVaultState,
    instances: &[NoidInstance],
    warnings: &mut Vec<String>,
) -> Option<NoidInstance> {
    if instances.is_empty() {
        return None;
    }
    if let Some(tracked_slot) = state.current_slot.and_then(|s| u32::try_from(s).ok()) {
        if let Some(found) = instances.iter().find(|i| {
            i.slot_index == tracked_slot
                && state
                    .current_creation_id
                    .is_none_or(|cid| i.creation_id == cid)
        }) {
            return Some(found.clone());
        }
    }
    if instances.len() > 1 {
        warnings.push(format!(
            "vault root {} has {} live UTXOs; selecting largest verified instance (continuing calls spend one UTXO at a time)",
            state.current_root_address,
            instances.len()
        ));
    }
    instances
        .iter()
        .max_by_key(|i| (i.amount_micronoid, std::cmp::Reverse(i.slot_index)))
        .cloned()
}

/// Read `(tip, child_height, epoch_anchor)` atomically within a single epoch.
fn read_height_and_anchor(reads: &NodeReads<'_>) -> Res<(u64, u64, [u8; 32])> {
    for _ in 0..3 {
        let before = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
        let anchor = reads
            .epoch_anchor()
            .map_err(|e| format!("paranoid_getEpochAnchor: {e}"))?;
        let after = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
        let child_before = before
            .checked_add(1)
            .ok_or_else(|| "tip height overflows u64".to_string())?;
        let child_after = after
            .checked_add(1)
            .ok_or_else(|| "tip height overflows u64".to_string())?;
        if params::epoch_anchor_height_for_child(child_before)
            == params::epoch_anchor_height_for_child(child_after)
        {
            if after >= MAX_VALID_NOID_TIP {
                return Err(format!(
                    "Parano1d node reported out-of-range tip {after} (>= {MAX_VALID_NOID_TIP}); refusing to prevent height saturation"
                ));
            }
            if anchor == [0u8; 32] {
                return Err("paranoid_getEpochAnchor returned all-zero anchor".to_string());
            }
            return Ok((after, child_after, anchor));
        }
    }
    Err("epoch anchor rotated while being read; retry command".to_string())
}

/// Validate a Parano1d tip height returned by a single RPC node (L4):
/// - Fails closed if `tip >= MAX_VALID_NOID_TIP` (`u64::MAX - 10_000`) to prevent `+ 1` / `+ 18` saturation.
/// - Fails closed on monotonic rollback (`tip < last_noid_tip`).
/// - Emits a visible warning if a single sync jumps by more than `DEFAULT_MAX_EPOCH_WARN_BLOCKS`
///   (`20_160` blocks, ~7 days) without breaking normal recovery-phase jumps.
fn validate_rpc_tip(tip: u64, last_noid_tip: u64, warnings: &mut Vec<String>) -> Res<()> {
    if tip >= MAX_VALID_NOID_TIP {
        return Err(format!(
            "Parano1d node reported out-of-range tip {tip} (>= {MAX_VALID_NOID_TIP}); refusing to prevent height saturation"
        ));
    }
    if tip < last_noid_tip {
        return Err(format!(
            "Parano1d tip regressed from {last_noid_tip} to {tip} (refusing rollback)"
        ));
    }
    if last_noid_tip > 0 {
        let delta = tip - last_noid_tip;
        if delta > DEFAULT_MAX_EPOCH_WARN_BLOCKS {
            warnings.push(format!(
                "large single-node tip jump detected: {last_noid_tip} -> {tip} (+{delta} blocks); verify node sync and chain consensus"
            ));
        }
    }
    Ok(())
}

/// Refuse resubmitting stored `pending_tx` bytes when the consensus owner-authorization version
/// at `next_block` (`tip + 1`) differs from the version active at `pending.call_height`.
pub fn check_pending_retry_auth_version(
    pending: &PendingVaultSend,
    next_block: u64,
) -> Res<()> {
    check_pending_retry_auth_version_with(pending, next_block, params::auth_version_at)
}

/// Testable variant of [`check_pending_retry_auth_version`] accepting a custom height-to-version
/// mapping so tests can verify stale-version retry refusal across arbitrary future boundaries.
pub fn check_pending_retry_auth_version_with(
    pending: &PendingVaultSend,
    next_block: u64,
    version_at: impl Fn(u64) -> noid_tx::OwnerAuthorizationVersion,
) -> Res<()> {
    let built_v = version_at(pending.call_height);
    let next_v = version_at(next_block);
    if next_v != built_v {
        return Err(format!(
            "pending {:?} tx {} cannot be retried across owner-authorization version change: built at call_height={} ({built_v:?}), but next block {next_block} requires {next_v:?}; wait for finality and run `mm-vault sync`",
            pending.kind, pending.txid, pending.call_height
        ));
    }
    Ok(())
}

/// Parsed and verified HTLC target extracted from an `alice.bundle.json` (ETH, SOL, or BTC).
struct VerifiedAliceBundle {
    opening: ObjectOpening,
    root: Address,
    amount_micronoid: u64,
    lock_by_height: u64,
}

fn load_and_verify_alice_bundle(
    path: &Path,
    allow_unchecked_bundle: bool,
) -> Res<VerifiedAliceBundle> {
    load_and_verify_alice_bundle_with_boundaries(
        path,
        allow_unchecked_bundle,
        params::AUTH_BOUNDARIES,
    )
}

/// Public verification hook for `mm-vault fund-htlc` Alice bundle checking against an explicit
/// owner-authorization boundary list (`(I5)` creation gate).
pub fn verify_alice_bundle_for_vault_with_boundaries(
    path: &Path,
    allow_unchecked_bundle: bool,
    boundaries: &[u64],
) -> Res<()> {
    load_and_verify_alice_bundle_with_boundaries(path, allow_unchecked_bundle, boundaries)
        .map(|_| ())
}

/// Testable helper verifying an Alice HTLC bundle for `mm-vault fund-htlc` and enforcing
/// `(I5)` creation gating against `boundaries` so the vault never funds a new swap spanning
/// a scheduled owner-authorization version boundary.
fn load_and_verify_alice_bundle_with_boundaries(
    path: &Path,
    allow_unchecked_bundle: bool,
    boundaries: &[u64],
) -> Res<VerifiedAliceBundle> {
    let raw = read_regular_file_bounded(path, MAX_BUNDLE_FILE_BYTES)?;
    let text = std::str::from_utf8(&raw)
        .map_err(|e| format!("{}: bundle is not valid UTF-8: {e}", path.display()))?;
    // Strictly reject duplicate JSON keys across all bundle formats (H3).
    let val = parse_strict_json(text).map_err(|e| format!("{}: {e}", path.display()))?;
    let obj = val
        .as_object()
        .ok_or_else(|| format!("{}: bundle must be a JSON object", path.display()))?;

    let (opening, declared_root, amount_micronoid, lock_by_height) = if obj.contains_key("params") {
        let (public, _status) = open_bundle(text, allow_unchecked_bundle)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        public
            .check()
            .map_err(|e| format!("{}: invalid ETH alice bundle: {e}", path.display()))?;
        public
            .params
            .profile
            .gates()
            .check_i5_create_with_boundaries(
                public.params.h_create,
                public.params.deadline_height,
                boundaries,
            )
            .map_err(|e| format!("{}: ETH alice bundle refused by (I5) gate: {e}", path.display()))?;
        let opening = public
            .opening()
            .map_err(|e| format!("{}: invalid ETH opening: {e}", path.display()))?;
        (
            opening,
            public.contract_root,
            public.params.amount_micronoid,
            public.params.lock_by_height,
        )
    } else if obj.contains_key("contract_opening_hex") {
        let (public, _status) = open_btc_bundle(text, allow_unchecked_bundle)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        public
            .validate()
            .map_err(|e| format!("{}: invalid BTC alice bundle: {e}", path.display()))?;
        public
            .profile
            .gates()
            .check_i5_create_with_boundaries(public.h_create, public.deadline_height, boundaries)
            .map_err(|e| format!("{}: BTC alice bundle refused by (I5) gate: {e}", path.display()))?;
        let opening = public
            .opening()
            .map_err(|e| format!("{}: invalid BTC opening: {e}", path.display()))?;
        (
            opening,
            public.contract_root,
            public.amount_micronoid,
            public.lock_by_height,
        )
    } else if obj.contains_key("opening_hex") && obj.get("sol").and_then(Value::as_object).is_some()
    {
        // Solana SolSwapPublic nests `program_id` inside `"sol": { ... }` (H3).
        let public: SolSwapPublic = serde_json::from_str(text)
            .map_err(|e| format!("{}: invalid SOL alice bundle JSON: {e}", path.display()))?;
        public
            .verify_terms()
            .map_err(|e| format!("{}: invalid SOL alice bundle: {e}", path.display()))?;
        public
            .sol
            .profile
            .gates()
            .check_i5_create_with_boundaries(public.h_create, public.deadline_height, boundaries)
            .map_err(|e| format!("{}: SOL alice bundle refused by (I5) gate: {e}", path.display()))?;
        let opening = public
            .opening()
            .map_err(|e| format!("{}: invalid SOL opening: {e}", path.display()))?;
        (
            opening,
            public.contract_root,
            public.amount_micronoid,
            public.lock_by_height,
        )
    } else {
        return Err(format!(
            "{}: unrecognized alice bundle format (expected ETH SwapPublic, SOL SolSwapPublic, or BTC BtcSwapPublic)",
            path.display()
        ));
    };

    htlc_harness::check_opening(&opening)
        .map_err(|e| format!("{}: HTLC opening failed tool guard: {e}", path.display()))?;
    if detect_contract_version(&opening).is_none() {
        return Err(format!(
            "{}: bundle opening is neither HashTimeLock (v1) nor HashTimeLockV2 (v2)",
            path.display()
        ));
    }
    let root = opening.root();
    if root.to_bech32() != declared_root {
        return Err(format!(
            "{}: bundle contract_root ({declared_root}) does not match opening root ({})",
            path.display(),
            root.to_bech32()
        ));
    }

    Ok(VerifiedAliceBundle {
        opening,
        root,
        amount_micronoid,
        lock_by_height,
    })
}

fn vault_fund_record_path(vault_path: &Path) -> PathBuf {
    let mut s = vault_path.as_os_str().to_os_string();
    s.push(".vault-fund.json");
    PathBuf::from(s)
}

fn try_archive_vault_fund_record(vault_path: &Path, vault_digest: &[u8; 32]) -> Res<bool> {
    let rpath = vault_fund_record_path(vault_path);
    match SendRecord::load(&rpath, vault_digest) {
        Ok(Some(rec)) => {
            archive_record(&rpath, &rec.txid)
                .map_err(|e| format!("archive vault funding record: {e}"))?;
            Ok(true)
        }
        Ok(None) => Ok(false),
        Err(e) => Err(format!("read vault funding record for archive: {e}")),
    }
}

// ---------------------------------------------------------------- pure lifecycle operations

/// Compile and atomically create a new `mm-vault.json` state file (`0600`, no overwrite).
pub fn create_vault(req: &CreateVaultRequest) -> Res<CreateVaultReport> {
    let mut warnings = Vec::new();
    if !req.allow_low_occupancy_fee && req.max_fee_micronoid < SAFE_OCCUPANCY_MAX_FEE_MICRONOID {
        return Err(format!(
            "max_fee_micronoid {} is below 8x state-occupancy safe floor {SAFE_OCCUPANCY_MAX_FEE_MICRONOID} μNOID; pass --allow-low-occupancy-fee only for regtest/tests",
            req.max_fee_micronoid
        ));
    }
    if req.allow_low_occupancy_fee && req.max_fee_micronoid < SAFE_OCCUPANCY_MAX_FEE_MICRONOID {
        warnings.push(format!(
            "max_fee_micronoid {} is below 8x state-occupancy safe floor {SAFE_OCCUPANCY_MAX_FEE_MICRONOID} μNOID (--allow-low-occupancy-fee override active)",
            req.max_fee_micronoid
        ));
    }

    let expected_claim_fee = req
        .expected_claim_fee_micronoid
        .unwrap_or(req.max_fee_micronoid);

    let cfg = MmVaultConfig {
        spending_key_hex: req.spending_key.clone(),
        recovery_key_hex: req.recovery_key.clone(),
        payout_recipient_hex: req.payout_recipient.clone(),
        start_height: req.start_height,
        period_blocks: req.period_blocks,
        budget_micronoid: req.budget_micronoid,
        max_payout_micronoid: req.max_payout_micronoid,
        max_fee_micronoid: req.max_fee_micronoid,
        min_retained_micronoid: req.min_retained_micronoid,
        recover_at: req.recover_at,
        expected_claim_fee_micronoid: expected_claim_fee,
    };

    let mm_params = cfg.validate()?;
    let compiled = build_mm_vault(&mm_params)
        .map_err(|e| format!("failed to compile mm_vault opening: {e}"))?;

    let epoch_blocks = req.recover_at.saturating_sub(req.start_height);
    if epoch_blocks > DEFAULT_MAX_EPOCH_WARN_BLOCKS {
        warnings.push(format!(
            "vault epoch length ({epoch_blocks} blocks) exceeds recommended {DEFAULT_MAX_EPOCH_WARN_BLOCKS} blocks (~7 days); consider shorter recover_at epochs to bound hot-key exposure"
        ));
    }

    let state = MmVaultState::new(req.vault_id.clone(), cfg)?;
    state.save_new(&req.out_path)?;

    Ok(CreateVaultReport {
        ok: true,
        vault_path: req.out_path.display().to_string(),
        vault_id: state.vault_id,
        root_address: state.initial_root_address,
        initial_opening_hex: state.initial_opening_hex,
        next_boundary_height: state.accounting.next_boundary_height,
        warnings,
        rpc_definition_json: compiled.rpc_definition_json(),
    })
}

/// Fund a newly created vault's `initial_root_address` from a standard Parano1d `WalletKey`
/// using `wallet/send.rs` with crash-safe pre-submit `SendRecord` persistence.
pub fn fund_vault(
    req: &FundVaultRequest,
    wallet_key: &WalletKey,
    rpc: &dyn JsonRpc,
    nodes: &[(&str, &dyn IntentSubmitter)],
    now_unix: u64,
) -> Res<FundVaultReport> {
    fund_vault_checked(
        req,
        wallet_key,
        rpc,
        None,
        &PreflightOptions::default(),
        nodes,
        now_unix,
    )
}

/// Preflight + F5 dual-node checked variant of [`fund_vault`] (C-8, M-6, H-7).
pub fn fund_vault_checked(
    req: &FundVaultRequest,
    wallet_key: &WalletKey,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    preflight_opts: &PreflightOptions,
    nodes: &[(&str, &dyn IntentSubmitter)],
    now_unix: u64,
) -> Res<FundVaultReport> {
    if req.amount_micronoid == 0 {
        return Err("funding amount_micronoid must be > 0".to_string());
    }
    if !req.dry_run && nodes.is_empty() {
        return Err("at least one submit node is required when not in --dry-run".to_string());
    }

    let lock = if !req.dry_run {
        Some(MmVaultState::acquire_lock(&req.vault_path, req.lock_timeout)?)
    } else {
        None
    };

    let state = MmVaultState::load(&req.vault_path)?;
    let mm_params = state.params.validate()?;
    if state.closed {
        return Err(format!("vault {} is already closed", state.vault_id));
    }
    if state.pending_tx.is_some() {
        return Err(format!(
            "vault {} already has an active pending_tx; refusing to fund",
            state.vault_id
        ));
    }
    if state.current_balance_micronoid > 0 || state.current_slot.is_some() {
        return Err(format!(
            "vault {} is already funded (balance={} μNOID, slot={:?}); refusing duplicate funding",
            state.vault_id, state.current_balance_micronoid, state.current_slot
        ));
    }
    if state.current_opening_hex != state.initial_opening_hex {
        return Err(format!(
            "vault {} has already advanced past its initial opening; refusing to fund obsolete initial_root_address {}",
            state.vault_id, state.initial_root_address
        ));
    }
    // Fail closed on dust/unspendable initial funding amounts (M1).
    if req.amount_micronoid <= mm_params.min_retained_micronoid {
        return Err(format!(
            "funding amount {} μNOID must be strictly greater than min_retained_micronoid {} μNOID",
            req.amount_micronoid, mm_params.min_retained_micronoid
        ));
    }
    if req.amount_micronoid <= mm_params.max_fee_micronoid {
        return Err(format!(
            "funding amount {} μNOID must be strictly greater than max_fee_micronoid {} μNOID",
            req.amount_micronoid, mm_params.max_fee_micronoid
        ));
    }

    let initial_opening = state.initial_opening()?;
    let target_root = initial_opening.root();
    let target_root_str = target_root.to_bech32();
    let initial_bytes = initial_opening
        .to_bytes()
        .map_err(|e| format!("serialize initial opening: {e}"))?;
    let vault_digest = sha256(&initial_bytes);

    let mut warnings = Vec::new();

    let rpath = vault_fund_record_path(&req.vault_path);
    let reads = NodeReads::new(rpc);
    let own = wallet_key.address();
    let tip = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
    validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;
    // C-8: Mandatory preflight (synced, !isolated_mining, !testnet, header timestamp freshness) + optional F5 dual-node check.
    let tip2 = run_preflight_and_f5(rpc, rpc2, preflight_opts, tip, "fund", &mut warnings)?;
    if tip >= mm_params.recover_at || tip2.is_some_and(|t2| t2 >= mm_params.recover_at) {
        return Err(format!(
            "vault {} has already reached recover_at {} (current tip {tip}); refusing to fund expired vault",
            state.vault_id, mm_params.recover_at
        ));
    }

    // M-6: Refuse duplicate funding if a live vault instance already exists on chain (even before local sync).
    let on_chain_initial =
        query_verified_object_instances(rpc, &state.initial_opening_hex, None)?;
    if !on_chain_initial.is_empty() {
        return Err(format!(
            "vault {} already has {} live verified instance(s) on chain at {}; run `mm-vault sync` instead of funding again",
            state.vault_id,
            on_chain_initial.len(),
            target_root_str
        ));
    }
    if let Some(second) = rpc2 {
        let on_chain_initial_2 =
            query_verified_object_instances(second, &state.initial_opening_hex, None)?;
        if !on_chain_initial_2.is_empty() {
            return Err(format!(
                "F5 second node reports vault {} already has {} live verified instance(s) on chain at {}; run `mm-vault sync` instead of funding again",
                state.vault_id,
                on_chain_initial_2.len(),
                target_root_str
            ));
        }
    }

    let view = reads
        .slots_by_owner(&own)
        .map_err(|e| format!("paranoid_getSlotsByOwner: {e}"))?;

    let existing = SendRecord::load(&rpath, &vault_digest)
        .map_err(|e| format!("load vault funding record: {e}"))?;

    if let Some(rec) = existing {
        if rec.target != target_root_str || rec.amount != req.amount_micronoid {
            return Err(format!(
                "existing vault funding record {} targets {} for {} μNOID (requested {} for {} μNOID); refusing duplicate funding",
                rpath.display(),
                rec.target,
                rec.amount,
                target_root_str,
                req.amount_micronoid
            ));
        }
        let unspent = all_unspent(&rec, &view.plain);
        match next_step(&rec, tip, unspent, None) {
            Next::Resend => {
                let inputs_total = rec
                    .inputs
                    .iter()
                    .try_fold(0u64, |acc, s| acc.checked_add(s.amount))
                    .ok_or_else(|| "recorded funding inputs overflow u64".to_string())?;
                let change_micronoid = inputs_total
                    .saturating_sub(rec.amount.saturating_add(rec.fee));
                let submit = if req.dry_run {
                    None
                } else {
                    Some(SubmitSummary::from_report(&submit_bytes(
                        &rec.txid,
                        &rec.intent_hex,
                        nodes,
                    )))
                };
                let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);
                return Ok(FundVaultReport {
                    ok,
                    dry_run: req.dry_run,
                    resent_existing: true,
                    vault_id: state.vault_id,
                    target_root: target_root_str,
                    txid: rec.txid,
                    amount_micronoid: rec.amount,
                    fee_micronoid: rec.fee,
                    change_micronoid,
                    child_height: rec.child_height,
                    record_path: rpath.display().to_string(),
                    submit,
                    warnings,
                });
            }
            Next::Wait { until_tip } => {
                return Err(format!(
                    "inputs of prior vault funding {} are spent; wait until tip {until_tip} (now {tip}) or run `mm-vault sync`",
                    rec.txid
                ));
            }
            Next::Judge => {
                // Prior funding is final on chain: inspect the vault root directly and archive the settled record (M1).
                let on_chain = query_verified_object_instances(
                    rpc,
                    &state.initial_opening_hex,
                    rec.output_slot,
                )?;
                if !req.dry_run {
                    if let Some(ref lock) = lock {
                        lock.verify_still_bound()?;
                    }
                    let archived = archive_record(&rpath, &rec.txid)
                        .map_err(|e| format!("archive settled vault funding record: {e}"))?;
                    warnings.push(format!(
                        "archived settled prior funding record {} -> {}",
                        rec.txid,
                        archived.display()
                    ));
                }
                if !on_chain.is_empty() {
                    return Err(format!(
                        "prior vault funding {} already landed on chain ({} live instance(s) at {}); run `mm-vault sync` instead of funding again",
                        rec.txid,
                        on_chain.len(),
                        target_root_str
                    ));
                }
                // Nothing landed at initial_root_address after full finality -> fall through to build fresh funding!
            }
            Next::Stop { reason } => {
                return Err(format!("vault funding stopped: {reason}"));
            }
            Next::Rebuild => {
                // Anchor expired and all recorded coins remain unspent: safe to rebuild on the exact same coins.
                let (_tip_now, child_height, anchor) = read_height_and_anchor(&reads)?;
                let mut fee_for = |i: usize, o: usize| reads.fee_for(i, o);
                let sel = shape_for_inputs(&rec.inputs, req.amount_micronoid, &mut fee_for)
                    .map_err(|e| format!("rebuild vault funding coin shape: {e}"))?;
                let slots = reads
                    .output_slots(&own, 1 + usize::from(sel.change > 0))
                    .map_err(|e| format!("output_slots: {e}"))?;
                let plan = build_send(SendInputs {
                    key: wallet_key,
                    inputs: &sel.inputs,
                    target: target_root,
                    amount: req.amount_micronoid,
                    fee: sel.fee,
                    output_slots: &slots,
                    epoch_anchor: anchor,
                    child_height,
                })
                .map_err(|e| format!("build vault funding tx: {e}"))?;
                let new_rec = SendRecord::from_send(
                    SendKind::Fund,
                    vault_digest,
                    &plan,
                    &target_root_str,
                    now_unix,
                );
                let submit = if req.dry_run {
                    None
                } else {
                    // H-7: verify lock binding before persisting `.vault-fund.json`.
                    if let Some(ref lock) = lock {
                        lock.verify_still_bound()?;
                    }
                    new_rec
                        .save(&rpath)
                        .map_err(|e| format!("persist vault funding record: {e}"))?;
                    Some(SubmitSummary::from_report(&submit_bytes(
                        &new_rec.txid,
                        &new_rec.intent_hex,
                        nodes,
                    )))
                };
                let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);
                warnings.push(format!(
                    "prior funding {} expired with inputs unspent; rebuilt using identical inputs",
                    rec.txid
                ));
                return Ok(FundVaultReport {
                    ok,
                    dry_run: req.dry_run,
                    resent_existing: false,
                    vault_id: state.vault_id,
                    target_root: target_root_str,
                    txid: new_rec.txid,
                    amount_micronoid: plan.amount,
                    fee_micronoid: plan.fee,
                    change_micronoid: plan.change,
                    child_height: plan.child_height,
                    record_path: rpath.display().to_string(),
                    submit,
                    warnings,
                });
            }
        }
    }

    let (_tip_now, child_height, anchor) = read_height_and_anchor(&reads)?;
    let mut fee_for = |i: usize, o: usize| reads.fee_for(i, o);
    let sel = select_for_payment(&view.plain, req.amount_micronoid, &mut fee_for)
        .map_err(|e| format!("coin selection failed: {e}"))?;
    let slots = reads
        .output_slots(&own, 1 + usize::from(sel.change > 0))
        .map_err(|e| format!("output_slots: {e}"))?;
    let plan = build_send(SendInputs {
        key: wallet_key,
        inputs: &sel.inputs,
        target: target_root,
        amount: req.amount_micronoid,
        fee: sel.fee,
        output_slots: &slots,
        epoch_anchor: anchor,
        child_height,
    })
    .map_err(|e| format!("build vault funding tx: {e}"))?;

    let rec = SendRecord::from_send(
        SendKind::Fund,
        vault_digest,
        &plan,
        &target_root_str,
        now_unix,
    );
    let submit = if req.dry_run {
        None
    } else {
        // H-7: verify lock binding BEFORE crash-safe persistence of `.vault-fund.json`.
        if let Some(ref lock) = lock {
            lock.verify_still_bound()?;
        }
        rec.save(&rpath)
            .map_err(|e| format!("persist vault funding record: {e}"))?;
        Some(SubmitSummary::from_report(&submit_bytes(
            &rec.txid,
            &rec.intent_hex,
            nodes,
        )))
    };
    let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);

    Ok(FundVaultReport {
        ok,
        dry_run: req.dry_run,
        resent_existing: false,
        vault_id: state.vault_id,
        target_root: target_root_str,
        txid: rec.txid,
        amount_micronoid: plan.amount,
        fee_micronoid: plan.fee,
        change_micronoid: plan.change,
        child_height: plan.child_height,
        record_path: rpath.display().to_string(),
        submit,
        warnings,
    })
}

/// Clear all observation fields on a pending vault transaction after a reorg/unconfirmation.
/// N-5: `paranoid_blockCount` is read first and `paranoid_getTx` later; a block that lands in between makes a perfectly
/// honest inclusion height exceed the stale `tip`. When it does, re-read the tip (monotonic, never lowered) instead of
/// calling the node's answer inconsistent. A tip that is still below the inclusion height after the re-read stays an error.
fn refresh_tip_for_inclusion(
    reads: &NodeReads<'_>,
    tip: &mut u64,
    incl_height: u64,
    last_noid_tip: u64,
    warnings: &mut Vec<String>,
) -> Res<()> {
    if incl_height <= *tip {
        return Ok(());
    }
    let fresh = reads
        .tip()
        .map_err(|e| format!("paranoid_blockCount (re-read after inclusion height {incl_height} exceeded tip {}): {e}", *tip))?;
    validate_rpc_tip(fresh, (*tip).max(last_noid_tip), warnings)?;
    if fresh > *tip {
        warnings.push(format!(
            "a new block arrived between paranoid_blockCount ({}) and paranoid_getTx (inclusion height {incl_height}); re-read tip = {fresh}",
            *tip
        ));
        *tip = fresh;
    }
    Ok(())
}

fn clear_pending_observation(pending: &mut PendingVaultSend) {
    pending.observed_confirmed_tip = None;
    pending.observed_successor_creation_id = None;
    pending.observed_inclusion_height = None;
    pending.observed_block_hash = None;
}

/// Synchronize a vault shard against live Parano1d chain state (`paranoid_blockCount`,
/// `paranoid_getTx`, `paranoid_getBlockHash`, `paranoid_getObjectInstances`,
/// `paranoid_getObjectStatus`), enforcing 18-block canonical finality (`NOID_FINALITY_DEPTH`)
/// before advancing `current_opening_hex`, recording `history`, marking a recovery `closed`, or
/// clearing an expired `pending_tx` (C-7, C-8, H-1, H-7).
pub fn sync_vault(
    vault_path: &Path,
    rpc: &dyn JsonRpc,
    write: bool,
    lock_timeout: Duration,
) -> Res<VaultStatusReport> {
    sync_vault_checked(
        vault_path,
        rpc,
        None,
        &PreflightOptions::default(),
        write,
        lock_timeout,
    )
}

/// Preflight + F5 dual-node checked variant of [`sync_vault`] (C-7, C-8, H-1, H-7).
pub fn sync_vault_checked(
    vault_path: &Path,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    preflight_opts: &PreflightOptions,
    write: bool,
    lock_timeout: Duration,
) -> Res<VaultStatusReport> {
    let lock = if write {
        Some(MmVaultState::acquire_lock(vault_path, lock_timeout)?)
    } else {
        None
    };
    // A damaged successor log (torn last line, garbage line) is the recovery record of every vault transaction: a mutating sync, which runs
    // at every maker restart, stops here instead of carrying on with a log nobody can trust (fail closed; the operator error says what to do).
    if write {
        verify_successor_log_intact(vault_path)?;
    }

    let mut state = MmVaultState::load(vault_path)?;
    let mm_params = state.params.validate()?;
    let reads = NodeReads::new(rpc);
    let mut warnings = Vec::new();
    let mut tip = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
    validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;

    // C-8: Mandatory preflight (synced, !isolated_mining, !testnet, tip header freshness) + optional F5 dual-node check.
    let tip2 = run_preflight_and_f5(rpc, rpc2, preflight_opts, tip, "sync", &mut warnings)?;

    let mut reconciled_action: Option<String> = None;
    let mut confirmed_txid: Option<String> = None;
    let mut confirmed_payout_recipient: Option<String> = None;
    let mut confirmed_payout_micronoid: Option<u64> = None;
    let mut cleared_pending_txid: Option<String> = None;
    let mut cleared_pending_kind: Option<String> = None;
    let pending_before = state.pending_tx.clone();

    if let Some(mut pending) = state.pending_tx.clone() {
        // H-1: Check original UTXO directly by `pending.input_slot` first (1 RPC, dust-flood safe).
        let original_unspent = match (pending.input_slot, pending.input_creation_id) {
            (Some(slot), Some(cid)) => {
                let slot_inst =
                    verify_single_object_slot(rpc, &state.current_opening_hex, slot)?;
                let unspent1 = slot_inst.as_ref().is_some_and(|i| {
                    i.slot_index == slot
                        && i.creation_id == cid
                        && pending
                            .input_amount_micronoid
                            .is_none_or(|amt| i.amount_micronoid == amt)
                });
                if let Some(second) = rpc2 {
                    cross_check_object_slot_f5(
                        second,
                        &state.current_opening_hex,
                        slot,
                        slot_inst.as_ref(),
                        "pending input UTXO",
                    )?;
                }
                unspent1
            }
            _ => {
                let tracked = state.current_slot.and_then(|s| u32::try_from(s).ok());
                let cur =
                    query_verified_object_instances(rpc, &state.current_opening_hex, tracked)?;
                !cur.is_empty()
            }
        };
        let final_after_expiry = pending.effective_final_after_tip(&state);

        match pending.kind {
            VaultTxKind::FundHtlc => {
                let succ_hex = pending
                    .expected_successor_opening_hex
                    .clone()
                    .ok_or_else(|| {
                        "pending fund_htlc missing expected_successor_opening_hex".to_string()
                    })?;
                let succ_root = pending
                    .expected_successor_root
                    .clone()
                    .ok_or_else(|| "pending fund_htlc missing expected_successor_root".to_string())?;
                let succ_hex = succ_hex.as_str();
                let succ_root = succ_root.as_str();

                let expected_succ_balance = pending
                    .input_amount_micronoid
                    .or(Some(state.current_balance_micronoid))
                    .and_then(|bal| {
                        pending
                            .payout_micronoid
                            .checked_add(pending.fee_micronoid)
                            .and_then(|debit| bal.checked_sub(debit))
                    });

                // H-1 + C1: Exact direct slot lookup when `expected_successor_slot` is Some (immune to dust floods, no arbitrary-slot fallback).
                let matched_succ = match pending.expected_successor_slot {
                    Some(exp_slot) => {
                        let direct = verify_single_object_slot(rpc, succ_hex, exp_slot)?;
                        direct.filter(|i| {
                            i.slot_index == exp_slot
                                && expected_succ_balance.is_none_or(|b| i.amount_micronoid == b)
                        })
                    }
                    None => {
                        let succ_instances =
                            query_verified_object_instances(rpc, succ_hex, None)?;
                        let matching: Vec<NoidInstance> = succ_instances
                            .iter()
                            .filter(|i| {
                                expected_succ_balance.is_none_or(|b| i.amount_micronoid == b)
                            })
                            .cloned()
                            .collect();
                        if matching.len() == 1 {
                            Some(matching[0].clone())
                        } else {
                            None
                        }
                    }
                };

                if !original_unspent {
                    if let Some(succ_inst) = matched_succ {
                        if let Some(second) = rpc2 {
                            cross_check_object_slot_f5(
                                second,
                                succ_hex,
                                succ_inst.slot_index,
                                Some(&succ_inst),
                                "fund_htlc successor",
                            )?;
                        }
                        // C-7: Require canonical `paranoid_getTx(pending.txid)` + `paranoid_getBlockHash(inclusion_height) == block_hash`.
                        let canon_tx =
                            query_canonical_tx_inclusion(rpc, &pending.txid, "primary")?;
                        if let Some((incl_height, block_hash)) = canon_tx {
                            // N-5: a block may have arrived between `paranoid_blockCount` and `paranoid_getTx`.
                            refresh_tip_for_inclusion(
                                &reads,
                                &mut tip,
                                incl_height,
                                state.accounting.last_noid_tip,
                                &mut warnings,
                            )?;
                            if tip < pending.call_height
                                || incl_height > tip
                                || incl_height < pending.anchor_height.saturating_add(1)
                            {
                                return Err(format!(
                                    "node reported inconsistent inclusion for pending fund_htlc {} (tip={tip}, inclusion_height={incl_height}, call_height={}, anchor_height={})",
                                    pending.txid, pending.call_height, pending.anchor_height
                                ));
                            }
                            let mut second_tx_confirmed = true;
                            if let Some(second) = rpc2 {
                                match query_canonical_tx_inclusion(
                                    second,
                                    &pending.txid,
                                    "F5 secondary",
                                )? {
                                    None => {
                                        second_tx_confirmed = false;
                                        warnings.push(format!(
                                            "F5 second node has not yet canonically confirmed pending fund_htlc {}; holding before finality",
                                            pending.txid
                                        ));
                                    }
                                    Some((h2, bh2)) => {
                                        if h2 != incl_height || bh2 != block_hash {
                                            return Err(format!(
                                                "F5 dual-node inclusion mismatch for pending fund_htlc {}: primary=({incl_height}, {block_hash}) != secondary=({h2}, {bh2})",
                                                pending.txid
                                            ));
                                        }
                                    }
                                }
                            }

                            let cid_str = succ_inst.creation_id.to_string();
                            let reorg_changed = pending
                                .observed_inclusion_height
                                .is_some_and(|prev_h| prev_h != incl_height)
                                || pending
                                    .observed_block_hash
                                    .as_deref()
                                    .is_some_and(|prev_bh| prev_bh != block_hash)
                                || pending
                                    .observed_successor_creation_id
                                    .as_deref()
                                    .is_some_and(|prev_cid| prev_cid != cid_str);

                            let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
                            let depth_met =
                                eff_tip >= incl_height.saturating_add(params::NOID_FINALITY_DEPTH);

                            if reorg_changed {
                                // C-7: Block hash, inclusion height, or creation_id changed (including empty-block fork with identical creation_id!) -> reset finality baseline!
                                pending.observed_confirmed_tip = Some(tip);
                                pending.observed_inclusion_height = Some(incl_height);
                                pending.observed_block_hash = Some(block_hash);
                                pending.observed_successor_creation_id = Some(cid_str);
                                state.pending_tx = Some(pending);
                                reconciled_action =
                                    Some("reorg_observed_fund_htlc_reset_finality".to_string());
                                warnings.push(format!(
                                    "reorg detected before 18-block finality for fund_htlc: inclusion height/block hash or creation_id changed (now height {incl_height}); reset finality baseline"
                                ));
                            } else if second_tx_confirmed && depth_met {
                                // (a) getTx matched txid, (b) getBlockHash matched canonical block_hash,
                                // (c) tip >= inclusion_height + 18 on both nodes, (d) live successor matches -> finalize!
                                let succ_opening = decode_mm_vault_opening(
                                    "expected_successor_opening_hex",
                                    succ_hex,
                                )?;
                                let [rem_budget, next_boundary] = state_counters(&succ_opening);
                                let spent_in_period = mm_params
                                    .budget_micronoid
                                    .checked_sub(rem_budget)
                                    .ok_or_else(|| {
                                        "successor remaining_budget exceeds budget".to_string()
                                    })?;

                                state.push_history_transition(VaultTransitionRecord {
                                    txid: pending.txid.clone(),
                                    kind: VaultTxKind::FundHtlc,
                                    call_height: pending.call_height,
                                    payout_recipient: pending.payout_recipient.clone(),
                                    payout_micronoid: pending.payout_micronoid,
                                    fee_micronoid: pending.fee_micronoid,
                                    successor_root: Some(succ_root.to_string()),
                                    successor_opening_hex: Some(succ_hex.to_string()),
                                })?;
                                state.current_opening_hex = succ_hex.to_string();
                                state.current_root_address = succ_root.to_string();
                                state.current_slot = Some(u64::from(succ_inst.slot_index));
                                state.current_creation_id = Some(succ_inst.creation_id);
                                state.current_balance_micronoid = succ_inst.amount_micronoid;
                                state.accounting.next_boundary_height = next_boundary;
                                state.accounting.spent_in_period_micronoid = spent_in_period;
                                state.accounting.vault_balance_micronoid =
                                    succ_inst.amount_micronoid;
                                confirmed_txid = Some(pending.txid.clone());
                                confirmed_payout_recipient = Some(pending.payout_recipient.clone());
                                confirmed_payout_micronoid = Some(pending.payout_micronoid);
                                state.pending_tx = None;
                                state.last_cleared_pending_txid = None;
                                state.last_cleared_pending_kind = None;
                                reconciled_action = Some("confirmed_fund_htlc".to_string());
                            } else {
                                let first_sighting = pending.observed_inclusion_height.is_none();
                                if pending.observed_confirmed_tip.is_none() {
                                    pending.observed_confirmed_tip = Some(tip);
                                }
                                pending.observed_inclusion_height = Some(incl_height);
                                pending.observed_block_hash = Some(block_hash);
                                pending.observed_successor_creation_id = Some(cid_str);
                                state.pending_tx = Some(pending);
                                reconciled_action = Some(if first_sighting {
                                    "observed_fund_htlc_awaiting_finality".to_string()
                                } else {
                                    "awaiting_fund_htlc_finality".to_string()
                                });
                            }
                        } else {
                            if pending.observed_confirmed_tip.is_some()
                                || pending.observed_inclusion_height.is_some()
                            {
                                clear_pending_observation(&mut pending);
                                warnings.push(
                                    "reorg detected before 18-block finality: pending fund_htlc tx is no longer canonically confirmed (getTx/getBlockHash mismatch); reset finality baseline".to_string(),
                                );
                            }
                            state.pending_tx = Some(pending.clone());
                            reconciled_action =
                                Some("pending_input_spent_awaiting_tx_confirmation".to_string());
                            warnings.push(format!(
                                "successor for pending fund_htlc {} is visible, but paranoid_getTx/paranoid_getBlockHash does not confirm canonical inclusion; holding pending_tx",
                                pending.txid
                            ));
                        }
                    } else {
                        if pending.observed_confirmed_tip.is_some()
                            || pending.observed_inclusion_height.is_some()
                        {
                            clear_pending_observation(&mut pending);
                            warnings.push(
                                "reorg detected before 18-block finality: successor vanished while original UTXO is absent; cleared finality observation".to_string(),
                            );
                        }
                        state.pending_tx = Some(pending.clone());
                        reconciled_action =
                            Some("pending_input_spent_awaiting_successor".to_string());
                        warnings.push(format!(
                            "original vault UTXO for pending tx {} is no longer live at {}, but expected successor {} (slot {:?}) is not visible; holding pending_tx until finality (tip >= {})",
                            pending.txid,
                            state.current_root_address,
                            succ_root,
                            pending.expected_successor_slot,
                            final_after_expiry
                        ));
                    }
                } else {
                    // Original UTXO is still unspent on chain.
                    if pending.observed_confirmed_tip.is_some()
                        || pending.observed_inclusion_height.is_some()
                    {
                        clear_pending_observation(&mut pending);
                        warnings.push(
                            "reorg detected before 18-block finality: original vault UTXO reappeared; reset observed_confirmed_tip and retained pending_tx".to_string(),
                        );
                    }
                    let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
                    if eff_tip >= final_after_expiry {
                        cleared_pending_txid = Some(pending.txid.clone());
                        cleared_pending_kind = Some("fund_htlc".to_string());
                        state.last_cleared_pending_txid = Some(pending.txid.clone());
                        state.last_cleared_pending_kind = Some("fund_htlc".to_string());
                        state.pending_tx = None;
                        reconciled_action = Some("cleared_expired_pending_tx".to_string());
                        warnings.push(format!(
                            "pending fund_htlc {} expired and reached finality (effective tip {eff_tip} >= {final_after_expiry}) with original UTXO still unspent; cleared stale pending_tx",
                            pending.txid
                        ));
                    } else {
                        state.pending_tx = Some(pending);
                        reconciled_action = Some("pending_in_flight".to_string());
                    }
                }
            }
            VaultTxKind::Recover => {
                // H-1 + C-7: Judge Recover completion by `!original_unspent` + canonical `paranoid_getTx` +
                // `paranoid_getBlockHash` + 18-conf finality, NEVER requiring `current_instances.is_empty()`
                // so a 1-UTXO dust attack at `current_root_address` can NEVER deadlock recovery!
                if !original_unspent {
                    let canon_tx = query_canonical_tx_inclusion(rpc, &pending.txid, "primary")?;
                    if let Some((incl_height, block_hash)) = canon_tx {
                        // N-5: a block may have arrived between `paranoid_blockCount` and `paranoid_getTx`.
                        refresh_tip_for_inclusion(
                            &reads,
                            &mut tip,
                            incl_height,
                            state.accounting.last_noid_tip,
                            &mut warnings,
                        )?;
                        if tip < pending.call_height
                            || incl_height > tip
                            || incl_height < pending.anchor_height.saturating_add(1)
                        {
                            return Err(format!(
                                "node reported inconsistent inclusion for pending recover {} (tip={tip}, inclusion_height={incl_height}, call_height={}, anchor_height={})",
                                pending.txid, pending.call_height, pending.anchor_height
                            ));
                        }
                        let mut second_tx_confirmed = true;
                        if let Some(second) = rpc2 {
                            match query_canonical_tx_inclusion(
                                second,
                                &pending.txid,
                                "F5 secondary",
                            )? {
                                None => {
                                    second_tx_confirmed = false;
                                    warnings.push(format!(
                                        "F5 second node has not yet canonically confirmed pending recover {}; holding before finality",
                                        pending.txid
                                    ));
                                }
                                Some((h2, bh2)) => {
                                    if h2 != incl_height || bh2 != block_hash {
                                        return Err(format!(
                                            "F5 dual-node inclusion mismatch for pending recover {}: primary=({incl_height}, {block_hash}) != secondary=({h2}, {bh2})",
                                            pending.txid
                                        ));
                                    }
                                }
                            }
                        }

                        let reorg_changed = pending
                            .observed_inclusion_height
                            .is_some_and(|prev_h| prev_h != incl_height)
                            || pending
                                .observed_block_hash
                                .as_deref()
                                .is_some_and(|prev_bh| prev_bh != block_hash);
                        let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
                        let depth_met =
                            eff_tip >= incl_height.saturating_add(params::NOID_FINALITY_DEPTH);

                        if reorg_changed {
                            // C-7: Empty-block fork or reorg re-included recover at a new height/block -> reset finality!
                            pending.observed_confirmed_tip = Some(tip);
                            pending.observed_inclusion_height = Some(incl_height);
                            pending.observed_block_hash = Some(block_hash);
                            state.pending_tx = Some(pending);
                            reconciled_action =
                                Some("reorg_observed_recover_reset_finality".to_string());
                            warnings.push(format!(
                                "reorg detected before 18-block finality for recover: inclusion height/block hash changed (now height {incl_height}); reset finality baseline"
                            ));
                        } else if second_tx_confirmed && depth_met {
                            state.push_history_transition(VaultTransitionRecord {
                                txid: pending.txid.clone(),
                                kind: VaultTxKind::Recover,
                                call_height: pending.call_height,
                                payout_recipient: pending.payout_recipient.clone(),
                                payout_micronoid: pending.payout_micronoid,
                                fee_micronoid: pending.fee_micronoid,
                                successor_root: None,
                                successor_opening_hex: None,
                            })?;
                            state.pending_tx = None;
                            state.last_cleared_pending_txid = None;
                            state.last_cleared_pending_kind = None;

                            // H-1: Inspect any remaining UTXOs at `current_root_address` without deadlocking on dust or pagination truncation.
                            let remaining_res = query_verified_object_instances(
                                rpc,
                                &state.current_opening_hex,
                                None,
                            );
                            match remaining_res {
                                Ok(remaining) => {
                                    let spendable: Vec<&NoidInstance> = remaining
                                        .iter()
                                        .filter(|i| i.amount_micronoid > MIN_CLOSE_FEE)
                                        .collect();
                                    let dust: Vec<&NoidInstance> = remaining
                                        .iter()
                                        .filter(|i| i.amount_micronoid <= MIN_CLOSE_FEE)
                                        .collect();
                                    if !dust.is_empty() {
                                        let dust_total: u64 = dust
                                            .iter()
                                            .fold(0u64, |acc, d| acc.saturating_add(d.amount_micronoid));
                                        warnings.push(format!(
                                            "{} unspendable dust UTXO(s) (total {dust_total} μNOID, each <= MIN_CLOSE_FEE {MIN_CLOSE_FEE}) remain at {}",
                                            dust.len(),
                                            state.current_root_address
                                        ));
                                    }
                                    if let Some(next_spendable) = spendable
                                        .into_iter()
                                        .max_by_key(|i| (i.amount_micronoid, std::cmp::Reverse(i.slot_index)))
                                    {
                                        state.current_slot = Some(u64::from(next_spendable.slot_index));
                                        state.current_creation_id = Some(next_spendable.creation_id);
                                        state.current_balance_micronoid = next_spendable.amount_micronoid;
                                        state.accounting.vault_balance_micronoid = next_spendable.amount_micronoid;
                                        state.closed = false;
                                        reconciled_action =
                                            Some("confirmed_recover_remaining_spendable".to_string());
                                        warnings.push(format!(
                                            "recovery finalized, but another spendable UTXO ({} μNOID at slot {}) remains at {}; vault kept open for follow-up `mm-vault recover`",
                                            next_spendable.amount_micronoid,
                                            next_spendable.slot_index,
                                            state.current_root_address
                                        ));
                                    } else {
                                        state.current_slot = None;
                                        state.current_creation_id = None;
                                        state.current_balance_micronoid = 0;
                                        state.accounting.vault_balance_micronoid = 0;
                                        state.closed = true;
                                        reconciled_action = Some("confirmed_recover".to_string());
                                    }
                                }
                                Err(scan_err) => {
                                    // Dust-flood pagination truncation MUST NOT prevent finalized recovery from closing!
                                    state.current_slot = None;
                                    state.current_creation_id = None;
                                    state.current_balance_micronoid = 0;
                                    state.accounting.vault_balance_micronoid = 0;
                                    state.closed = true;
                                    reconciled_action = Some("confirmed_recover".to_string());
                                    warnings.push(format!(
                                        "recovery finalized and vault closed, though post-recovery scan of {} encountered dust/pagination limit ({scan_err})",
                                        state.current_root_address
                                    ));
                                }
                            }
                        } else {
                            let first_sighting = pending.observed_inclusion_height.is_none();
                            if pending.observed_confirmed_tip.is_none() {
                                pending.observed_confirmed_tip = Some(tip);
                            }
                            pending.observed_inclusion_height = Some(incl_height);
                            pending.observed_block_hash = Some(block_hash);
                            state.pending_tx = Some(pending);
                            reconciled_action = Some(if first_sighting {
                                "observed_recover_awaiting_finality".to_string()
                            } else {
                                "awaiting_recover_finality".to_string()
                            });
                        }
                    } else {
                        if pending.observed_confirmed_tip.is_some()
                            || pending.observed_inclusion_height.is_some()
                        {
                            clear_pending_observation(&mut pending);
                            warnings.push(
                                "reorg detected before 18-block finality: pending recover tx is no longer canonically confirmed (getTx/getBlockHash mismatch); reset finality baseline".to_string(),
                            );
                        }
                        state.pending_tx = Some(pending.clone());
                        reconciled_action =
                            Some("pending_input_spent_awaiting_tx_confirmation".to_string());
                        warnings.push(format!(
                            "original vault UTXO for pending recover {} is spent, but paranoid_getTx/paranoid_getBlockHash does not confirm canonical inclusion; holding pending_tx",
                            pending.txid
                        ));
                    }
                } else {
                    if pending.observed_confirmed_tip.is_some()
                        || pending.observed_inclusion_height.is_some()
                    {
                        clear_pending_observation(&mut pending);
                        warnings.push(
                            "reorg detected before 18-block finality: vault UTXO reappeared during recovery; reset observed_confirmed_tip".to_string(),
                        );
                    }
                    let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
                    if eff_tip >= final_after_expiry {
                        cleared_pending_txid = Some(pending.txid.clone());
                        cleared_pending_kind = Some("recover".to_string());
                        state.last_cleared_pending_txid = Some(pending.txid.clone());
                        state.last_cleared_pending_kind = Some("recover".to_string());
                        state.pending_tx = None;
                        reconciled_action = Some("cleared_expired_pending_tx".to_string());
                        warnings.push(format!(
                            "pending recover {} expired and reached finality (effective tip {eff_tip} >= {final_after_expiry}) with original UTXO still unspent; cleared stale pending_tx",
                            pending.txid
                        ));
                    } else {
                        state.pending_tx = Some(pending);
                        reconciled_action = Some("pending_in_flight".to_string());
                    }
                }
            }
        }
    } else if !state.closed {
        let has_recover_in_history = state
            .history
            .iter()
            .any(|r| r.kind == VaultTxKind::Recover);
        // H-1: If `state.current_slot` is None (first sync before balance is observed), seed `tracked_slot`
        // from `.vault-fund.json`'s `output_slot` so a dust flood on `initial_root_address` cannot brick first sync!
        let mut tracked_current_slot = state.current_slot.and_then(|s| u32::try_from(s).ok());
        if tracked_current_slot.is_none() && state.current_opening_hex == state.initial_opening_hex
        {
            if let Ok(init_bytes) = state.initial_opening().and_then(|o| {
                o.to_bytes()
                    .map_err(|e| format!("serialize initial opening: {e}"))
            }) {
                let vault_digest = sha256(&init_bytes);
                if let Ok(Some(rec)) =
                    SendRecord::load(&vault_fund_record_path(vault_path), &vault_digest)
                {
                    tracked_current_slot = rec.output_slot;
                }
            }
        }

        let current_instances =
            query_verified_object_instances(rpc, &state.current_opening_hex, tracked_current_slot)?;

        if let Some(inst) = select_vault_instance(&state, &current_instances, &mut warnings) {
            if let Some(second) = rpc2 {
                cross_check_object_slot_f5(
                    second,
                    &state.current_opening_hex,
                    inst.slot_index,
                    Some(&inst),
                    "current vault UTXO",
                )?;
            }
            if has_recover_in_history && inst.amount_micronoid <= MIN_CLOSE_FEE {
                if let (Some(second), Some(prev_slot)) = (
                    rpc2,
                    state.current_slot.and_then(|s| u32::try_from(s).ok()),
                ) {
                    if prev_slot != inst.slot_index {
                        cross_check_object_slot_f5(
                            second,
                            &state.current_opening_hex,
                            prev_slot,
                            None,
                            "missing vault UTXO",
                        )?;
                    }
                }
                warnings.push(format!(
                    "post-recovery vault root {} has only unspendable dust remaining ({} μNOID <= MIN_CLOSE_FEE {MIN_CLOSE_FEE}); closing vault",
                    state.current_root_address, inst.amount_micronoid
                ));
                state.current_slot = None;
                state.current_creation_id = None;
                state.current_balance_micronoid = 0;
                state.accounting.vault_balance_micronoid = 0;
                state.closed = true;
                reconciled_action = Some("closed_post_recover_dust_only".to_string());
            } else {
                let changed = state.current_slot != Some(u64::from(inst.slot_index))
                    || state.current_creation_id != Some(inst.creation_id)
                    || state.current_balance_micronoid != inst.amount_micronoid;
                state.current_slot = Some(u64::from(inst.slot_index));
                state.current_creation_id = Some(inst.creation_id);
                state.current_balance_micronoid = inst.amount_micronoid;
                state.accounting.vault_balance_micronoid = inst.amount_micronoid;
                if changed {
                    reconciled_action = Some("synced_live_balance".to_string());
                }
                // Archive any `.vault-fund.json` record once live funding is observed on chain (M1).
                if write && state.current_balance_micronoid > 0 {
                    let init_bytes = state
                        .initial_opening()?
                        .to_bytes()
                        .map_err(|e| format!("serialize initial opening: {e}"))?;
                    let vault_digest = sha256(&init_bytes);
                    let _ = try_archive_vault_fund_record(vault_path, &vault_digest)?;
                }
            }
        } else if state.current_balance_micronoid > 0 || has_recover_in_history {
            if let (Some(second), Some(slot)) = (
                rpc2,
                state.current_slot.and_then(|s| u32::try_from(s).ok()),
            ) {
                cross_check_object_slot_f5(
                    second,
                    &state.current_opening_hex,
                    slot,
                    None,
                    "missing vault UTXO",
                )?;
            }
            warnings.push(format!(
                "no live UTXO found at current vault root {} (previously observed balance {} μNOID)",
                state.current_root_address, state.current_balance_micronoid
            ));
            state.current_slot = None;
            state.current_creation_id = None;
            state.current_balance_micronoid = 0;
            state.accounting.vault_balance_micronoid = 0;
            if has_recover_in_history {
                state.closed = true;
                reconciled_action = Some("closed_post_recover_no_utxo".to_string());
            } else {
                reconciled_action = Some("balance_cleared_unspent_missing".to_string());
            }
        }
    }

    state.accounting.last_noid_tip = state.accounting.last_noid_tip.max(tip);
    // H-7: Prune retained history before persisting so unpruned legacy shards never hit the 4 MiB save cap.
    if write {
        state.prune_history_to(MAX_RETAINED_HISTORY)?;
    }
    state.validate()?;

    if let Some(ref lock) = lock {
        lock.verify_still_bound()?;
        if let Some(w) = state.save_with_warning(vault_path)? {
            warnings.push(w);
        }
        // N-1: best-effort audit lines for the two ways a funding's pending record ends (the pre-broadcast line, which is the
        // one that protects the successor opening, was already written before the send).
        if let (Some(p), Some(action)) = (pending_before.as_ref(), reconciled_action.as_deref()) {
            let event = match action {
                "confirmed_fund_htlc" => Some("confirmed"),
                "cleared_expired_pending_tx" if p.kind == VaultTxKind::FundHtlc => Some("cleared_expired"),
                _ => None,
            };
            if let (Some(event), VaultTxKind::FundHtlc) = (event, p.kind) {
                if let Err(e) = append_successor_log(vault_path, &SuccessorLogEntry::from_pending(event, &state.vault_id, p)) {
                    warnings.push(format!("could not append the {event} line to the successor log: {e}"));
                }
            }
        }
    }

    build_status_report(
        &state,
        vault_path,
        tip,
        true,
        write,
        reconciled_action,
        confirmed_txid,
        confirmed_payout_recipient,
        confirmed_payout_micronoid,
        cleared_pending_txid,
        cleared_pending_kind,
        warnings,
    )
}

/// Offline read-only status from a local `mm-vault.json` state file (no RPC calls).
pub fn offline_vault_status(vault_path: &Path) -> Res<VaultStatusReport> {
    let state = MmVaultState::load(vault_path)?;
    let tip = state.accounting.last_noid_tip;
    build_status_report(
        &state,
        vault_path,
        tip,
        false,
        false,
        None,
        None,
        None,
        None,
        None,
        None,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
fn build_status_report(
    state: &MmVaultState,
    vault_path: &Path,
    tip: u64,
    synced_live: bool,
    persisted: bool,
    reconciled_action: Option<String>,
    confirmed_txid: Option<String>,
    confirmed_payout_recipient: Option<String>,
    confirmed_payout_micronoid: Option<u64>,
    cleared_pending_txid: Option<String>,
    cleared_pending_kind: Option<String>,
    mut warnings: Vec<String>,
) -> Res<VaultStatusReport> {
    let mm_params = state.params.validate()?;
    let remaining_budget = state.remaining_budget_at(tip)?;
    let max_sell_payout = state.max_sell_payout_at(tip)?;
    let blocks_until_recover = mm_params.recover_at.saturating_sub(tip);
    let in_recovery_phase = tip >= mm_params.recover_at;

    if in_recovery_phase && !state.closed {
        warnings.push(format!(
            "vault is in cold recovery phase (tip {tip} >= recover_at {}); hot spending is disabled — run `mm-vault recover` with the cold recovery wallet",
            mm_params.recover_at
        ));
    } else if tip > 0 && tip < mm_params.start_height && !state.closed {
        warnings.push(format!(
            "vault is not yet active (tip {tip} < start_height {}); {} block(s) remaining",
            mm_params.start_height,
            mm_params.start_height - tip
        ));
    }

    if let Some(w) = state.boundary_straddle_warning(tip) {
        warnings.push(w);
    }

    let (cleared_pending_txid, cleared_pending_kind) = match (cleared_pending_txid, cleared_pending_kind) {
        (Some(txid), Some(kind)) => (Some(txid), Some(kind)),
        _ if state.pending_tx.is_none() && state.last_cleared_pending_txid.is_some() => (
            state.last_cleared_pending_txid.clone(),
            state.last_cleared_pending_kind.clone(),
        ),
        _ => (None, None),
    };

    Ok(VaultStatusReport {
        ok: true,
        synced_live,
        persisted,
        vault_id: state.vault_id.clone(),
        vault_path: vault_path.display().to_string(),
        current_root_address: state.current_root_address.clone(),
        current_slot: state.current_slot,
        current_creation_id: state.current_creation_id,
        balance_micronoid: state.current_balance_micronoid,
        remaining_budget_micronoid: remaining_budget,
        spent_in_period_micronoid: state.accounting.spent_in_period_micronoid,
        max_sell_payout_micronoid: max_sell_payout,
        next_boundary_height: state.accounting.next_boundary_height,
        tip_height: tip,
        start_height: mm_params.start_height,
        recover_at: mm_params.recover_at,
        blocks_until_recover,
        in_recovery_phase,
        closed: state.closed,
        busy_pending_tx: state.pending_tx.is_some(),
        pending_txid: state.pending_tx.as_ref().map(|p| p.txid.clone()),
        pending_kind: state.pending_tx.as_ref().map(|p| p.kind),
        pending_observed_confirmed: state
            .pending_tx
            .as_ref()
            .is_some_and(|p| p.observed_confirmed_tip.is_some()),
        pending_inclusion_height: state
            .pending_tx
            .as_ref()
            .and_then(|p| p.observed_inclusion_height),
        pending_block_hash: state
            .pending_tx
            .as_ref()
            .and_then(|p| p.observed_block_hash.clone()),
        pending_payout_recipient: state
            .pending_tx
            .as_ref()
            .map(|p| p.payout_recipient.clone()),
        pending_payout_micronoid: state.pending_tx.as_ref().map(|p| p.payout_micronoid),
        reconciled_action,
        confirmed_txid,
        confirmed_payout_recipient,
        confirmed_payout_micronoid,
        cleared_pending_txid,
        cleared_pending_kind,
        history_len: state.history.len(),
        warnings,
    })
}

/// Atomically fund an Alice HTLC contract root from an idle `mm-vault.json` shard using
/// `prove_continuing_spend`, crash-safe pre-submit `pending_tx` persistence, and exact-window
/// `--retry-pending` support.
pub fn fund_htlc_from_vault(
    req: &FundHtlcRequest,
    spending_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    nodes: &[(&str, &dyn IntentSubmitter)],
) -> Res<FundHtlcReport> {
    fund_htlc_from_vault_checked(req, spending_key, rpc, None, nodes)
}

/// Why `fund-htlc` failed, and (N-3) whether the failure happened strictly BEFORE `pending_tx` was persisted. A failure
/// with `persisted_pending == false` changed no vault state and sent nothing: the caller can treat it as a clean refusal.
#[derive(Clone, Debug)]
pub struct FundHtlcFailure {
    pub message: String,
    pub persisted_pending: bool,
}

/// The `--json-refusals` body of a `fund-htlc` that was refused before anything was persisted or sent (N-3).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FundHtlcRefusalReport {
    pub ok: bool,
    pub status: String,
    pub dry_run: bool,
    pub pending: bool,
    pub refused_reason: String,
    pub warnings: Vec<String>,
}

/// F5 dual-node checked variant of [`fund_htlc_from_vault`] (C-8, H-6, H-7, H-8, M-6, C-5).
pub fn fund_htlc_from_vault_checked(
    req: &FundHtlcRequest,
    spending_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    nodes: &[(&str, &dyn IntentSubmitter)],
) -> Res<FundHtlcReport> {
    let mut persisted = false;
    fund_htlc_core(req, spending_key, rpc, rpc2, nodes, None, &mut persisted)
}

/// Like [`fund_htlc_from_vault_checked`], but a failure says whether `pending_tx` had already been persisted (N-3).
pub fn fund_htlc_from_vault_classified(
    req: &FundHtlcRequest,
    spending_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    nodes: &[(&str, &dyn IntentSubmitter)],
) -> Result<FundHtlcReport, FundHtlcFailure> {
    fund_htlc_from_vault_classified_with_preprove(req, spending_key, rpc, rpc2, nodes, None)
}

/// Like [`fund_htlc_from_vault_classified`], with optional live-RPC period-reset pre-proving
/// (`call_height = tip + 2` + bounded wait for `tip -> tip + 1` before persisting and submitting).
pub fn fund_htlc_from_vault_classified_with_preprove(
    req: &FundHtlcRequest,
    spending_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    nodes: &[(&str, &dyn IntentSubmitter)],
    preprove: Option<PeriodResetPreproveConfig>,
) -> Result<FundHtlcReport, FundHtlcFailure> {
    let mut persisted = false;
    fund_htlc_core(req, spending_key, rpc, rpc2, nodes, preprove, &mut persisted)
        .map_err(|message| FundHtlcFailure { message, persisted_pending: persisted })
}

fn fund_htlc_core(
    req: &FundHtlcRequest,
    spending_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    nodes: &[(&str, &dyn IntentSubmitter)],
    preprove: Option<PeriodResetPreproveConfig>,
    persisted: &mut bool,
) -> Res<FundHtlcReport> {
    if !req.dry_run && nodes.is_empty() {
        return Err("at least one submit node is required when not in --dry-run".to_string());
    }
    // L3: reject conflicting flags with --retry-pending.
    if req.retry_pending
        && (req.alice_bundle_path.is_some()
            || req.to_override.is_some()
            || req.amount_override.is_some())
    {
        return Err(
            "--retry-pending cannot be combined with --alice-bundle, --to, or --amount-micronoid"
                .to_string(),
        );
    }

    let lock = if !req.dry_run {
        Some(MmVaultState::acquire_lock(&req.vault_path, req.lock_timeout)?)
    } else {
        None
    };

    let mut state = MmVaultState::load(&req.vault_path)?;
    let mm_params = state.params.validate()?;
    if state.closed {
        return Err(format!("vault {} is already closed", state.vault_id));
    }

    // 1. Mandatory Parano1d preflight gate including tip header timestamp freshness (C-8).
    let preflight = evaluate_preflight_with_freshness(rpc, &req.preflight_opts, true, None)
        .map_err(|e| format!("Parano1d preflight RPC failed (refusing fund-htlc): {e}"))?;
    if !preflight.ok {
        return Err(format!(
            "Parano1d preflight failed (refusing fund-htlc): {}",
            preflight.reasons.join("; ")
        ));
    }

    let reads = NodeReads::new(rpc);
    let mut warnings = preflight.warnings;

    // 2. Idempotent --retry-pending resend path (H1 + C-5: structured JSON for no_pending_tx & awaiting_finality).
    if req.retry_pending {
        let Some(pending) = state.pending_tx.as_ref() else {
            return Ok(FundHtlcReport {
                ok: true,
                dry_run: req.dry_run,
                retried_pending: false,
                pending: Some(false),
                status: Some("no_pending_tx".to_string()),
                vault_id: state.vault_id,
                txid: String::new(),
                call_height: 0,
                anchor_height: 0,
                payout_recipient: String::new(),
                payout_micronoid: 0,
                fee_micronoid: 0,
                expected_successor_root: String::new(),
                expected_successor_slot: None,
                submit: None,
                warnings,
            });
        };
        if pending.kind != VaultTxKind::FundHtlc {
            return Err(format!(
                "vault {} pending_tx {} has kind {:?}, not fund_htlc",
                state.vault_id, pending.txid, pending.kind
            ));
        }
        if let Some(obs_tip) = pending.observed_confirmed_tip {
            // H1 + C-5: NEVER rebroadcast once observed on chain; return structured status so callers
            // do not treat awaiting-finality as a fatal settlement error.
            warnings.push(format!(
                "pending fund_htlc {} was already observed on chain at tip {obs_tip} and is awaiting 18-block finality; run `mm-vault sync` instead of rebroadcasting",
                pending.txid
            ));
            return Ok(FundHtlcReport {
                ok: true,
                dry_run: req.dry_run,
                retried_pending: false,
                pending: Some(true),
                status: Some("awaiting_finality".to_string()),
                vault_id: state.vault_id,
                txid: pending.txid.clone(),
                call_height: pending.call_height,
                anchor_height: pending.anchor_height,
                payout_recipient: pending.payout_recipient.clone(),
                payout_micronoid: pending.payout_micronoid,
                fee_micronoid: pending.fee_micronoid,
                expected_successor_root: pending
                    .expected_successor_root
                    .clone()
                    .unwrap_or_default(),
                expected_successor_slot: pending.expected_successor_slot,
                submit: None,
                warnings,
            });
        }
        if let Some(key) = spending_key {
            if key.address() != mm_params.spending_key {
                return Err(
                    "spending wallet address does not match vault params.spending_key".to_string(),
                );
            }
        }
        let tip = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
        validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;
        if let Some(second) = rpc2 {
            check_second_node_f5(rpc, second, &req.preflight_opts, tip)?;
        }
        let next_block = tip.saturating_add(1);
        check_pending_retry_auth_version(pending, next_block)?;
        let eff_last = pending.effective_last_valid_height(&state);
        if next_block >= mm_params.recover_at {
            return Err(format!(
                "pending fund_htlc {} cannot be retried: next block {next_block} >= recover_at {}",
                pending.txid, mm_params.recover_at
            ));
        }
        if next_block > eff_last {
            return Err(format!(
                "pending fund_htlc {} validity window expired (next block {next_block} > effective_last_valid_height {eff_last}); wait for finality (tip >= {}) and run `mm-vault sync`",
                pending.txid,
                pending.effective_final_after_tip(&state)
            ));
        }
        let submit = if req.dry_run {
            None
        } else {
            Some(SubmitSummary::from_report(&submit_bytes(
                &pending.txid,
                &pending.intent_hex,
                nodes,
            )))
        };
        let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);
        return Ok(FundHtlcReport {
            ok,
            dry_run: req.dry_run,
            retried_pending: true,
            pending: Some(true),
            status: Some(if req.dry_run { "dry_run" } else { "submitted" }.to_string()),
            vault_id: state.vault_id,
            txid: pending.txid.clone(),
            call_height: pending.call_height,
            anchor_height: pending.anchor_height,
            payout_recipient: pending.payout_recipient.clone(),
            payout_micronoid: pending.payout_micronoid,
            fee_micronoid: pending.fee_micronoid,
            expected_successor_root: pending
                .expected_successor_root
                .clone()
                .unwrap_or_default(),
            expected_successor_slot: pending.expected_successor_slot,
            submit,
            warnings,
        });
    }

    // 3. Refuse busy shard to prevent Parano1d SlotConflict double-spend.
    if let Some(pending) = &state.pending_tx {
        return Err(format!(
            "vault shard {} is busy with pending {:?} tx {} (effective valid until height {}); run `mm-vault sync` or `--retry-pending` to avoid SlotConflict",
            state.vault_id,
            pending.kind,
            pending.txid,
            pending.effective_last_valid_height(&state)
        ));
    }

    // 4. Require spending key & verify custody match.
    let key = spending_key
        .ok_or_else(|| "spending wallet key is required to prove fund-htlc".to_string())?;
    if key.address() != mm_params.spending_key {
        return Err(format!(
            "spending wallet address {} does not match vault spending_key {}",
            key.address().to_bech32(),
            mm_params.spending_key.to_bech32()
        ));
    }

    // 5. Inspect & verify --alice-bundle (ETH/SOL/BTC 699B ObjectOpening, root match, amount match, cold refund guard).
    let bundle_path = req
        .alice_bundle_path
        .as_ref()
        .ok_or_else(|| "--alice-bundle is required for mm-vault fund-htlc".to_string())?;
    let verified_bundle = load_and_verify_alice_bundle(bundle_path, req.allow_unchecked_bundle)?;

    // H4: T9 duplicate-funding guard against local vault history AND live on-chain HTLC state (M-6).
    let target_root_str = verified_bundle.root.to_bech32();
    if state
        .history
        .iter()
        .any(|r| r.kind == VaultTxKind::FundHtlc && r.payout_recipient == target_root_str)
    {
        return Err(format!(
            "T9 duplicate-funding refusal: HTLC root {target_root_str} was already funded in vault {} history",
            state.vault_id
        ));
    }
    let htlc_opening_bytes = verified_bundle
        .opening
        .to_bytes()
        .map_err(|e| format!("serialize HTLC opening: {e}"))?;
    let htlc_opening_hex = hex::encode(&htlc_opening_bytes);
    let existing_htlc_instances = query_verified_object_instances(rpc, &htlc_opening_hex, None)?;
    if !existing_htlc_instances.is_empty() {
        return Err(format!(
            "T9 duplicate-funding refusal: HTLC root {target_root_str} already has {} live verified instance(s) on chain",
            existing_htlc_instances.len()
        ));
    }
    if let Some(second) = rpc2 {
        let existing_htlc_2 = query_verified_object_instances(second, &htlc_opening_hex, None)?;
        if !existing_htlc_2.is_empty() {
            return Err(format!(
                "T9 duplicate-funding refusal (F5 second node): HTLC root {target_root_str} already has {} live verified instance(s) on chain",
                existing_htlc_2.len()
            ));
        }
    }

    if let Some(raw_to) = &req.to_override {
        let to_addr = parse_noid_address("--to", raw_to)?;
        if to_addr != verified_bundle.root {
            return Err(format!(
                "--to ({}) does not match alice bundle HTLC opening root ({target_root_str})",
                to_addr.to_bech32()
            ));
        }
    }
    let payout_amount = match req.amount_override {
        Some(amt) => {
            if amt != verified_bundle.amount_micronoid {
                return Err(format!(
                    "--amount-micronoid ({amt}) does not match alice bundle amount ({})",
                    verified_bundle.amount_micronoid
                ));
            }
            amt
        }
        None => verified_bundle.amount_micronoid,
    };

    if verified_bundle.opening.recovery_recipient != mm_params.recovery_key {
        if !req.allow_hot_htlc_refund {
            return Err(format!(
                "HTLC recovery_recipient ({}) does not match vault cold recovery_key ({}): refunded NOID would bypass the vault budget; pass --allow-hot-htlc-refund only to explicitly override",
                verified_bundle.opening.recovery_recipient.to_bech32(),
                mm_params.recovery_key.to_bech32()
            ));
        }
        warnings.push(format!(
            "WARNING: --allow-hot-htlc-refund override active; HTLC recovery_recipient ({}) differs from vault cold recovery_key ({})",
            verified_bundle.opening.recovery_recipient.to_bech32(),
            mm_params.recovery_key.to_bech32()
        ));
    }

    if let Some(fixed_recipient) = mm_params.payout_recipient {
        if verified_bundle.root != fixed_recipient {
            return Err(format!(
                "vault restricts payouts to fixed recipient {}, refusing HTLC root {target_root_str}",
                fixed_recipient.to_bech32()
            ));
        }
    }

    // 6. Read height & epoch anchor and enforce active window [start_height, recover_at), T6 rotation guard (H-6),
    //    F5 second-node consensus (C-8), and HTLC deadline/lock_by (H4).
    let (tip, next_block, epoch_anchor) = read_height_and_anchor(&reads)?;
    validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;

    // Live-RPC period-reset pre-prove: when `tip + 1 >= next_boundary_height` (period reset commits
    // `State1_new = call_height + period_blocks`, valid ONLY at exact `call_height`), pre-prove for
    // `call_height = tip + 3`, confirm the chain is still below `call_height - 1` post-prove, and wait
    // for `tip` to tick to `tip + 2` so the tx enters the mempool at T+0.5s of block `call_height`.
    let period_reset_preprove = if !req.dry_run { preprove } else { None }
        .filter(|_| next_block >= state.accounting.next_boundary_height);
    let call_height = if period_reset_preprove.is_some() {
        let preprove_height = tip
            .checked_add(3)
            .ok_or_else(|| "pre-prove call_height overflows u64".to_string())?;
        if preprove_height >= MAX_VALID_NOID_TIP {
            return Err(format!(
                "pre-prove call_height {preprove_height} is out of range (>= {MAX_VALID_NOID_TIP}); refusing to prevent height saturation"
            ));
        }
        let anchor_h = params::epoch_anchor_height_for_child(preprove_height);
        if anchor_h > tip {
            return Err(format!(
                "period-reset pre-prove: epoch anchor for call_height={preprove_height} requires block {anchor_h} which is not mined yet (current tip={tip}); wait for epoch boundary block before proving"
            ));
        }
        let next_anchor_h = params::epoch_anchor_height_for_child(next_block);
        if anchor_h != next_anchor_h {
            return Err(format!(
                "period-reset pre-prove: epoch anchor height {anchor_h} for call_height={preprove_height} differs from current next-block anchor height {next_anchor_h} (tip={tip}); wait for epoch boundary block before proving"
            ));
        }
        if params::auth_version_at(next_block) != params::auth_version_at(preprove_height) {
            return Err(format!(
                "period-reset pre-prove: owner-authorization version changes between next block {next_block} and pre-prove call_height={preprove_height}; wait for boundary activation before proving"
            ));
        }
        preprove_height
    } else {
        next_block
    };
    let effective_submit_tip = call_height.saturating_sub(1);

    if let Some(second) = rpc2 {
        let tip2 = check_second_node_f5(rpc, second, &req.preflight_opts, tip)?;
        if period_reset_preprove.is_some() && tip2.saturating_add(1) > call_height {
            return Err(format!(
                "F5 second node next block ({}) is already past period-reset pre-prove call_height ({call_height}); retry once primary catches up",
                tip2.saturating_add(1)
            ));
        }
        if tip2 > verified_bundle.lock_by_height {
            return Err(format!(
                "F5 second node tip ({tip2}) exceeds HTLC lock_by_height ({}): refusing late HTLC funding",
                verified_bundle.lock_by_height
            ));
        }
        if tip2.saturating_add(1) >= verified_bundle.opening.deadline {
            return Err(format!(
                "F5 second node next block ({}) >= HTLC deadline ({}): refusing expired HTLC funding",
                tip2.saturating_add(1),
                verified_bundle.opening.deadline
            ));
        }
    }
    if tip < mm_params.start_height || call_height < mm_params.start_height {
        return Err(format!(
            "vault {} is not active yet (tip={tip}, call_height={call_height} < start_height={})",
            state.vault_id, mm_params.start_height
        ));
    }
    if tip >= mm_params.recover_at || call_height >= mm_params.recover_at {
        return Err(format!(
            "vault {} is in recovery phase (tip={tip}, call_height={call_height} >= recover_at={}): hot continuing spends are closed",
            state.vault_id, mm_params.recover_at
        ));
    }
    if call_height >= verified_bundle.opening.deadline {
        return Err(format!(
            "HTLC deadline {} has passed (call_height={call_height} >= deadline): refusing to fund expired HTLC",
            verified_bundle.opening.deadline
        ));
    }
    if tip > verified_bundle.lock_by_height || effective_submit_tip > verified_bundle.lock_by_height {
        return Err(format!(
            "HTLC lock_by_height {} has passed (tip={tip}, submit_tip={effective_submit_tip} > lock_by_height): refusing late HTLC funding",
            verified_bundle.lock_by_height
        ));
    }
    // H-6: T6 epoch-rotation guard & H-guard before starting a multi-second GKR proof.
    let until_rotation = params::blocks_until_rotation(call_height);
    if until_rotation <= params::ROTATION_GUARD_BLOCKS {
        return Err(format!(
            "T6 epoch rotation guard: only {until_rotation} block(s) remaining in current 144-block epoch at call_height={call_height} (requires > {}); wait for epoch rotation before proving",
            params::ROTATION_GUARD_BLOCKS
        ));
    }
    if let params::RotationGuard::WaitForBoundary { blocks } =
        params::auth_boundary_guard(call_height)
    {
        return Err(format!(
            "H-guard: owner-authorization version boundary activates in {blocks} block(s) at call_height={call_height} (requires > {}); wait for boundary activation before proving",
            params::ROTATION_GUARD_BLOCKS
        ));
    }

    // 7. Query verified live vault UTXO at current_opening_hex (and cross-check on F5 second node).
    let tracked_slot = state.current_slot.and_then(|s| u32::try_from(s).ok());
    let live_instances =
        query_verified_object_instances(rpc, &state.current_opening_hex, tracked_slot)?;
    let live = select_vault_instance(&state, &live_instances, &mut warnings).ok_or_else(|| {
        format!(
            "vault {} has no live verified UTXO at current root {}",
            state.vault_id, state.current_root_address
        )
    })?;
    if let Some(second) = rpc2 {
        cross_check_object_slot_f5(
            second,
            &state.current_opening_hex,
            live.slot_index,
            Some(&live),
            "live vault UTXO",
        )?;
    }

    // 8. Dynamic fee estimate via paranoid_estimateFeeDetailed [1, 2], strictly bounded by [MIN_BASE, max_fee].
    let estimated_fee = reads
        .fee_for(1, 2)
        .map_err(|e| format!("paranoid_estimateFeeDetailed [1, 2] failed: {e}"))?;
    let fee = estimated_fee.max(MIN_CONTINUING_PAYMENT_FEE_BASE);
    if fee > mm_params.max_fee_micronoid {
        return Err(format!(
            "required continuing-spend fee {fee} μNOID exceeds vault max_fee_micronoid {} μNOID (failing closed)",
            mm_params.max_fee_micronoid
        ));
    }

    // 9. Pre-check payout, fee-inclusive period budget, and reserve floor before proving.
    if payout_amount == 0 {
        return Err("payout_amount must be > 0".to_string());
    }
    if payout_amount > mm_params.max_payout_micronoid {
        return Err(format!(
            "payout {payout_amount} μNOID exceeds vault max_payout_micronoid {} μNOID",
            mm_params.max_payout_micronoid
        ));
    }
    let remaining_budget = state.remaining_budget_at(call_height)?;
    let total_debit = payout_amount
        .checked_add(fee)
        .ok_or_else(|| "payout + fee overflow".to_string())?;
    if total_debit > remaining_budget {
        return Err(format!(
            "payout {payout_amount} + fee {fee} = {total_debit} μNOID exceeds remaining period budget {remaining_budget} μNOID at height {call_height}"
        ));
    }
    let retained = live.amount_micronoid.checked_sub(total_debit).ok_or_else(|| {
        format!(
            "insufficient live vault balance {} μNOID for payout {payout_amount} + fee {fee} ({total_debit})",
            live.amount_micronoid
        )
    })?;
    if retained < mm_params.min_retained_micronoid {
        return Err(format!(
            "continuing spend would leave {retained} μNOID < min_retained_micronoid {} μNOID",
            mm_params.min_retained_micronoid
        ));
    }

    // 10. Fetch 2 distinct empty output slots that do not collide with the live input slot.
    let raw_slots = reads
        .output_slots(&mm_params.spending_key, 3)
        .or_else(|_| reads.output_slots(&mm_params.spending_key, 2))
        .map_err(|e| format!("paranoid_getSlotHintsSalted failed: {e}"))?;
    let usable_slots: Vec<u32> = raw_slots
        .into_iter()
        .filter(|&s| s != live.slot_index)
        .take(2)
        .collect();
    if usable_slots.len() < 2 {
        return Err(
            "node did not return 2 distinct empty output slots different from input slot"
                .to_string(),
        );
    }
    let successor_slot = usable_slots[0];
    let payout_slot = usable_slots[1];

    // 11. Build, prove (`prove_continuing_spend` wiping secret in place, H-8), self-verify, encode.
    let current_opening = state.current_opening()?;
    let input = TxInput {
        slot_index: live.slot_index,
        amount: live.amount_micronoid,
        creation_id: live.creation_id,
    };
    let mut spend_secret = key.spend_secret();
    let proven = prove_continuing_spend(
        &current_opening,
        input,
        successor_slot,
        payout_slot,
        verified_bundle.root,
        payout_amount,
        fee,
        epoch_anchor,
        call_height,
        &mut *spend_secret,
        0,
    )
    .map_err(|e| format!("prove_continuing_spend failed: {e}"))?;
    drop(spend_secret);

    let checked = verify_mm_vault_call(&proven.page, &current_opening, call_height, &proven.bundle)
        .map_err(|e| format!("self-verification (verify_mm_vault_call) failed: {e}"))?;
    if checked.terminal || checked.authority != mm_params.spending_key {
        return Err(
            "self-verification mismatch: continuing spend must be non-terminal under spending_key"
                .to_string(),
        );
    }
    check_mm_vault_opening(&proven.successor)
        .map_err(|e| format!("successor opening failed guard: {e}"))?;

    let intent_bytes = encode_intent(&current_opening, &proven.page, &proven.bundle)
        .map_err(|e| format!("encode_intent failed: {e}"))?;
    let txid_bytes = noid_tx::hash_paged_spend(std::slice::from_ref(&proven.page))
        .map_err(|e| format!("hash_paged_spend failed: {e:?}"))?
        .0;

    // Re-decode the encoded ObjectIntent bytes to confirm wire integrity before saving/submitting.
    let decoded = ObjectIntent::from_bytes(&intent_bytes)
        .map_err(|e| format!("re-decode ObjectIntent failed: {e:?}"))?;
    let decoded_txid = noid_tx::hash_paged_spend(&decoded.spend.pages)
        .map_err(|e| format!("re-hash decoded intent failed: {e:?}"))?
        .0;
    if decoded_txid != txid_bytes || decoded.opening != current_opening {
        return Err("re-decoded ObjectIntent txid or opening mismatch".to_string());
    }

    let succ_bytes = proven
        .successor
        .to_bytes()
        .map_err(|e| format!("serialize successor opening: {e}"))?;
    let succ_hex = hex::encode(succ_bytes);
    let succ_root = proven.successor.root().to_bech32();
    let anchor_height = params::epoch_anchor_height_for_child(call_height);

    let pending = PendingVaultSend {
        kind: VaultTxKind::FundHtlc,
        txid: hex::encode(txid_bytes),
        intent_hex: hex::encode(&intent_bytes),
        epoch_anchor: hex::encode(epoch_anchor),
        anchor_height,
        call_height,
        payout_recipient: target_root_str,
        payout_micronoid: payout_amount,
        fee_micronoid: fee,
        expected_successor_opening_hex: Some(succ_hex),
        expected_successor_root: Some(succ_root.clone()),
        expected_successor_slot: Some(successor_slot),
        input_slot: Some(live.slot_index),
        input_creation_id: Some(live.creation_id),
        input_amount_micronoid: Some(live.amount_micronoid),
        observed_confirmed_tip: None,
        observed_successor_creation_id: None,
        observed_inclusion_height: None,
        observed_block_hash: None,
    };

    // H1 + H-6: Re-read tip AFTER proving and BEFORE persisting pending_tx so a block tick during proving
    // never persists a dead pending_tx OR funds an HTLC past `lock_by_height` / `deadline`!
    // When live period-reset pre-prove (`call_height = tip + 3`) is active, confirm we observe the
    // chain still below `call_height - 1` and wait cleanly in a bounded loop until `tip` ticks to
    // `call_height - 1` so the tx enters the mempool at the very start of `call_height`.
    let post_prove_tip = if let Some(cfg) = period_reset_preprove {
        let wait_start = std::time::Instant::now();
        let poll = if cfg.poll_interval.is_zero() {
            Duration::from_millis(1)
        } else {
            cfg.poll_interval
        };
        let mut highest_seen_tip = tip.max(state.accounting.last_noid_tip);
        let mut observed_pre_boundary = false;
        loop {
            let candidate_tip = reads
                .tip()
                .map_err(|e| format!("post-prove paranoid_blockCount: {e}"))?;
            validate_rpc_tip(candidate_tip, highest_seen_tip, &mut warnings)?;
            highest_seen_tip = highest_seen_tip.max(candidate_tip);

            let candidate_next = candidate_tip.saturating_add(1);
            if candidate_next == call_height {
                if !observed_pre_boundary {
                    return Err(format!(
                        "chain already reached period-reset boundary during proving (post-prove tip={candidate_tip}, next block={candidate_next} == call_height={call_height}): boundary age unknown, aborted before persisting pending_tx"
                    ));
                }
                let post_anchor = reads
                    .epoch_anchor()
                    .map_err(|e| format!("post-prove paranoid_getEpochAnchor: {e}"))?;
                if post_anchor != epoch_anchor {
                    return Err(format!(
                        "epoch anchor changed during period-reset pre-prove wait (post-prove tip={candidate_tip}, call_height={call_height}): aborted before persisting dead pending_tx"
                    ));
                }
                if let Some(second) = rpc2 {
                    let tip2 = check_second_node_f5(rpc, second, &req.preflight_opts, candidate_tip)
                        .map_err(|e| format!("post-wait {e}: aborted before persisting pending_tx"))?;
                    if tip2.saturating_add(1) > call_height {
                        return Err(format!(
                            "post-wait F5 second node next block ({}) is already past period-reset pre-prove call_height ({call_height}): aborted before persisting pending_tx",
                            tip2.saturating_add(1)
                        ));
                    }
                    if tip2 > verified_bundle.lock_by_height {
                        return Err(format!(
                            "post-wait F5 second node tip ({tip2}) exceeds HTLC lock_by_height ({}): aborted before persisting pending_tx",
                            verified_bundle.lock_by_height
                        ));
                    }
                    if tip2.saturating_add(1) >= verified_bundle.opening.deadline {
                        return Err(format!(
                            "post-wait F5 second node next block ({}) >= HTLC deadline ({}): aborted before persisting pending_tx",
                            tip2.saturating_add(1),
                            verified_bundle.opening.deadline
                        ));
                    }
                }
                warnings.push(format!(
                    "period-reset pre-prove: proved for call_height={call_height} (from tip {tip}) and synced fresh boundary at tip {candidate_tip} before submit"
                ));
                break candidate_tip;
            }
            if candidate_next > call_height {
                return Err(format!(
                    "chain advanced past period-reset pre-prove target during proving (post-prove tip={candidate_tip}, next block={candidate_next} > call_height={call_height}): aborted before persisting dead pending_tx"
                ));
            }
            observed_pre_boundary = true;
            let elapsed = wait_start.elapsed();
            if elapsed >= cfg.max_wait {
                return Err(format!(
                    "period-reset pre-prove timed out after {}s waiting for tip {tip} to advance to {} (call_height={call_height}): aborted before persisting pending_tx",
                    elapsed.as_secs(),
                    call_height.saturating_sub(1),
                ));
            }
            let remaining = cfg.max_wait.saturating_sub(elapsed);
            std::thread::sleep(poll.min(remaining));
        }
    } else {
        let post_tip = reads
            .tip()
            .map_err(|e| format!("post-prove paranoid_blockCount: {e}"))?;
        validate_rpc_tip(post_tip, tip.max(state.accounting.last_noid_tip), &mut warnings)?;
        if let Some(second) = rpc2 {
            let tip2 = check_second_node_f5(rpc, second, &req.preflight_opts, post_tip)
                .map_err(|e| format!("post-prove {e}: aborted before persisting pending_tx"))?;
            let eff_last = pending.effective_last_valid_height(&state);
            if tip2.saturating_add(1) > eff_last || tip2.saturating_add(1) >= mm_params.recover_at {
                return Err(format!(
                    "post-prove F5 second node advanced during proving (tip2={tip2}, next block={} > effective_last_valid_height={eff_last} or >= recover_at={}): aborted before persisting dead pending_tx",
                    tip2.saturating_add(1),
                    mm_params.recover_at
                ));
            }
            if tip2 > verified_bundle.lock_by_height {
                return Err(format!(
                    "post-prove F5 second node tip ({tip2}) exceeds HTLC lock_by_height ({}): aborted before persisting pending_tx",
                    verified_bundle.lock_by_height
                ));
            }
            if tip2.saturating_add(1) >= verified_bundle.opening.deadline {
                return Err(format!(
                    "post-prove F5 second node next block ({}) >= HTLC deadline ({}): aborted before persisting pending_tx",
                    tip2.saturating_add(1),
                    verified_bundle.opening.deadline
                ));
            }
        }
        post_tip
    };
    let eff_last = pending.effective_last_valid_height(&state);
    if post_prove_tip.saturating_add(1) > eff_last
        || post_prove_tip.saturating_add(1) >= mm_params.recover_at
    {
        return Err(format!(
            "chain advanced during proving (post-prove tip={post_prove_tip}, next block={} > effective_last_valid_height={eff_last} or >= recover_at={}): aborted before persisting dead pending_tx",
            post_prove_tip.saturating_add(1),
            mm_params.recover_at
        ));
    }
    if post_prove_tip > verified_bundle.lock_by_height {
        return Err(format!(
            "HTLC lock_by_height {} passed during proving (post-prove tip={post_prove_tip} > lock_by_height): aborted before persisting pending_tx",
            verified_bundle.lock_by_height
        ));
    }
    if post_prove_tip.saturating_add(1) >= verified_bundle.opening.deadline {
        return Err(format!(
            "HTLC deadline {} passed during proving (post-prove next block={} >= deadline): aborted before persisting pending_tx",
            verified_bundle.opening.deadline,
            post_prove_tip.saturating_add(1)
        ));
    }

    let latest_tip = tip.max(post_prove_tip);
    if let Some(w) = state.boundary_straddle_warning(latest_tip) {
        warnings.push(w);
    }

    // 12. Persist pending_tx atomically BEFORE submitting to any node (pruning history first, H-7).
    //     If EVERY submit endpoint fails exclusively with provably pre-transmission local transport
    //     errors (H-6), roll back `pending_tx = None` so a restarting local daemon never locks the shard.
    let mut rolled_back_local = false;
    let submit = if req.dry_run {
        None
    } else {
        if let Some(ref lock) = lock {
            lock.verify_still_bound()?;
        }
        // N-1: the successor opening goes to the durable, append-only recovery log BEFORE the pending record is persisted and
        // BEFORE any byte is sent. If this cannot be written, nothing is persisted and nothing is sent.
        if let Some(w) = append_successor_log(
            &req.vault_path,
            &SuccessorLogEntry::from_pending("pre_broadcast", &state.vault_id, &pending),
        )? {
            warnings.push(w);
        }
        state.prune_history_to(MAX_RETAINED_HISTORY)?;
        state.current_slot = Some(u64::from(live.slot_index));
        state.current_creation_id = Some(live.creation_id);
        state.current_balance_micronoid = live.amount_micronoid;
        state.accounting.vault_balance_micronoid = live.amount_micronoid;
        state.accounting.last_noid_tip = state.accounting.last_noid_tip.max(latest_tip);
        state.pending_tx = Some(pending.clone());
        state.last_cleared_pending_txid = None;
        state.last_cleared_pending_kind = None;
        if let Some(w) = state.save_with_warning(&req.vault_path)? {
            warnings.push(w);
        }
        // From here `pending_tx` is on disk: any later failure is NOT a clean pre-persist refusal (N-3).
        *persisted = true;

        let raw_report = submit_bytes(&pending.txid, &pending.intent_hex, nodes);
        if raw_report.all_local_pre_transmission_errors() {
            // H-6 / N-1: EVERY endpoint failed with the typed `RpcError::NotSent` (strictly before the first request byte was
            // handed to the OS) -> nothing left this machine -> roll `pending_tx` back. Any other failure shape (timeout,
            // "connection closed before any reply", a curl exit after the body was handed over) never reaches this branch.
            state.pending_tx = None;
            if let Some(ref lock) = lock {
                lock.verify_still_bound()?;
            }
            if let Some(w) = state.save_with_warning(&req.vault_path)? {
                warnings.push(w);
            }
            rolled_back_local = true;
            warnings.push(
                "all submit endpoints failed with provably local pre-transmission transport errors (nothing sent); rolled back pending_tx"
                    .to_string(),
            );
            if let Err(e) = append_successor_log(
                &req.vault_path,
                &SuccessorLogEntry::from_pending("rolled_back_not_sent", &state.vault_id, &pending),
            ) {
                warnings.push(format!("could not log the pending_tx rollback: {e}"));
            }
        }
        Some(SubmitSummary::from_report(&raw_report))
    };
    let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);
    let status = if req.dry_run {
        "dry_run"
    } else if rolled_back_local {
        "rolled_back_not_sent"
    } else {
        "submitted"
    };

    Ok(FundHtlcReport {
        ok,
        dry_run: req.dry_run,
        retried_pending: false,
        pending: Some(!req.dry_run && !rolled_back_local),
        status: Some(status.to_string()),
        vault_id: state.vault_id,
        txid: pending.txid,
        call_height,
        anchor_height,
        payout_recipient: pending.payout_recipient,
        payout_micronoid: payout_amount,
        fee_micronoid: fee,
        expected_successor_root: succ_root,
        expected_successor_slot: Some(successor_slot),
        submit,
        warnings,
    })
}

/// Load a Parano1d native 48-byte `wallet.key` (`noid_plain_key_1` + 32-byte master secret)
/// enforcing `0600` ownership/symlink checks and refusing public test vectors or all-zero secrets.
pub fn load_noid_key_file(path: &Path) -> Res<WalletKey> {
    let raw = read_secret_file_0600(path, NOID_PLAIN_KEY_LEN)?;
    if raw.len() != NOID_PLAIN_KEY_LEN || &raw[..16] != NOID_PLAIN_KEY_MAGIC {
        return Err(format!(
            "{}: invalid Parano1d wallet.key format (expected 48-byte noid_plain_key_1)",
            path.display()
        ));
    }
    let mut master = zeroize::Zeroizing::new([0u8; 32]);
    master.copy_from_slice(&raw[16..NOID_PLAIN_KEY_LEN]);
    let secret = Secret::from_bytes(*master);
    if secret.is_public_test_vector() {
        return Err("refusing public test vector or all-zero master secret".to_string());
    }
    Ok(WalletKey::from_secret(secret))
}

#[derive(Deserialize)]
struct NoidWalletMeta {
    #[serde(default)]
    active_index: Option<u32>,
    #[serde(default)]
    next_index: Option<u32>,
}

fn describe_skipped_candidate(filename: &str, err: &str) -> String {
    if err.contains("symlink") || err.contains("non-regular") {
        format!("skipped {filename}: symlink or non-regular file")
    } else if err.contains("permissions") || err.contains("owner uid") || err.contains("hardlinked") {
        format!("skipped {filename}: unsafe file permissions or ownership")
    } else if err.contains("exceeds limit") || err.contains("file size") {
        format!("skipped {filename}: file size exceeds limit")
    } else if err.contains("test vector") {
        format!("skipped {filename}: public test vector refused")
    } else {
        format!("skipped {filename}: unreadable or invalid wallet file")
    }
}

/// Inspect `req.dir` (refusing symlinks/non-directories, capped at 128 entries) for a Parano1d
/// `wallet.key` or standalone encrypted `WalletFile` (`*.wallet` / `*.json`) matching the vault's
/// `params.recovery_key`. Never exposes directory paths or secret bytes in output/warnings.
pub fn match_vault_wallets(req: &MatchWalletRequest) -> Res<MatchWalletReport> {
    if req.max_index > MAX_MATCH_MAX_INDEX {
        return Err(format!(
            "--max-index {} out of range 0..={MAX_MATCH_MAX_INDEX}",
            req.max_index
        ));
    }

    let state = MmVaultState::load(&req.vault_path)?;
    let mm_params = state.params.validate()?;
    let target = mm_params.recovery_key;

    let dir_meta = std::fs::symlink_metadata(&req.dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "wallet directory does not exist".to_string()
        } else {
            "wallet directory could not be accessed".to_string()
        }
    })?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Err(
            "wallet directory must be a regular directory (symlinks are refused)".to_string(),
        );
    }

    let mut matches: Vec<WalletMatchEntry> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    // Optional wallet.meta (`{ active_index, next_index }`) to prioritize `active_index`.
    let meta_path = req.dir.join("wallet.meta");
    let mut preferred_index: Option<u32> = None;
    match std::fs::symlink_metadata(&meta_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                warnings.push("ignored wallet.meta: symlink or non-regular file".to_string());
            } else {
                match read_regular_file_bounded(&meta_path, MAX_WALLET_FILE_BYTES) {
                    Ok(bytes) => match std::str::from_utf8(&bytes)
                        .map_err(|_| "wallet.meta is not valid UTF-8".to_string())
                        .and_then(parse_strict_json)
                        .and_then(|val| {
                            serde_json::from_value::<NoidWalletMeta>(val)
                                .map_err(|e| format!("wallet.meta parse error: {e}"))
                        }) {
                        Ok(wmeta) => {
                            preferred_index = wmeta.active_index;
                            if let Some(active) = wmeta.active_index {
                                if active > WalletKey::MAX_PREFERRED_INDEX {
                                    warnings.push(format!(
                                        "wallet.meta active_index={active} exceeds maximum direct check bound {}",
                                        WalletKey::MAX_PREFERRED_INDEX
                                    ));
                                }
                            }
                            if let Some(next_idx) = wmeta.next_index {
                                if next_idx > req.max_index.saturating_add(1) {
                                    warnings.push(format!(
                                        "wallet.meta next_index={next_idx} exceeds --max-index {} scan bound",
                                        req.max_index
                                    ));
                                }
                            }
                        }
                        Err(_) => {
                            warnings.push("ignored wallet.meta: invalid metadata JSON".to_string());
                        }
                    },
                    Err(err) => {
                        warnings.push(describe_skipped_candidate("wallet.meta", &err));
                    }
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            warnings.push("ignored wallet.meta: could not inspect metadata".to_string());
        }
    }

    // Optional Parano1d native 48-byte `wallet.key`.
    let key_path = req.dir.join("wallet.key");
    match std::fs::symlink_metadata(&key_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                warnings.push("skipped wallet.key: symlink or non-regular file".to_string());
            } else {
                match load_noid_key_file(&key_path) {
                    Ok(key) => {
                        if let Some((idx, _spend_secret)) =
                            key.find_index_for_address(&target, preferred_index, req.max_index)
                        {
                            matches.push(WalletMatchEntry {
                                kind: "noid-key".to_string(),
                                filename: "wallet.key".to_string(),
                                index: Some(idx),
                            });
                        }
                    }
                    Err(err) => {
                        warnings.push(describe_skipped_candidate("wallet.key", &err));
                    }
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            warnings.push("skipped wallet.key: could not inspect file".to_string());
        }
    }

    // Scan `*.wallet` / `*.json` entries in `req.dir`, strictly capped at 128 directory entries.
    let rd = std::fs::read_dir(&req.dir)
        .map_err(|_| "failed to read wallet directory".to_string())?;
    let mut candidates: Vec<String> = Vec::new();
    let mut seen_entries: usize = 0;
    for entry_res in rd {
        if seen_entries >= MAX_MATCH_DIR_ENTRIES {
            warnings.push(format!(
                "directory scan capped at {MAX_MATCH_DIR_ENTRIES} entries; remaining entries were skipped"
            ));
            break;
        }
        seen_entries += 1;
        let Ok(entry) = entry_res else {
            warnings.push("skipped unreadable directory entry".to_string());
            continue;
        };
        let raw_name = entry.file_name();
        let Some(name) = raw_name.to_str() else {
            warnings.push("skipped non-utf8 directory entry".to_string());
            continue;
        };
        if name.contains('/') || name.contains('\\') {
            continue;
        }
        let is_candidate = Path::new(name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("wallet") || ext.eq_ignore_ascii_case("json")
            });
        if is_candidate {
            candidates.push(name.to_string());
        }
    }
    candidates.sort();

    for name in candidates {
        let entry_path = req.dir.join(&name);
        let meta = match std::fs::symlink_metadata(&entry_path) {
            Ok(m) => m,
            Err(_) => {
                warnings.push(format!("skipped {name}: could not inspect file"));
                continue;
            }
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            warnings.push(format!("skipped {name}: symlink or non-regular file"));
            continue;
        }
        match WalletFile::load(&entry_path) {
            Ok(wf) => {
                if wf.version != WALLET_FILE_VERSION {
                    warnings.push(format!(
                        "skipped {name}: unsupported wallet file version {}",
                        wf.version
                    ));
                    continue;
                }
                match Address::parse(&wf.address) {
                    Ok(addr) if addr == target => {
                        matches.push(WalletMatchEntry {
                            kind: "wallet-file".to_string(),
                            filename: name,
                            index: None,
                        });
                    }
                    Ok(_) => {}
                    Err(_) => {
                        warnings.push(format!("skipped {name}: invalid wallet address"));
                    }
                }
            }
            Err(err) => {
                warnings.push(describe_skipped_candidate(&name, &err.to_string()));
            }
        }
    }

    let unique = matches.len() == 1;
    Ok(MatchWalletReport {
        ok: true,
        recovery_address: target.to_bech32(),
        matches,
        unique,
        warnings,
    })
}

/// Execute terminal cold-key recovery close (`prove_recovery_close`) at/after `recover_at`,
/// sweeping `balance - fee` to `recovery_key`. Strictly fails closed if `tip < recover_at`.
pub fn recover_vault(
    req: &RecoverVaultRequest,
    recovery_key: Option<&WalletKey>,
    rpc: &dyn JsonRpc,
    nodes: &[(&str, &dyn IntentSubmitter)],
) -> Res<RecoverVaultReport> {
    let auth = recovery_key.map(RecoveryAuthority::from_wallet_key);
    recover_vault_checked(
        req,
        auth.as_ref(),
        rpc,
        None,
        &PreflightOptions::default(),
        nodes,
    )
}

/// Preflight + F5 dual-node checked variant of [`recover_vault`] (C-8, H-6, H-7, H-8).
pub fn recover_vault_checked(
    req: &RecoverVaultRequest,
    recovery_auth: Option<&RecoveryAuthority>,
    rpc: &dyn JsonRpc,
    rpc2: Option<&dyn JsonRpc>,
    preflight_opts: &PreflightOptions,
    nodes: &[(&str, &dyn IntentSubmitter)],
) -> Res<RecoverVaultReport> {
    if !req.dry_run && nodes.is_empty() {
        return Err("at least one submit node is required when not in --dry-run".to_string());
    }

    let lock = if !req.dry_run {
        Some(MmVaultState::acquire_lock(&req.vault_path, req.lock_timeout)?)
    } else {
        None
    };

    let mut state = MmVaultState::load(&req.vault_path)?;
    let mm_params = state.params.validate()?;
    if state.closed {
        return Err(format!("vault {} is already closed", state.vault_id));
    }

    let reads = NodeReads::new(rpc);
    let mut warnings = Vec::new();

    if req.retry_pending {
        let pending = state
            .pending_tx
            .as_ref()
            .ok_or_else(|| format!("vault {} has no pending_tx to retry", state.vault_id))?;
        if pending.kind != VaultTxKind::Recover {
            return Err(format!(
                "vault {} pending_tx {} has kind {:?}, not recover",
                state.vault_id, pending.txid, pending.kind
            ));
        }
        if let Some(obs_tip) = pending.observed_confirmed_tip {
            return Err(format!(
                "pending recover {} was already observed on chain at tip {obs_tip} and is awaiting 18-block finality; run `mm-vault sync` instead of --retry-pending",
                pending.txid
            ));
        }
        if let Some(auth) = recovery_auth {
            if auth.address != mm_params.recovery_key {
                return Err(
                    "recovery authority address does not match vault params.recovery_key".to_string(),
                );
            }
        }
        let tip = reads.tip().map_err(|e| format!("paranoid_blockCount: {e}"))?;
        validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;
        let tip2 = run_preflight_and_f5(rpc, rpc2, preflight_opts, tip, "recover", &mut warnings)?;
        if tip < mm_params.recover_at || tip2.is_some_and(|t2| t2 < mm_params.recover_at) {
            let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
            let remaining = mm_params.recover_at.saturating_sub(eff_tip);
            return Err(format!(
                "vault recovery is locked until height {} (current tip {eff_tip}; {remaining} block(s) remaining)",
                mm_params.recover_at
            ));
        }
        // H1: exact next-block window check (`tip + 1 > effective_last_valid_height`) + auth-version check.
        let next_block = tip.saturating_add(1);
        check_pending_retry_auth_version(pending, next_block)?;
        let eff_last = pending.effective_last_valid_height(&state);
        if next_block > eff_last {
            return Err(format!(
                "pending recover {} validity window expired (next block {next_block} > effective_last_valid_height {eff_last}); wait for finality (tip >= {}) and run `mm-vault sync`",
                pending.txid,
                pending.effective_final_after_tip(&state)
            ));
        }
        let submit = if req.dry_run {
            None
        } else {
            Some(SubmitSummary::from_report(&submit_bytes(
                &pending.txid,
                &pending.intent_hex,
                nodes,
            )))
        };
        let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);
        return Ok(RecoverVaultReport {
            ok,
            dry_run: req.dry_run,
            retried_pending: true,
            vault_id: state.vault_id,
            txid: pending.txid.clone(),
            call_height: pending.call_height,
            anchor_height: pending.anchor_height,
            recovery_recipient: pending.payout_recipient.clone(),
            swept_micronoid: pending.payout_micronoid,
            fee_micronoid: pending.fee_micronoid,
            submit,
            warnings,
        });
    }

    if let Some(pending) = &state.pending_tx {
        return Err(format!(
            "vault shard {} already has pending {:?} tx {}; run `mm-vault sync` or `--retry-pending`",
            state.vault_id, pending.kind, pending.txid
        ));
    }

    // Strict recovery height check + monotonic tip guard (L4) + preflight/F5 (C-8) + T6 guard (H-6).
    let (tip, call_height, epoch_anchor) = read_height_and_anchor(&reads)?;
    validate_rpc_tip(tip, state.accounting.last_noid_tip, &mut warnings)?;
    let tip2 = run_preflight_and_f5(rpc, rpc2, preflight_opts, tip, "recover", &mut warnings)?;
    if tip < mm_params.recover_at || tip2.is_some_and(|t2| t2 < mm_params.recover_at) {
        let eff_tip = tip2.map_or(tip, |t2| tip.min(t2));
        let remaining = mm_params.recover_at.saturating_sub(eff_tip);
        return Err(format!(
            "vault recovery is locked until height {} (current tip {eff_tip}; {remaining} block(s) remaining)",
            mm_params.recover_at
        ));
    }
    let until_rotation = params::blocks_until_rotation(call_height);
    if until_rotation <= params::ROTATION_GUARD_BLOCKS {
        return Err(format!(
            "T6 epoch rotation guard: only {until_rotation} block(s) remaining in current 144-block epoch at call_height={call_height} (requires > {}); wait for epoch rotation before proving recovery",
            params::ROTATION_GUARD_BLOCKS
        ));
    }
    if let params::RotationGuard::WaitForBoundary { blocks } =
        params::auth_boundary_guard(call_height)
    {
        return Err(format!(
            "H-guard: owner-authorization version boundary activates in {blocks} block(s) at call_height={call_height} (requires > {}); wait for boundary activation before proving recovery",
            params::ROTATION_GUARD_BLOCKS
        ));
    }

    let auth = recovery_auth
        .ok_or_else(|| "recovery authority is required to prove mm-vault recover".to_string())?;
    if auth.address != mm_params.recovery_key {
        return Err(format!(
            "recovery authority address {} does not match vault recovery_key {}",
            auth.address.to_bech32(),
            mm_params.recovery_key.to_bech32()
        ));
    }

    let tracked_slot = state.current_slot.and_then(|s| u32::try_from(s).ok());
    let live_instances =
        query_verified_object_instances(rpc, &state.current_opening_hex, tracked_slot)?;
    let live = select_vault_instance(&state, &live_instances, &mut warnings).ok_or_else(|| {
        format!(
            "vault {} has no live verified UTXO at current root {}",
            state.vault_id, state.current_root_address
        )
    })?;
    if let Some(second) = rpc2 {
        cross_check_object_slot_f5(
            second,
            &state.current_opening_hex,
            live.slot_index,
            Some(&live),
            "live vault UTXO for recovery",
        )?;
    }

    let estimated_fee = reads
        .fee_for(1, 1)
        .map_err(|e| format!("paranoid_estimateFeeDetailed [1, 1] failed: {e}"))?;
    let fee = estimated_fee.max(MIN_CLOSE_FEE);
    if fee > mm_params.max_fee_micronoid {
        return Err(format!(
            "required recovery close fee {fee} μNOID exceeds vault max_fee_micronoid {} μNOID",
            mm_params.max_fee_micronoid
        ));
    }
    if live.amount_micronoid <= fee {
        return Err(format!(
            "vault balance {} μNOID is not greater than recovery close fee {fee} μNOID",
            live.amount_micronoid
        ));
    }

    let raw_slots = reads
        .output_slots(&mm_params.recovery_key, 2)
        .or_else(|_| reads.output_slots(&mm_params.recovery_key, 1))
        .map_err(|e| format!("paranoid_getSlotHintsSalted failed: {e}"))?;
    let output_slot = raw_slots
        .into_iter()
        .find(|&s| s != live.slot_index)
        .ok_or_else(|| {
            "node did not return an empty output slot distinct from input slot".to_string()
        })?;

    let current_opening = state.current_opening()?;
    let input = TxInput {
        slot_index: live.slot_index,
        amount: live.amount_micronoid,
        creation_id: live.creation_id,
    };
    let mut rec_secret = auth.spend_secret.clone();
    let proven = prove_recovery_close(
        &current_opening,
        input,
        output_slot,
        fee,
        epoch_anchor,
        call_height,
        &mut *rec_secret,
    )
    .map_err(|e| format!("prove_recovery_close failed: {e}"))?;
    drop(rec_secret);

    let checked = verify_mm_vault_call(&proven.page, &current_opening, call_height, &proven.bundle)
        .map_err(|e| format!("self-verification (verify_mm_vault_call) failed: {e}"))?;
    if !checked.terminal || checked.authority != mm_params.recovery_key {
        return Err(
            "self-verification mismatch: recovery close must be terminal under recovery_key"
                .to_string(),
        );
    }

    let intent_bytes = encode_intent(&current_opening, &proven.page, &proven.bundle)
        .map_err(|e| format!("encode_intent failed: {e}"))?;
    let txid_bytes = noid_tx::hash_paged_spend(std::slice::from_ref(&proven.page))
        .map_err(|e| format!("hash_paged_spend failed: {e:?}"))?
        .0;

    let decoded = ObjectIntent::from_bytes(&intent_bytes)
        .map_err(|e| format!("re-decode ObjectIntent failed: {e:?}"))?;
    let decoded_txid = noid_tx::hash_paged_spend(&decoded.spend.pages)
        .map_err(|e| format!("re-hash decoded intent failed: {e:?}"))?
        .0;
    if decoded_txid != txid_bytes || decoded.opening != current_opening {
        return Err("re-decoded ObjectIntent txid or opening mismatch".to_string());
    }

    let anchor_height = params::epoch_anchor_height_for_child(call_height);
    let recovery_recipient = mm_params.recovery_key.to_bech32();
    let pending = PendingVaultSend {
        kind: VaultTxKind::Recover,
        txid: hex::encode(txid_bytes),
        intent_hex: hex::encode(&intent_bytes),
        epoch_anchor: hex::encode(epoch_anchor),
        anchor_height,
        call_height,
        payout_recipient: recovery_recipient.clone(),
        payout_micronoid: proven.swept_amount,
        fee_micronoid: fee,
        expected_successor_opening_hex: None,
        expected_successor_root: None,
        expected_successor_slot: None,
        input_slot: Some(live.slot_index),
        input_creation_id: Some(live.creation_id),
        input_amount_micronoid: Some(live.amount_micronoid),
        observed_confirmed_tip: None,
        observed_successor_creation_id: None,
        observed_inclusion_height: None,
        observed_block_hash: None,
    };

    let post_prove_tip = reads
        .tip()
        .map_err(|e| format!("post-prove paranoid_blockCount: {e}"))?;
    validate_rpc_tip(post_prove_tip, tip.max(state.accounting.last_noid_tip), &mut warnings)?;
    let eff_last = pending.effective_last_valid_height(&state);
    if post_prove_tip.saturating_add(1) > eff_last {
        return Err(format!(
            "chain advanced during recovery proving (post-prove tip={post_prove_tip}, next block={} > effective_last_valid_height={eff_last}): aborted before persisting dead pending_tx",
            post_prove_tip.saturating_add(1)
        ));
    }

    let latest_tip = tip.max(post_prove_tip);
    let submit = if req.dry_run {
        None
    } else {
        if let Some(ref lock) = lock {
            lock.verify_still_bound()?;
        }
        state.prune_history_to(MAX_RETAINED_HISTORY)?;
        state.current_slot = Some(u64::from(live.slot_index));
        state.current_creation_id = Some(live.creation_id);
        state.current_balance_micronoid = live.amount_micronoid;
        state.accounting.vault_balance_micronoid = live.amount_micronoid;
        state.accounting.last_noid_tip = state.accounting.last_noid_tip.max(latest_tip);
        state.pending_tx = Some(pending.clone());
        state.last_cleared_pending_txid = None;
        state.last_cleared_pending_kind = None;
        if let Some(w) = state.save_with_warning(&req.vault_path)? {
            warnings.push(w);
        }

        let raw_report = submit_bytes(&pending.txid, &pending.intent_hex, nodes);
        if raw_report.all_local_pre_transmission_errors() {
            state.pending_tx = None;
            if let Some(ref lock) = lock {
                lock.verify_still_bound()?;
            }
            if let Some(w) = state.save_with_warning(&req.vault_path)? {
                warnings.push(w);
            }
            warnings.push(
                "all submit endpoints failed with provably local pre-transmission transport errors (nothing sent); rolled back pending_tx"
                    .to_string(),
            );
        }
        Some(SubmitSummary::from_report(&raw_report))
    };
    let ok = submit.as_ref().is_none_or(SubmitSummary::is_ok);

    Ok(RecoverVaultReport {
        ok,
        dry_run: req.dry_run,
        retried_pending: false,
        vault_id: state.vault_id,
        txid: pending.txid,
        call_height,
        anchor_height,
        recovery_recipient,
        swept_micronoid: proven.swept_amount,
        fee_micronoid: fee,
        submit,
        warnings,
    })
}

// ---------------------------------------------------------------- CLI dispatcher

/// Entry point called by `swap-cli/src/main.rs` when the first command is `mm-vault`.
pub fn run_mm_vault_cmd(args: &[String]) -> Res<()> {
    let Some(sub) = args.first() else {
        return Err(MM_VAULT_USAGE.to_string());
    };
    if sub == "-h" || sub == "--help" {
        return Err(MM_VAULT_USAGE.to_string());
    }
    match sub.as_str() {
        "create" => cmd_create(&args[1..]),
        "fund" => cmd_fund(&args[1..]),
        "sync" => cmd_sync(&args[1..]),
        "status" => cmd_status(&args[1..]),
        "fund-htlc" => cmd_fund_htlc(&args[1..]),
        "match-wallet" => cmd_match_wallet(&args[1..]),
        "recover" => cmd_recover(&args[1..]),
        other => Err(format!(
            "unknown mm-vault subcommand {other:?}\n{MM_VAULT_USAGE}"
        )),
    }
}

fn is_forbidden_secret_flag(name: &str) -> bool {
    matches!(
        name,
        "secret"
            | "secret-hex"
            | "passphrase"
            | "passphrase-hex"
            | "password"
            | "spending-secret"
            | "recovery-secret"
            | "recovery-key-hex"
            | "master-secret"
            | "seed"
            | "seed-phrase"
            | "mnemonic"
            | "private-key"
    )
}

fn parse_flags(
    args: &[String],
    value_flags: &[&str],
    multi_flags: &[&str],
    bool_flags: &[&str],
) -> Res<HashMap<String, Vec<String>>> {
    let mut flags: HashMap<String, Vec<String>> = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-h" || arg == "--help" {
            return Err(MM_VAULT_USAGE.to_string());
        }
        let Some(raw_key) = arg.strip_prefix("--") else {
            return Err(format!(
                "unexpected positional argument {arg:?}\n{MM_VAULT_USAGE}"
            ));
        };
        let (name, has_eq) = match raw_key.split_once('=') {
            Some((k, _)) => (k, true),
            None => (raw_key, false),
        };
        if is_forbidden_secret_flag(name) {
            return Err("secrets are never accepted on the command line".to_string());
        }
        if has_eq {
            if value_flags.contains(&name)
                || multi_flags.contains(&name)
                || bool_flags.contains(&name)
            {
                return Err(format!(
                    "flag --{name}: pass value as a separate argument (never --flag=value)"
                ));
            }
            return Err(format!("unknown flag --{name}\n{MM_VAULT_USAGE}"));
        }
        if bool_flags.contains(&name) {
            if flags.contains_key(name) {
                return Err(format!("duplicate flag --{name}"));
            }
            flags.insert(name.to_string(), vec!["true".to_string()]);
            i += 1;
        } else if value_flags.contains(&name) || multi_flags.contains(&name) {
            if !multi_flags.contains(&name) && flags.contains_key(name) {
                return Err(format!("duplicate flag --{name}"));
            }
            let Some(val) = args.get(i + 1) else {
                return Err(format!("flag --{name} requires a value"));
            };
            if val.is_empty() || val.starts_with('-') {
                return Err(format!("flag --{name} requires a non-empty value"));
            }
            flags.entry(name.to_string()).or_default().push(val.clone());
            i += 2;
        } else {
            return Err(format!("unknown flag --{name}\n{MM_VAULT_USAGE}"));
        }
    }
    Ok(flags)
}

fn opt_flag<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Option<&'a str> {
    flags.get(key).and_then(|v| v.first()).map(String::as_str)
}

fn req_flag<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Res<&'a str> {
    opt_flag(flags, key).ok_or_else(|| format!("missing required flag --{key}"))
}

fn parse_u64_flag(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<Option<u64>> {
    match opt_flag(flags, key) {
        Some(raw) => raw
            .replace('_', "")
            .parse::<u64>()
            .map(Some)
            .map_err(|e| format!("--{key}: invalid u64 {raw:?}: {e}")),
        None => Ok(None),
    }
}

fn req_u64_flag(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<u64> {
    parse_u64_flag(flags, key)?.ok_or_else(|| format!("missing required flag --{key}"))
}

fn parse_u32_flag(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<Option<u32>> {
    match parse_u64_flag(flags, key)? {
        Some(v) => u32::try_from(v)
            .map(Some)
            .map_err(|_| format!("--{key} {v} out of range")),
        None => Ok(None),
    }
}

fn parse_max_index(flags: &HashMap<String, Vec<String>>) -> Res<u32> {
    match parse_u32_flag(flags, "max-index")? {
        Some(n) if n <= MAX_MATCH_MAX_INDEX => Ok(n),
        Some(n) => Err(format!(
            "--max-index {n} out of range 0..={MAX_MATCH_MAX_INDEX}"
        )),
        None => Ok(DEFAULT_MATCH_MAX_INDEX),
    }
}

fn read_recovery_secret_from_reader<R: std::io::Read>(reader: R) -> Res<WalletKey> {
    use std::io::Read as _;
    let mut buf = zeroize::Zeroizing::new(Vec::with_capacity(MAX_RECOVERY_SECRET_STDIN_BYTES + 1));
    reader
        .take(MAX_RECOVERY_SECRET_STDIN_BYTES as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("--recovery-secret-stdin: {e}"))?;
    if buf.len() > MAX_RECOVERY_SECRET_STDIN_BYTES {
        return Err(format!(
            "--recovery-secret-stdin: more than {MAX_RECOVERY_SECRET_STDIN_BYTES} bytes; refusing"
        ));
    }
    let text = zeroize::Zeroizing::new(match String::from_utf8(std::mem::take(&mut *buf)) {
        Ok(s) => s,
        Err(e) => {
            let _wiped = zeroize::Zeroizing::new(e.into_bytes());
            return Err("--recovery-secret-stdin: not valid UTF-8".to_string());
        }
    });
    let cleaned = zeroize::Zeroizing::new(
        text.chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect::<String>(),
    );
    drop(text);
    let secret = Secret::from_hex(&cleaned).map_err(|err| match err {
        SecretError::BadLength(n) => format!(
            "--recovery-secret-stdin: secret must be exactly 64 hex characters (32 bytes), got {n}"
        ),
        _ => "--recovery-secret-stdin: secret is not valid hex".to_string(),
    })?;
    if secret.is_public_test_vector() {
        return Err(
            "--recovery-secret-stdin: refusing public test vector or all-zero master secret"
                .to_string(),
        );
    }
    Ok(WalletKey::from_secret(secret))
}

fn read_recovery_secret_from_stdin() -> Res<WalletKey> {
    use std::io::IsTerminal as _;
    if std::io::stdin().is_terminal() {
        return Err("--recovery-secret-stdin reads a pipe only; stdin is a terminal".to_string());
    }
    let stdin = std::io::stdin();
    let locked = stdin.lock();
    read_recovery_secret_from_reader(locked)
}

fn parse_lock_timeout(flags: &HashMap<String, Vec<String>>) -> Res<Duration> {
    match parse_u64_flag(flags, "lock-timeout-secs")? {
        Some(s) if (1..=MAX_LOCK_TIMEOUT_SECS).contains(&s) => Ok(Duration::from_secs(s)),
        Some(s) => Err(format!(
            "--lock-timeout-secs {s} out of range 1..={MAX_LOCK_TIMEOUT_SECS}"
        )),
        None => Ok(Duration::from_secs(DEFAULT_VAULT_LOCK_TIMEOUT_SECS)),
    }
}

fn read_passphrase(flags: &HashMap<String, Vec<String>>) -> Res<Passphrase> {
    let p_env = opt_flag(flags, "passphrase-env");
    let p_file = opt_flag(flags, "passphrase-file");
    let p_stdin = flags.contains_key("passphrase-stdin");
    if [p_env.is_some(), p_file.is_some(), p_stdin].iter().filter(|b| **b).count() > 1 {
        return Err("give at most one of --passphrase-env, --passphrase-file or --passphrase-stdin".to_string());
    }
    // [v0.8.0 E7] The in-app maker pipes the vault passphrase on stdin: never argv, never the environment.
    if p_stdin {
        use std::io::{IsTerminal, Read};
        if std::io::stdin().is_terminal() {
            return Err("--passphrase-stdin reads a pipe only; stdin is a terminal".to_string());
        }
        let mut buf = zeroize::Zeroizing::new(Vec::with_capacity(128));
        std::io::stdin()
            .take(MAX_PASSPHRASE_FILE_BYTES as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("--passphrase-stdin: {e}"))?;
        if buf.len() > MAX_PASSPHRASE_FILE_BYTES {
            return Err(format!("--passphrase-stdin: more than {MAX_PASSPHRASE_FILE_BYTES} bytes; refusing"));
        }
        let text = std::str::from_utf8(&buf).map_err(|_| "--passphrase-stdin: not valid UTF-8".to_string())?;
        let first = text.split_once('\n').map_or(text, |(a, _)| a).trim_end_matches('\r');
        if first.is_empty() {
            return Err("--passphrase-stdin: empty passphrase".to_string());
        }
        return Ok(Passphrase::new(first));
    }
    if let Some(path_str) = p_file {
        let buf = read_secret_file_0600(Path::new(path_str), MAX_PASSPHRASE_FILE_BYTES)?;
        let text = std::str::from_utf8(&buf)
            .map_err(|_| format!("{path_str}: passphrase file is not valid UTF-8"))?;
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return Err(format!("{path_str}: passphrase file is empty"));
        }
        return Ok(Passphrase::new(trimmed));
    }
    let var = p_env.unwrap_or("SWAP_PASSPHRASE");
    let val = std::env::var(var)
        .map_err(|_| format!("environment variable {var} is not set (required to open wallet)"))?;
    if val.is_empty() {
        return Err(format!("environment variable {var} is empty"));
    }
    Ok(Passphrase::new(val))
}

struct NetOpts {
    use_curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
    allow_plain_http: bool,
}

fn parse_net_opts(flags: &HashMap<String, Vec<String>>) -> Res<NetOpts> {
    let use_curl = match opt_flag(flags, "transport").unwrap_or("tcp") {
        "tcp" => false,
        "curl" => true,
        other => return Err(format!("--transport: expected tcp or curl, got {other:?}")),
    };
    let timeout_secs = match parse_u64_flag(flags, "rpc-timeout")? {
        Some(s) if (1..=MAX_RPC_TIMEOUT_SECS).contains(&s) => s,
        Some(s) => {
            return Err(format!(
                "--rpc-timeout {s} out of range 1..={MAX_RPC_TIMEOUT_SECS}"
            ));
        }
        None => 30,
    };
    Ok(NetOpts {
        use_curl,
        curl_path: opt_flag(flags, "curl-path").map(str::to_string),
        timeout: Duration::from_secs(timeout_secs),
        allow_plain_http: flags.contains_key("allow-plain-http"),
    })
}

fn collect_sensitive_urls(flags: &HashMap<String, Vec<String>>) -> Vec<String> {
    let mut urls = Vec::new();
    for key in ["noid-rpc", "noid-rpc-2", "submit-rpc"] {
        if let Some(vals) = flags.get(key) {
            for u in vals {
                if !u.trim().is_empty() {
                    urls.push(u.clone());
                }
            }
        }
    }
    urls
}

fn scrub_warnings(warnings: &mut [String], urls: &[&str]) {
    for w in warnings {
        *w = scrub_sensitive_urls(w, urls);
    }
}

fn parse_preflight_opts(flags: &HashMap<String, Vec<String>>) -> PreflightOptions {
    PreflightOptions {
        allow_zero_peers: flags.contains_key("allow-zero-peers"),
        allow_testnet: flags.contains_key("allow-testnet"),
        allow_pre_v2_1: flags.contains_key("allow-pre-v2-1"),
        ..PreflightOptions::default()
    }
}

fn check_distinct_noid_rpc_urls(a: &str, b: &str) -> Res<()> {
    HttpUrl::parse_web(a.trim())
        .map_err(|_| format!("{}: invalid --noid-rpc URL", redact_url(a)))?;
    HttpUrl::parse_web(b.trim())
        .map_err(|_| format!("{}: invalid --noid-rpc-2 URL", redact_url(b)))?;
    let safe_host = |raw: &str, host: &str| -> String {
        if redact_url(raw) == "<redacted-url>" {
            "<redacted-host>".to_string()
        } else {
            host.to_string()
        }
    };
    match (normalize_endpoint(a), normalize_endpoint(b)) {
        (Some(ea), Some(eb)) if ea.origin == eb.origin => Err(format!(
            "--noid-rpc-2 must be a distinct endpoint from --noid-rpc (both are {})",
            redact_url(a)
        )),
        (Some(ea), Some(eb)) if ea.host == eb.host && ea.host != "localhost" => Err(format!(
            "--noid-rpc-2 must be on a different host from --noid-rpc (both point to {}; use two independent Parano1d nodes)",
            safe_host(a, &ea.host)
        )),
        (None, _) | (_, None) if a.trim().eq_ignore_ascii_case(b.trim()) => Err(format!(
            "--noid-rpc-2 must be a distinct endpoint from --noid-rpc (both are {})",
            redact_url(a)
        )),
        _ => Ok(()),
    }
}

fn check_distinct_fixture_paths(a: &Path, b: &Path) -> Res<()> {
    let same = a == b
        || match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(ca), Ok(cb)) => ca == cb,
            _ => false,
        };
    if same {
        return Err(format!(
            "--noid-fixture-2 must be a distinct file from --noid-fixture (both point to {})",
            a.display()
        ));
    }
    Ok(())
}

struct OpenedRpcSources {
    primary: Box<dyn JsonRpc>,
    secondary: Option<Box<dyn JsonRpc>>,
    submitters: Vec<(String, Box<dyn IntentSubmitter>)>,
    is_live_rpc: bool,
}

fn open_json_rpc(net: &NetOpts, url: &str) -> Res<Box<dyn JsonRpc>> {
    let trimmed = url.trim();
    let redacted = redact_url(trimmed);
    HttpUrl::parse_web(trimmed).map_err(|_| format!("{redacted}: invalid Parano1d RPC URL"))?;
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") && !net.allow_plain_http && !is_loopback_http(trimmed) {
        return Err(format!(
            "{redacted}: plain HTTP to a non-loopback host is refused; use https:// with --transport curl or --allow-plain-http"
        ));
    }
    if net.use_curl {
        Ok(Box::new(
            ExecJsonRpc::new(trimmed, net.curl_path.as_deref()).with_timeout(net.timeout),
        ))
    } else {
        if lower.starts_with("https://") {
            return Err(format!("{redacted}: https:// requires --transport curl"));
        }
        Ok(Box::new(
            HttpJsonRpc::new(trimmed)
                .map_err(|_| format!("{redacted}: failed to build HTTP RPC client"))?
                .with_timeout(net.timeout),
        ))
    }
}

fn open_rpc_source(
    flags: &HashMap<String, Vec<String>>,
    net: &NetOpts,
) -> Res<OpenedRpcSources> {
    let noid_rpc = opt_flag(flags, "noid-rpc");
    let noid_rpc_2 = opt_flag(flags, "noid-rpc-2");
    let noid_fixture = opt_flag(flags, "noid-fixture");
    let noid_fixture_2 = opt_flag(flags, "noid-fixture-2");
    let single_node_ok = flags.contains_key("single-node-ok");
    let require_dual_node = flags.contains_key("require-dual-node");

    if noid_rpc.is_some() == noid_fixture.is_some() {
        return Err("give exactly one of --noid-rpc URL or --noid-fixture FILE".to_string());
    }
    if noid_rpc_2.is_some() && noid_rpc.is_none() {
        return Err("--noid-rpc-2 requires --noid-rpc".to_string());
    }
    if noid_fixture_2.is_some() && noid_fixture.is_none() {
        return Err("--noid-fixture-2 requires --noid-fixture".to_string());
    }
    if require_dual_node && single_node_ok {
        return Err("--require-dual-node cannot be combined with --single-node-ok".to_string());
    }
    let has_second = noid_rpc_2.is_some() || noid_fixture_2.is_some();
    if require_dual_node && !has_second {
        return Err(
            "--require-dual-node requires a second independent Parano1d node (--noid-rpc-2 or --noid-fixture-2)"
                .to_string(),
        );
    }

    let primary: Box<dyn JsonRpc> = match (noid_rpc, noid_fixture) {
        (Some(url), None) => {
            let rpc = open_json_rpc(net, url)?;
            if noid_rpc_2.is_none() && !single_node_ok && !is_loopback_http(url.trim()) {
                return Err(format!(
                    "{}: non-loopback --noid-rpc requires a second independent Parano1d node (--noid-rpc-2) for F5 consensus cross-checking, or pass --single-node-ok explicitly",
                    redact_url(url)
                ));
            }
            rpc
        }
        (None, Some(path)) => Box::new(
            FixtureRpc::from_file(Path::new(path))
                .map_err(|e| format!("--noid-fixture: {e}"))?,
        ),
        _ => unreachable!(),
    };

    let secondary: Option<Box<dyn JsonRpc>> = match (noid_rpc, noid_rpc_2, noid_fixture, noid_fixture_2)
    {
        (Some(url1), Some(url2), None, None) => {
            check_distinct_noid_rpc_urls(url1, url2)?;
            Some(open_json_rpc(net, url2)?)
        }
        (None, None, Some(p1), Some(p2)) => {
            check_distinct_fixture_paths(Path::new(p1), Path::new(p2))?;
            Some(Box::new(
                FixtureRpc::from_file(Path::new(p2))
                    .map_err(|e| format!("--noid-fixture-2: {e}"))?,
            ))
        }
        _ => None,
    };

    let mut submitters: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    let mut seen_submit_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut push_submit_url = |url: &str| -> Res<()> {
        let rpc = open_json_rpc(net, url)?;
        let key = normalize_endpoint(url)
            .map(|e| e.origin)
            .unwrap_or_else(|| url.trim().to_ascii_lowercase());
        if seen_submit_keys.insert(key) {
            submitters.push((redact_url(url), Box::new(RpcSubmitter(rpc))));
        }
        Ok(())
    };
    if let Some(extra) = flags.get("submit-rpc") {
        for extra_url in extra {
            push_submit_url(extra_url)?;
        }
    } else if let Some(url) = noid_rpc {
        push_submit_url(url)?;
    } else if let Some(path) = noid_fixture {
        let rpc = FixtureRpc::from_file(Path::new(path))
            .map_err(|e| format!("--noid-fixture: {e}"))?;
        submitters.push((path.to_string(), Box::new(RpcSubmitter(rpc))));
    }
    Ok(OpenedRpcSources {
        primary,
        secondary,
        submitters,
        is_live_rpc: noid_rpc.is_some(),
    })
}

fn print_json<T: Serialize>(value: &T) -> Res<()> {
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("json: {e}"))?;
    println!("{text}");
    Ok(())
}

fn cmd_create(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "out",
            "vault-id",
            "spending-key",
            "spending-wallet",
            "recovery-key",
            "payout-recipient",
            "start-height",
            "period-blocks",
            "budget-micronoid",
            "max-payout-micronoid",
            "max-fee-micronoid",
            "min-retained-micronoid",
            "recover-at",
            "expected-claim-fee-micronoid",
        ],
        &[],
        &["allow-low-occupancy-fee", "json"],
    )?;

    let spending_key = match (
        opt_flag(&flags, "spending-key"),
        opt_flag(&flags, "spending-wallet"),
    ) {
        (Some(k), None) => k.to_string(),
        (None, Some(wpath)) => WalletFile::load(Path::new(wpath))
            .map_err(|e| format!("--spending-wallet: {e}"))?
            .address,
        (Some(_), Some(_)) => {
            return Err("give at most one of --spending-key or --spending-wallet".to_string());
        }
        (None, None) => {
            return Err("missing required --spending-key ADDR or --spending-wallet FILE".to_string());
        }
    };

    let req = CreateVaultRequest {
        out_path: PathBuf::from(req_flag(&flags, "out")?),
        vault_id: req_flag(&flags, "vault-id")?.to_string(),
        spending_key,
        recovery_key: req_flag(&flags, "recovery-key")?.to_string(),
        payout_recipient: opt_flag(&flags, "payout-recipient").map(str::to_string),
        start_height: req_u64_flag(&flags, "start-height")?,
        period_blocks: req_u64_flag(&flags, "period-blocks")?,
        budget_micronoid: req_u64_flag(&flags, "budget-micronoid")?,
        max_payout_micronoid: req_u64_flag(&flags, "max-payout-micronoid")?,
        max_fee_micronoid: req_u64_flag(&flags, "max-fee-micronoid")?,
        min_retained_micronoid: req_u64_flag(&flags, "min-retained-micronoid")?,
        recover_at: req_u64_flag(&flags, "recover-at")?,
        expected_claim_fee_micronoid: parse_u64_flag(&flags, "expected-claim-fee-micronoid")?,
        allow_low_occupancy_fee: flags.contains_key("allow-low-occupancy-fee"),
    };

    let report = create_vault(&req)?;
    if flags.contains_key("json") {
        print_json(&report)
    } else {
        println!("vault_id: {}", report.vault_id);
        println!("vault_path: {}", report.vault_path);
        println!("root_address: {}", report.root_address);
        println!("next_boundary_height: {}", report.next_boundary_height);
        for w in &report.warnings {
            eprintln!("warning: {w}");
        }
        println!(
            "rpc_definition_json: {}",
            serde_json::to_string_pretty(&report.rpc_definition_json)
                .map_err(|e| format!("json: {e}"))?
        );
        Ok(())
    }
}

fn cmd_fund(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "vault",
            "wallet",
            "amount-micronoid",
            "amount",
            "noid-rpc",
            "noid-rpc-2",
            "noid-fixture",
            "noid-fixture-2",
            "passphrase-env",
            "passphrase-file",
            "now",
            "lock-timeout-secs",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &["submit-rpc"],
        &[
            "passphrase-stdin",
            "single-node-ok",
            "require-dual-node",
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "dry-run",
            "allow-plain-http",
            "json",
        ],
    )?;
    let sensitive = collect_sensitive_urls(&flags);
    let url_refs: Vec<&str> = sensitive.iter().map(String::as_str).collect();

    let res = (|| -> Res<()> {
        let amount = match (
            parse_u64_flag(&flags, "amount-micronoid")?,
            parse_u64_flag(&flags, "amount")?,
        ) {
            (Some(a), None) | (None, Some(a)) => a,
            (Some(_), Some(_)) => {
                return Err("give at most one of --amount-micronoid or --amount".to_string());
            }
            (None, None) => return Err("missing required flag --amount-micronoid".to_string()),
        };

        let pass = read_passphrase(&flags)?;
        let wallet_path = PathBuf::from(req_flag(&flags, "wallet")?);
        let wallet_key = WalletFile::load(&wallet_path)
            .map_err(|e| format!("--wallet: {e}"))?
            .open(&pass)
            .map_err(|e| format!("--wallet open failed: {e}"))?;

        let net = parse_net_opts(&flags)?;
        let sources = open_rpc_source(&flags, &net)?;
        let refs: Vec<(&str, &dyn IntentSubmitter)> = sources
            .submitters
            .iter()
            .map(|(n, s)| (n.as_str(), s.as_ref()))
            .collect();
        let now_unix = parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix);
        let preflight_opts = parse_preflight_opts(&flags);

        let req = FundVaultRequest {
            vault_path: PathBuf::from(req_flag(&flags, "vault")?),
            amount_micronoid: amount,
            dry_run: flags.contains_key("dry-run"),
            lock_timeout: parse_lock_timeout(&flags)?,
        };

        let mut report = fund_vault_checked(
            &req,
            &wallet_key,
            sources.primary.as_ref(),
            sources.secondary.as_deref(),
            &preflight_opts,
            &refs,
            now_unix,
        )?;
        if let Some(sub) = report.submit.as_mut() {
            sub.scrub_urls(&url_refs);
        }
        scrub_warnings(&mut report.warnings, &url_refs);
        print_json(&report)?;
        if !report.ok {
            return Err(report
                .submit
                .as_ref()
                .map_or_else(|| "vault fund submission failed".to_string(), |s| s.summary.clone()));
        }
        Ok(())
    })();
    res.map_err(|e| scrub_sensitive_urls(&e, &url_refs))
}

fn print_status_report(report: &VaultStatusReport, as_json: bool) -> Res<()> {
    if as_json {
        return print_json(report);
    }
    println!("vault_id: {}", report.vault_id);
    println!("root_address: {}", report.current_root_address);
    println!(
        "slot: {}",
        report
            .current_slot
            .map_or_else(|| "none".to_string(), |s| s.to_string())
    );
    println!("balance_micronoid: {}", report.balance_micronoid);
    println!(
        "remaining_budget_micronoid: {}",
        report.remaining_budget_micronoid
    );
    println!(
        "max_sell_payout_micronoid: {}",
        report.max_sell_payout_micronoid
    );
    println!("next_boundary_height: {}", report.next_boundary_height);
    println!("tip_height: {}", report.tip_height);
    println!("blocks_until_recover: {}", report.blocks_until_recover);
    println!("in_recovery_phase: {}", report.in_recovery_phase);
    println!("closed: {}", report.closed);
    println!("busy_pending_tx: {}", report.busy_pending_tx);
    if let Some(txid) = &report.pending_txid {
        println!("pending_txid: {txid}");
    }
    if let Some(action) = &report.reconciled_action {
        println!("reconciled_action: {action}");
    }
    for w in &report.warnings {
        eprintln!("warning: {w}");
    }
    Ok(())
}

fn cmd_sync(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "vault",
            "noid-rpc",
            "noid-rpc-2",
            "noid-fixture",
            "noid-fixture-2",
            "lock-timeout-secs",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &[],
        &[
            "single-node-ok",
            "require-dual-node",
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "dry-run",
            "allow-plain-http",
            "json",
        ],
    )?;
    let sensitive = collect_sensitive_urls(&flags);
    let url_refs: Vec<&str> = sensitive.iter().map(String::as_str).collect();

    let res = (|| -> Res<()> {
        let vault_path = PathBuf::from(req_flag(&flags, "vault")?);
        let net = parse_net_opts(&flags)?;
        let sources = open_rpc_source(&flags, &net)?;
        let preflight_opts = parse_preflight_opts(&flags);
        let write = !flags.contains_key("dry-run");
        let mut report = sync_vault_checked(
            &vault_path,
            sources.primary.as_ref(),
            sources.secondary.as_deref(),
            &preflight_opts,
            write,
            parse_lock_timeout(&flags)?,
        )?;
        scrub_warnings(&mut report.warnings, &url_refs);
        print_status_report(&report, flags.contains_key("json"))
    })();
    res.map_err(|e| scrub_sensitive_urls(&e, &url_refs))
}

fn cmd_status(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "vault",
            "noid-rpc",
            "noid-rpc-2",
            "noid-fixture",
            "noid-fixture-2",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &[],
        &[
            "single-node-ok",
            "require-dual-node",
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "allow-plain-http",
            "json",
        ],
    )?;
    let sensitive = collect_sensitive_urls(&flags);
    let url_refs: Vec<&str> = sensitive.iter().map(String::as_str).collect();

    let res = (|| -> Res<()> {
        let vault_path = PathBuf::from(req_flag(&flags, "vault")?);
        let mut report = if opt_flag(&flags, "noid-rpc").is_some()
            || opt_flag(&flags, "noid-fixture").is_some()
            || opt_flag(&flags, "noid-rpc-2").is_some()
            || opt_flag(&flags, "noid-fixture-2").is_some()
        {
            let net = parse_net_opts(&flags)?;
            let sources = open_rpc_source(&flags, &net)?;
            let preflight_opts = parse_preflight_opts(&flags);
            sync_vault_checked(
                &vault_path,
                sources.primary.as_ref(),
                sources.secondary.as_deref(),
                &preflight_opts,
                false,
                Duration::from_secs(DEFAULT_VAULT_LOCK_TIMEOUT_SECS),
            )?
        } else {
            offline_vault_status(&vault_path)?
        };
        scrub_warnings(&mut report.warnings, &url_refs);
        print_status_report(&report, flags.contains_key("json"))
    })();
    res.map_err(|e| scrub_sensitive_urls(&e, &url_refs))
}

fn cmd_fund_htlc(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "vault",
            "alice-bundle",
            "spending-wallet",
            "to",
            "amount-micronoid",
            "amount",
            "noid-rpc",
            "noid-rpc-2",
            "noid-fixture",
            "noid-fixture-2",
            "passphrase-env",
            "passphrase-file",
            "lock-timeout-secs",
            "transport",
            "curl-path",
            "rpc-timeout",
            "reservation-ledger",
            "reservation",
        ],
        &["submit-rpc"],
        &[
            "passphrase-stdin",
            "single-node-ok",
            "require-dual-node",
            "allow-hot-htlc-refund",
            "allow-unchecked-bundle",
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "retry-pending",
            "dry-run",
            "allow-plain-http",
            "json",
            "json-refusals",
        ],
    )?;
    let sensitive = collect_sensitive_urls(&flags);
    let url_refs: Vec<&str> = sensitive.iter().map(String::as_str).collect();

    let res = (|| -> Res<()> {
        let retry_pending = flags.contains_key("retry-pending");
        let amount_override = match (
            parse_u64_flag(&flags, "amount-micronoid")?,
            parse_u64_flag(&flags, "amount")?,
        ) {
            (Some(a), None) | (None, Some(a)) => Some(a),
            (Some(_), Some(_)) => {
                return Err("give at most one of --amount-micronoid or --amount".to_string());
            }
            (None, None) => None,
        };

        // L3: reject conflicting flags immediately before reading passphrases or contacting RPC.
        if retry_pending
            && (opt_flag(&flags, "alice-bundle").is_some()
                || opt_flag(&flags, "to").is_some()
                || amount_override.is_some())
        {
            return Err(
                "--retry-pending cannot be combined with --alice-bundle, --to, or --amount-micronoid"
                    .to_string(),
            );
        }

        // [v0.8.0 E3 / I2, I3, I9] The maker reservation re-check, right before NOID leaves the vault. Remote Parano1d mode (any non-loopback
        // --noid-rpc) requires a reservation; a reservation needs the exact amount so it can be held against what was reserved.
        if !retry_pending {
            let remote = crate::maker::remote::remote_mode(&[opt_flag(&flags, "noid-rpc"), opt_flag(&flags, "noid-rpc-2")]);
            match (opt_flag(&flags, "reservation-ledger"), opt_flag(&flags, "reservation")) {
                (Some(lpath), Some(id)) => {
                    let amount = amount_override.ok_or_else(|| {
                        "--reservation needs --amount-micronoid so the amount is checked against the reservation".to_string()
                    })?;
                    let now = crate::parano1d_ext::system_now_unix();
                    crate::maker::ledger::with_locked(
                        Path::new(lpath),
                        parse_lock_timeout(&flags)?,
                        None,
                        false,
                        |l| {
                            let r = l.recheck(id, Some(amount), None, remote, now)?;
                            if r.side != crate::maker::pricing::QuoteSide::SellNoid {
                                return Err(format!("reservation {id} is not a sell-noid reservation"));
                            }
                            Ok(())
                        },
                    )
                    .map_err(|e| format!("reservation re-check refused fund-htlc: {e}"))?;
                }
                (None, None) if remote => {
                    return Err(
                        "remote Parano1d mode: fund-htlc needs --reservation-ledger FILE --reservation ID (a maker reservation) before NOID leaves the vault"
                            .to_string(),
                    );
                }
                (None, None) => {}
                _ => return Err("give --reservation-ledger and --reservation together".to_string()),
            }
        }

        let spending_key = match opt_flag(&flags, "spending-wallet") {
            Some(wpath) => {
                let pass = read_passphrase(&flags)?;
                let k = WalletFile::load(Path::new(wpath))
                    .map_err(|e| format!("--spending-wallet: {e}"))?
                    .open(&pass)
                    .map_err(|e| format!("--spending-wallet open failed: {e}"))?;
                Some(k)
            }
            None if retry_pending => None,
            None => {
                return Err(
                    "missing required flag --spending-wallet (or pass --retry-pending)".to_string(),
                );
            }
        };

        let net = parse_net_opts(&flags)?;
        let sources = open_rpc_source(&flags, &net)?;
        let refs: Vec<(&str, &dyn IntentSubmitter)> = sources
            .submitters
            .iter()
            .map(|(n, s)| (n.as_str(), s.as_ref()))
            .collect();

        let preflight_opts = parse_preflight_opts(&flags);

        let req = FundHtlcRequest {
            vault_path: PathBuf::from(req_flag(&flags, "vault")?),
            alice_bundle_path: opt_flag(&flags, "alice-bundle").map(PathBuf::from),
            to_override: opt_flag(&flags, "to").map(str::to_string),
            amount_override,
            allow_hot_htlc_refund: flags.contains_key("allow-hot-htlc-refund"),
            allow_unchecked_bundle: flags.contains_key("allow-unchecked-bundle"),
            retry_pending,
            dry_run: flags.contains_key("dry-run"),
            preflight_opts,
            lock_timeout: parse_lock_timeout(&flags)?,
        };

        let mut report = match fund_htlc_from_vault_classified_with_preprove(
            &req,
            spending_key.as_ref(),
            sources.primary.as_ref(),
            sources.secondary.as_deref(),
            &refs,
            sources.is_live_rpc.then(PeriodResetPreproveConfig::default),
        ) {
            Ok(r) => r,
            // N-3: with `--json-refusals` a failure that happened strictly BEFORE `pending_tx` was persisted (nothing changed,
            // nothing sent) is a typed, exit-0 `refused_before_persist` report, so a caller never confuses it with a failure
            // that may have left a pending transaction behind. Every other failure is still a non-zero exit.
            // Never for `--retry-pending`: a refusal there (busy shard, expired window, failed preflight) says nothing about whether a
            // pending transaction exists on disk, and `pending: false` in the refusal body would read as "the vault holds nothing".
            Err(f) if flags.contains_key("json-refusals") && !f.persisted_pending && !retry_pending => {
                let mut reason = scrub_sensitive_urls(&f.message, &url_refs);
                reason.truncate(2000);
                return print_json(&FundHtlcRefusalReport {
                    ok: false,
                    status: "refused_before_persist".to_string(),
                    dry_run: req.dry_run,
                    pending: false,
                    refused_reason: reason,
                    warnings: Vec::new(),
                });
            }
            Err(f) => return Err(f.message),
        };
        if let Some(sub) = report.submit.as_mut() {
            sub.scrub_urls(&url_refs);
        }
        scrub_warnings(&mut report.warnings, &url_refs);
        print_json(&report)?;
        if !report.ok {
            return Err(report
                .submit
                .as_ref()
                .map_or_else(|| "fund-htlc submission failed".to_string(), |s| s.summary.clone()));
        }
        Ok(())
    })();
    res.map_err(|e| scrub_sensitive_urls(&e, &url_refs))
}

fn cmd_match_wallet(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &["vault", "dir", "max-index"],
        &[],
        &["json"],
    )?;
    let req = MatchWalletRequest {
        vault_path: PathBuf::from(req_flag(&flags, "vault")?),
        dir: PathBuf::from(req_flag(&flags, "dir")?),
        max_index: parse_max_index(&flags)?,
    };
    let report = match_vault_wallets(&req)?;
    if flags.contains_key("json") {
        print_json(&report)
    } else {
        println!("ok: {}", report.ok);
        println!("recovery_address: {}", report.recovery_address);
        println!("unique: {}", report.unique);
        println!("matches_count: {}", report.matches.len());
        for m in &report.matches {
            println!(
                "match: kind={} filename={} index={}",
                m.kind,
                m.filename,
                m.index.map_or_else(|| "null".to_string(), |i| i.to_string())
            );
        }
        for w in &report.warnings {
            eprintln!("warning: {w}");
        }
        Ok(())
    }
}

fn cmd_recover(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "vault",
            "recovery-wallet",
            "recovery-key-file",
            "recovery-index",
            "max-index",
            "noid-rpc",
            "noid-rpc-2",
            "noid-fixture",
            "noid-fixture-2",
            "passphrase-env",
            "passphrase-file",
            "lock-timeout-secs",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &["submit-rpc"],
        &[
            "recovery-secret-stdin",
            "passphrase-stdin",
            "single-node-ok",
            "require-dual-node",
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "retry-pending",
            "dry-run",
            "allow-plain-http",
            "json",
        ],
    )?;
    let sensitive = collect_sensitive_urls(&flags);
    let url_refs: Vec<&str> = sensitive.iter().map(String::as_str).collect();

    let res = (|| -> Res<()> {
        let retry_pending = flags.contains_key("retry-pending");
        let wallet_flag = opt_flag(&flags, "recovery-wallet");
        let key_file_flag = opt_flag(&flags, "recovery-key-file");
        let secret_stdin_flag = flags.contains_key("recovery-secret-stdin");
        let has_pass_flag = opt_flag(&flags, "passphrase-env").is_some()
            || opt_flag(&flags, "passphrase-file").is_some()
            || flags.contains_key("passphrase-stdin");
        let recovery_index = parse_u32_flag(&flags, "recovery-index")?;
        let has_max_index = opt_flag(&flags, "max-index").is_some();
        let max_index = parse_max_index(&flags)?;

        let mode_count = usize::from(wallet_flag.is_some())
            + usize::from(key_file_flag.is_some())
            + usize::from(secret_stdin_flag);

        if retry_pending {
            if mode_count > 0 {
                return Err(
                    "--retry-pending cannot be combined with --recovery-wallet, --recovery-key-file, or --recovery-secret-stdin"
                        .to_string(),
                );
            }
            if has_pass_flag {
                return Err(
                    "--passphrase-env, --passphrase-file, and --passphrase-stdin cannot be used with --retry-pending"
                        .to_string(),
                );
            }
            if recovery_index.is_some() || has_max_index {
                return Err(
                    "--recovery-index and --max-index cannot be used with --retry-pending"
                        .to_string(),
                );
            }
        } else {
            if mode_count == 0 {
                return Err(
                    "missing recovery credentials: pass one of --recovery-wallet FILE, --recovery-key-file FILE, --recovery-secret-stdin (or pass --retry-pending)"
                        .to_string(),
                );
            }
            if mode_count > 1 {
                return Err(
                    "give at most one of --recovery-wallet, --recovery-key-file, or --recovery-secret-stdin"
                        .to_string(),
                );
            }
            if (key_file_flag.is_some() || secret_stdin_flag) && has_pass_flag {
                return Err(
                    "--passphrase-env, --passphrase-file, and --passphrase-stdin cannot be used with --recovery-key-file or --recovery-secret-stdin"
                        .to_string(),
                );
            }
            if wallet_flag.is_some() && (recovery_index.is_some() || has_max_index) {
                return Err(
                    "--recovery-index and --max-index cannot be used with --recovery-wallet"
                        .to_string(),
                );
            }
            if recovery_index.is_some() && key_file_flag.is_none() {
                return Err("--recovery-index requires --recovery-key-file".to_string());
            }
        }

        let vault_path = PathBuf::from(req_flag(&flags, "vault")?);

        let recovery_auth = if retry_pending {
            None
        } else if let Some(wpath) = wallet_flag {
            let pass = read_passphrase(&flags)?;
            let k = WalletFile::load(Path::new(wpath))
                .map_err(|e| format!("--recovery-wallet: {e}"))?
                .open(&pass)
                .map_err(|e| format!("--recovery-wallet open failed: {e}"))?;
            Some(RecoveryAuthority::from_wallet_key(&k))
        } else {
            let vault_state = MmVaultState::load(&vault_path)?;
            let mm_params = vault_state.params.validate()?;
            let master_key = if let Some(kpath) = key_file_flag {
                load_noid_key_file(Path::new(kpath))
                    .map_err(|e| format!("--recovery-key-file: {e}"))?
            } else {
                read_recovery_secret_from_stdin()?
            };
            let (auth, _matched_index) = RecoveryAuthority::from_master_matching(
                &master_key,
                &mm_params.recovery_key,
                recovery_index,
                max_index,
            )
            .map_err(|e| {
                if key_file_flag.is_some() {
                    format!("--recovery-key-file: {e}")
                } else {
                    format!("--recovery-secret-stdin: {e}")
                }
            })?;
            Some(auth)
        };

        let net = parse_net_opts(&flags)?;
        let sources = open_rpc_source(&flags, &net)?;
        let refs: Vec<(&str, &dyn IntentSubmitter)> = sources
            .submitters
            .iter()
            .map(|(n, s)| (n.as_str(), s.as_ref()))
            .collect();
        let preflight_opts = parse_preflight_opts(&flags);

        let req = RecoverVaultRequest {
            vault_path,
            retry_pending,
            dry_run: flags.contains_key("dry-run"),
            lock_timeout: parse_lock_timeout(&flags)?,
        };

        let mut report = recover_vault_checked(
            &req,
            recovery_auth.as_ref(),
            sources.primary.as_ref(),
            sources.secondary.as_deref(),
            &preflight_opts,
            &refs,
        )?;
        if let Some(sub) = report.submit.as_mut() {
            sub.scrub_urls(&url_refs);
        }
        scrub_warnings(&mut report.warnings, &url_refs);
        print_json(&report)?;
        if !report.ok {
            return Err(report
                .submit
                .as_ref()
                .map_or_else(|| "recover submission failed".to_string(), |s| s.summary.clone()));
        }
        Ok(())
    })();
    res.map_err(|e| scrub_sensitive_urls(&e, &url_refs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watch::{RpcError, ScriptedRpc};
    use std::sync::{Arc, Mutex};
    use tempfile::TempDir;

    #[derive(Clone, Default)]
    struct MiniNode {
        tip: u64,
        /// opening_hex -> (slot_index, value, creation_id)
        slots: HashMap<String, (u32, u64, u64)>,
        /// txid -> (height, block_hash)
        txs: HashMap<String, (u64, String)>,
    }

    fn mini_rpc(
        state: Arc<Mutex<MiniNode>>,
    ) -> ScriptedRpc<impl Fn(&str, &Value) -> Result<Value, RpcError>> {
        ScriptedRpc(move |method: &str, params: &Value| {
            let st = state.lock().unwrap();
            let now = system_now_unix();
            match method {
                "paranoid_blockCount" => Ok(json!(st.tip)),
                "paranoid_getPeerCount" => Ok(json!(4)),
                "paranoid_getNodeStatus" => Ok(json!({
                    "synced": true,
                    "sync_stage": "synced",
                    "testnet": false,
                    "mining": false,
                    "mining_ready": false,
                    "isolated_mining": false,
                    "p2p_healthy": true,
                    "p2p_connected_peers": 4,
                    "p2p_dispatchable_peers": 4,
                })),
                "paranoid_getChainInfo" => Ok(json!({
                    "height": st.tip,
                    "best_hash": format!("{:064x}", st.tip),
                    "active_slot_count": 100_000,
                    "log_slots": 24,
                })),
                "paranoid_getContractProtocol" => Ok(json!({
                    "tip_height": st.tip,
                    "activation_height": 100_000,
                    "active_at_next_block": true,
                    "runtime_available": true,
                    "next_block_time_seconds": 30,
                    "abi_version": 3,
                    "instructions": 16,
                    "persistent_registers": 2,
                    "classes": [{
                        "class": "standard",
                        "pages": 8,
                        "live_inputs": 64,
                        "contract_calls": 4
                    }],
                })),
                "paranoid_getBlockHeader" => {
                    let h = params.as_array().and_then(|a| a.first()).and_then(Value::as_u64).unwrap_or(st.tip);
                    Ok(json!({
                        "height": h,
                        "timestamp": now,
                        "hash": format!("{:064x}", h),
                    }))
                }
                "paranoid_getBlockHash" => {
                    let h = params.as_array().and_then(|a| a.first()).and_then(Value::as_u64).unwrap_or(st.tip);
                    Ok(json!(format!("{:064x}", h)))
                }
                "paranoid_getObjectStatus" => {
                    let opening = params.as_array().and_then(|a| a.first()).and_then(Value::as_str).unwrap_or("");
                    let req_slot = params.as_array().and_then(|a| a.get(1)).and_then(Value::as_u64).unwrap_or(0) as u32;
                    if let Some(&(slot, value, cid)) = st.slots.get(opening) {
                        if slot == req_slot {
                            return Ok(json!({
                                "matches_opening": true,
                                "tip_height": st.tip,
                                "slot": {
                                    "slot_index": slot,
                                    "value": value,
                                    "creation_id": cid,
                                    "empty": false,
                                }
                            }));
                        }
                    }
                    Ok(json!({ "matches_opening": false, "tip_height": st.tip, "slot": null }))
                }
                "paranoid_getObjectInstances" => {
                    let opening = params.as_array().and_then(|a| a.first()).and_then(Value::as_str).unwrap_or("");
                    let instances = match st.slots.get(opening) {
                        Some(&(slot, value, cid)) => vec![json!({
                            "slot_index": slot,
                            "creation_id": cid,
                            "value": value,
                        })],
                        None => vec![],
                    };
                    Ok(json!({ "tip_height": st.tip, "instances": instances }))
                }
                "paranoid_getTx" => {
                    let txid = params.as_array().and_then(|a| a.first()).and_then(Value::as_str).unwrap_or("");
                    match st.txs.get(&txid.to_ascii_lowercase()) {
                        Some((h, bh)) => Ok(json!({
                            "tx_hash": txid.to_ascii_lowercase(),
                            "height": h,
                            "block_hash": bh,
                        })),
                        None => Ok(Value::Null),
                    }
                }
                "paranoid_estimateFeeDetailed" => {
                    let n_in = params.get(0).and_then(Value::as_u64).unwrap_or(1);
                    let n_out = params.get(1).and_then(Value::as_u64).unwrap_or(1);
                    let fee = if n_in == 1 && n_out == 2 { 12_000u64 } else { 5_800u64 };
                    Ok(json!({
                        "fee_micronoid": fee,
                        "n_inputs": n_in,
                        "n_outputs": n_out,
                        "breakdown": { "required_total": fee, "relay_floor": fee },
                    }))
                }
                "paranoid_getMempoolStats" => Ok(json!({
                    "size": 0,
                    "capacity": 4096,
                    "fee_floor": 5_800,
                })),
                other => Err(RpcError::Transport(format!("unexpected RPC method {other}"))),
            }
        })
    }

    #[test]
    fn cleared_pending_fields_emitted_only_on_cleared_expired_pending_tx() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("vault.mm-vault.json");
        let spend_key = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x11u8; 32]));
        let recov_key = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x22u8; 32]));
        let htlc_dest = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x33u8; 32])).address();

        let start_height = 300_000u64;
        let period_blocks = 1_000u64;
        let recover_at = start_height + 5_000;
        let cfg = MmVaultConfig {
            spending_key_hex: spend_key.address().to_bech32(),
            recovery_key_hex: recov_key.address().to_bech32(),
            payout_recipient_hex: None,
            start_height,
            period_blocks,
            budget_micronoid: 50_000_000,
            max_payout_micronoid: 20_000_000,
            max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
            min_retained_micronoid: 1_000_000,
            recover_at,
            expected_claim_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        };
        let mut st = MmVaultState::new("unit-vault".to_string(), cfg).unwrap();
        let init_opening = st.current_opening().unwrap();
        let init_bal = 100_000_000u64;
        let init_slot = 10u32;
        let init_cid = 100u64;
        st.current_slot = Some(u64::from(init_slot));
        st.current_creation_id = Some(init_cid);
        st.current_balance_micronoid = init_bal;
        st.accounting.vault_balance_micronoid = init_bal;
        st.accounting.last_noid_tip = start_height + 5;

        // 1. Prove a continuing fund_htlc spend and attach it as pending_tx.
        let call_h = start_height + 6;
        let anchor_h = params::epoch_anchor_height_for_child(call_h);
        let payout = 10_000_000u64;
        let fee = 12_000u64;
        let succ_slot = 20u32;
        let payout_slot = 21u32;
        let epoch_anchor = [0x42u8; 32];
        let input = TxInput {
            slot_index: init_slot,
            creation_id: init_cid,
            amount: init_bal,
        };
        let mut spend_secret = spend_key.spend_secret();
        let proven = prove_continuing_spend(
            &init_opening,
            input,
            succ_slot,
            payout_slot,
            htlc_dest,
            payout,
            fee,
            epoch_anchor,
            call_h,
            &mut *spend_secret,
            0,
        )
        .unwrap();
        drop(spend_secret);
        let intent_bytes = encode_intent(&init_opening, &proven.page, &proven.bundle).unwrap();
        let txid1 = hex::encode(
            noid_tx::hash_paged_spend(std::slice::from_ref(&proven.page))
                .unwrap()
                .0,
        );
        let succ_bytes = proven.successor.to_bytes().unwrap();
        let succ_hex = hex::encode(&succ_bytes);
        let succ_root = proven.successor.root().to_bech32();

        st.pending_tx = Some(PendingVaultSend {
            txid: txid1.clone(),
            kind: VaultTxKind::FundHtlc,
            intent_hex: hex::encode(&intent_bytes),
            epoch_anchor: hex::encode(epoch_anchor),
            call_height: call_h,
            anchor_height: anchor_h,
            input_slot: Some(init_slot),
            input_creation_id: Some(init_cid),
            input_amount_micronoid: Some(init_bal),
            payout_recipient: htlc_dest.to_bech32(),
            payout_micronoid: payout,
            fee_micronoid: fee,
            expected_successor_opening_hex: Some(succ_hex),
            expected_successor_root: Some(succ_root),
            expected_successor_slot: Some(succ_slot),
            observed_confirmed_tip: None,
            observed_inclusion_height: None,
            observed_block_hash: None,
            observed_successor_creation_id: None,
        });
        let eff_final = st.pending_tx.as_ref().unwrap().effective_final_after_tip(&st);
        st.save_new(&vault_path).unwrap();

        let node = Arc::new(Mutex::new(MiniNode {
            tip: eff_final - 1,
            slots: HashMap::from([(
                st.current_opening_hex.clone(),
                (init_slot, init_bal, init_cid),
            )]),
            txs: HashMap::new(),
        }));
        let rpc = mini_rpc(Arc::clone(&node));

        // 1a. pending_in_flight -> cleared_pending_* MUST be None and omitted from JSON.
        let rep_in_flight = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        assert_eq!(rep_in_flight.reconciled_action.as_deref(), Some("pending_in_flight"));
        assert_eq!(rep_in_flight.cleared_pending_txid, None);
        assert_eq!(rep_in_flight.cleared_pending_kind, None);
        let json_in_flight = serde_json::to_value(&rep_in_flight).unwrap();
        assert!(json_in_flight.get("cleared_pending_txid").is_none());
        assert!(json_in_flight.get("cleared_pending_kind").is_none());

        // 1b. cleared_expired_pending_tx (FundHtlc) -> cleared_pending_* MUST be populated!
        node.lock().unwrap().tip = eff_final;
        let rep_cleared = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        assert_eq!(
            rep_cleared.reconciled_action.as_deref(),
            Some("cleared_expired_pending_tx")
        );
        assert_eq!(rep_cleared.cleared_pending_txid.as_deref(), Some(txid1.as_str()));
        assert_eq!(rep_cleared.cleared_pending_kind.as_deref(), Some("fund_htlc"));
        let json_cleared = serde_json::to_value(&rep_cleared).unwrap();
        assert_eq!(json_cleared["cleared_pending_txid"], txid1);
        assert_eq!(json_cleared["cleared_pending_kind"], "fund_htlc");

        // 2. confirmed_fund_htlc -> cleared_pending_* MUST be None!
        let mut st2 = MmVaultState::load(&vault_path).unwrap();
        let call2 = eff_final + 1;
        let anchor2 = params::epoch_anchor_height_for_child(call2);
        let epoch_anchor2 = [0x43u8; 32];
        let mut spend_secret2 = spend_key.spend_secret();
        let proven2 = prove_continuing_spend(
            &init_opening,
            input,
            succ_slot,
            payout_slot,
            htlc_dest,
            payout,
            fee,
            epoch_anchor2,
            call2,
            &mut *spend_secret2,
            0,
        )
        .unwrap();
        drop(spend_secret2);
        let intent2_bytes = encode_intent(&init_opening, &proven2.page, &proven2.bundle).unwrap();
        let txid2 = hex::encode(
            noid_tx::hash_paged_spend(std::slice::from_ref(&proven2.page))
                .unwrap()
                .0,
        );
        let succ2_hex = hex::encode(proven2.successor.to_bytes().unwrap());
        let succ2_root = proven2.successor.root().to_bech32();
        let succ2_bal = init_bal - payout - fee;
        st2.pending_tx = Some(PendingVaultSend {
            txid: txid2.clone(),
            kind: VaultTxKind::FundHtlc,
            intent_hex: hex::encode(&intent2_bytes),
            epoch_anchor: hex::encode(epoch_anchor2),
            call_height: call2,
            anchor_height: anchor2,
            input_slot: Some(init_slot),
            input_creation_id: Some(init_cid),
            input_amount_micronoid: Some(init_bal),
            payout_recipient: htlc_dest.to_bech32(),
            payout_micronoid: payout,
            fee_micronoid: fee,
            expected_successor_opening_hex: Some(succ2_hex.clone()),
            expected_successor_root: Some(succ2_root),
            expected_successor_slot: Some(succ_slot),
            observed_confirmed_tip: None,
            observed_inclusion_height: None,
            observed_block_hash: None,
            observed_successor_creation_id: None,
        });
        st2.save(&vault_path).unwrap();
        {
            let mut ns = node.lock().unwrap();
            ns.tip = call2 + params::NOID_FINALITY_DEPTH;
            ns.slots.remove(&st2.current_opening_hex);
            ns.slots.insert(succ2_hex, (succ_slot, succ2_bal, 200));
            ns.txs.insert(txid2.clone(), (call2, format!("{:064x}", call2)));
        }
        let rep_conf = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        assert_eq!(rep_conf.reconciled_action.as_deref(), Some("confirmed_fund_htlc"));
        assert_eq!(rep_conf.confirmed_txid.as_deref(), Some(txid2.as_str()));
        assert_eq!(
            rep_conf.confirmed_payout_recipient.as_deref(),
            Some(htlc_dest.to_bech32().as_str())
        );
        assert_eq!(rep_conf.confirmed_payout_micronoid, Some(payout));
        assert_eq!(rep_conf.cleared_pending_txid, None);
        assert_eq!(rep_conf.cleared_pending_kind, None);
        let json_conf = serde_json::to_value(&rep_conf).unwrap();
        assert_eq!(json_conf["confirmed_txid"], txid2);
        assert_eq!(json_conf["confirmed_payout_recipient"], htlc_dest.to_bech32());
        assert_eq!(json_conf["confirmed_payout_micronoid"], payout);

        // 3. cleared_expired_pending_tx (Recover) -> cleared_pending_kind == "recover"!
        let mut st3 = MmVaultState::load(&vault_path).unwrap();
        let cur_open3 = st3.current_opening().unwrap();
        let rec_call = recover_at + 1;
        let rec_anchor = params::epoch_anchor_height_for_child(rec_call);
        let rec_epoch = [0x44u8; 32];
        let rec_fee = 5_800u64;
        let rec_input = TxInput {
            slot_index: succ_slot,
            creation_id: 200,
            amount: succ2_bal,
        };
        let mut rec_secret = recov_key.spend_secret();
        let rec_proven = prove_recovery_close(
            &cur_open3,
            rec_input,
            30u32,
            rec_fee,
            rec_epoch,
            rec_call,
            &mut *rec_secret,
        )
        .unwrap();
        drop(rec_secret);
        let rec_intent_bytes =
            encode_intent(&cur_open3, &rec_proven.page, &rec_proven.bundle).unwrap();
        let rec_txid = hex::encode(
            noid_tx::hash_paged_spend(std::slice::from_ref(&rec_proven.page))
                .unwrap()
                .0,
        );
        st3.pending_tx = Some(PendingVaultSend {
            txid: rec_txid.clone(),
            kind: VaultTxKind::Recover,
            intent_hex: hex::encode(&rec_intent_bytes),
            epoch_anchor: hex::encode(rec_epoch),
            call_height: rec_call,
            anchor_height: rec_anchor,
            input_slot: Some(succ_slot),
            input_creation_id: Some(200),
            input_amount_micronoid: Some(succ2_bal),
            payout_recipient: recov_key.address().to_bech32(),
            payout_micronoid: rec_proven.swept_amount,
            fee_micronoid: rec_fee,
            expected_successor_opening_hex: None,
            expected_successor_root: None,
            expected_successor_slot: None,
            observed_confirmed_tip: None,
            observed_inclusion_height: None,
            observed_block_hash: None,
            observed_successor_creation_id: None,
        });
        let rec_eff_final = st3.pending_tx.as_ref().unwrap().effective_final_after_tip(&st3);
        st3.save(&vault_path).unwrap();
        node.lock().unwrap().tip = rec_eff_final;
        let rep_rec_cleared = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        assert_eq!(
            rep_rec_cleared.reconciled_action.as_deref(),
            Some("cleared_expired_pending_tx")
        );
        assert_eq!(
            rep_rec_cleared.cleared_pending_txid.as_deref(),
            Some(rec_txid.as_str())
        );
        assert_eq!(
            rep_rec_cleared.cleared_pending_kind.as_deref(),
            Some("recover")
        );
    }

    #[test]
    fn open_rpc_source_submit_rpcs_override_primary_and_dedup() {
        let mut flags: HashMap<String, Vec<String>> = HashMap::new();
        flags.insert("noid-rpc".into(), vec!["http://127.0.0.1:9601".into()]);
        flags.insert("noid-rpc-2".into(), vec!["http://127.0.0.1:9602".into()]);
        flags.insert(
            "submit-rpc".into(),
            vec![
                "http://127.0.0.1:9602".into(),
                "http://127.0.0.1:9601".into(),
                "http://127.0.0.1:9602/".into(),
            ],
        );
        let net = NetOpts {
            allow_plain_http: false,
            use_curl: false,
            curl_path: None,
            timeout: Duration::from_secs(5),
        };
        let sources = open_rpc_source(&flags, &net).unwrap();
        assert!(sources.is_live_rpc);
        assert_eq!(sources.submitters.len(), 2);
        assert!(sources.submitters[0].0.contains("9602"));
        assert!(sources.submitters[1].0.contains("9601"));

        // Explicit single --submit-rpc overrides --noid-rpc cleanly (required by W4-2).
        flags.insert("submit-rpc".into(), vec!["http://127.0.0.1:9609".into()]);
        let only_extra = open_rpc_source(&flags, &net).unwrap();
        assert_eq!(only_extra.submitters.len(), 1);
        assert!(only_extra.submitters[0].0.contains("9609"));
    }

    #[test]
    fn dual_node_expiry_requires_both_nodes_finality_and_cleared_pending_survives_restart() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("dual-expiry.mm-vault.json");
        let spend_key = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x15u8; 32]));
        let recov_key = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x25u8; 32]));
        let htlc_dest = WalletKey::from_secret(crate::secret::Secret::from_bytes([0x35u8; 32])).address();

        let start_height = 300_000u64;
        let period_blocks = 1_000u64;
        let recover_at = start_height + 5_000;
        let cfg = MmVaultConfig {
            spending_key_hex: spend_key.address().to_bech32(),
            recovery_key_hex: recov_key.address().to_bech32(),
            payout_recipient_hex: None,
            start_height,
            period_blocks,
            budget_micronoid: 50_000_000,
            max_payout_micronoid: 20_000_000,
            max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
            min_retained_micronoid: 1_000_000,
            recover_at,
            expected_claim_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        };
        let mut st = MmVaultState::new("dual-expiry-vault".to_string(), cfg).unwrap();
        let init_opening = st.current_opening().unwrap();
        let init_bal = 100_000_000u64;
        let init_slot = 10u32;
        let init_cid = 100u64;
        st.current_slot = Some(u64::from(init_slot));
        st.current_creation_id = Some(init_cid);
        st.current_balance_micronoid = init_bal;
        st.accounting.vault_balance_micronoid = init_bal;
        st.accounting.last_noid_tip = start_height + 5;

        // 1. FundHtlc pending_tx: primary reaches eff_final while secondary is 1 block behind -> MUST NOT clear!
        let call_h = start_height + 6;
        let anchor_h = params::epoch_anchor_height_for_child(call_h);
        let payout = 10_000_000u64;
        let fee = 12_000u64;
        let succ_slot = 20u32;
        let payout_slot = 21u32;
        let epoch_anchor = [0x51u8; 32];
        let input = TxInput {
            slot_index: init_slot,
            creation_id: init_cid,
            amount: init_bal,
        };
        let mut spend_secret = spend_key.spend_secret();
        let proven = prove_continuing_spend(
            &init_opening,
            input,
            succ_slot,
            payout_slot,
            htlc_dest,
            payout,
            fee,
            epoch_anchor,
            call_h,
            &mut *spend_secret,
            0,
        )
        .unwrap();
        drop(spend_secret);
        let intent_bytes = encode_intent(&init_opening, &proven.page, &proven.bundle).unwrap();
        let txid1 = hex::encode(
            noid_tx::hash_paged_spend(std::slice::from_ref(&proven.page))
                .unwrap()
                .0,
        );
        st.pending_tx = Some(PendingVaultSend {
            txid: txid1.clone(),
            kind: VaultTxKind::FundHtlc,
            intent_hex: hex::encode(&intent_bytes),
            epoch_anchor: hex::encode(epoch_anchor),
            call_height: call_h,
            anchor_height: anchor_h,
            input_slot: Some(init_slot),
            input_creation_id: Some(init_cid),
            input_amount_micronoid: Some(init_bal),
            payout_recipient: htlc_dest.to_bech32(),
            payout_micronoid: payout,
            fee_micronoid: fee,
            expected_successor_opening_hex: Some(hex::encode(proven.successor.to_bytes().unwrap())),
            expected_successor_root: Some(proven.successor.root().to_bech32()),
            expected_successor_slot: Some(succ_slot),
            observed_confirmed_tip: None,
            observed_inclusion_height: None,
            observed_block_hash: None,
            observed_successor_creation_id: None,
        });
        let eff_final = st.pending_tx.as_ref().unwrap().effective_final_after_tip(&st);
        st.save_new(&vault_path).unwrap();

        let slots = HashMap::from([(st.current_opening_hex.clone(), (init_slot, init_bal, init_cid))]);
        let node1 = Arc::new(Mutex::new(MiniNode {
            tip: eff_final,
            slots: slots.clone(),
            txs: HashMap::new(),
        }));
        let node2 = Arc::new(Mutex::new(MiniNode {
            tip: eff_final - 1,
            slots: slots.clone(),
            txs: HashMap::new(),
        }));
        let rpc1 = mini_rpc(Arc::clone(&node1));
        let rpc2 = mini_rpc(Arc::clone(&node2));
        let preflight = PreflightOptions::default();

        // Primary >= eff_final, secondary == eff_final - 1 -> eff_tip = eff_final - 1 -> stays pending_in_flight!
        let rep_lag = sync_vault_checked(
            &vault_path,
            &rpc1,
            Some(&rpc2),
            &preflight,
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(rep_lag.reconciled_action.as_deref(), Some("pending_in_flight"));
        assert!(rep_lag.busy_pending_tx);
        assert_eq!(rep_lag.cleared_pending_txid, None);
        assert_eq!(rep_lag.cleared_pending_kind, None);

        // Secondary catches up to eff_final -> eff_tip == eff_final -> clears pending_tx & persists last_cleared_pending_*!
        node2.lock().unwrap().tip = eff_final;
        let rep_cleared = sync_vault_checked(
            &vault_path,
            &rpc1,
            Some(&rpc2),
            &preflight,
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(rep_cleared.reconciled_action.as_deref(), Some("cleared_expired_pending_tx"));
        assert!(!rep_cleared.busy_pending_tx);
        assert_eq!(rep_cleared.cleared_pending_txid.as_deref(), Some(txid1.as_str()));
        assert_eq!(rep_cleared.cleared_pending_kind.as_deref(), Some("fund_htlc"));

        // Crash-durable: subsequent sync after restart STILL surfaces cleared_pending_txid while vault stays idle!
        let reloaded = MmVaultState::load(&vault_path).unwrap();
        assert_eq!(reloaded.last_cleared_pending_txid.as_deref(), Some(txid1.as_str()));
        assert_eq!(reloaded.last_cleared_pending_kind.as_deref(), Some("fund_htlc"));
        let rep_after_restart = sync_vault_checked(
            &vault_path,
            &rpc1,
            Some(&rpc2),
            &preflight,
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(!rep_after_restart.busy_pending_tx);
        assert_eq!(rep_after_restart.reconciled_action, None);
        assert_eq!(rep_after_restart.cleared_pending_txid.as_deref(), Some(txid1.as_str()));
        assert_eq!(rep_after_restart.cleared_pending_kind.as_deref(), Some("fund_htlc"));

        // 2. Recover pending_tx: primary >= rec_eff_final while secondary == rec_eff_final - 1 -> MUST NOT clear!
        let mut st_rec = MmVaultState::load(&vault_path).unwrap();
        let rec_call = recover_at + 1;
        let rec_anchor = params::epoch_anchor_height_for_child(rec_call);
        let rec_epoch = [0x52u8; 32];
        let rec_fee = 5_800u64;
        let mut rec_secret = recov_key.spend_secret();
        let rec_proven = prove_recovery_close(
            &init_opening,
            input,
            30u32,
            rec_fee,
            rec_epoch,
            rec_call,
            &mut *rec_secret,
        )
        .unwrap();
        drop(rec_secret);
        let rec_intent_bytes =
            encode_intent(&init_opening, &rec_proven.page, &rec_proven.bundle).unwrap();
        let rec_txid = hex::encode(
            noid_tx::hash_paged_spend(std::slice::from_ref(&rec_proven.page))
                .unwrap()
                .0,
        );
        st_rec.pending_tx = Some(PendingVaultSend {
            txid: rec_txid.clone(),
            kind: VaultTxKind::Recover,
            intent_hex: hex::encode(&rec_intent_bytes),
            epoch_anchor: hex::encode(rec_epoch),
            call_height: rec_call,
            anchor_height: rec_anchor,
            input_slot: Some(init_slot),
            input_creation_id: Some(init_cid),
            input_amount_micronoid: Some(init_bal),
            payout_recipient: recov_key.address().to_bech32(),
            payout_micronoid: rec_proven.swept_amount,
            fee_micronoid: rec_fee,
            expected_successor_opening_hex: None,
            expected_successor_root: None,
            expected_successor_slot: None,
            observed_confirmed_tip: None,
            observed_inclusion_height: None,
            observed_block_hash: None,
            observed_successor_creation_id: None,
        });
        st_rec.last_cleared_pending_txid = None;
        st_rec.last_cleared_pending_kind = None;
        let rec_eff_final = st_rec.pending_tx.as_ref().unwrap().effective_final_after_tip(&st_rec);
        st_rec.save(&vault_path).unwrap();

        node1.lock().unwrap().tip = rec_eff_final;
        node2.lock().unwrap().tip = rec_eff_final - 1;
        let rep_rec_lag = sync_vault_checked(
            &vault_path,
            &rpc1,
            Some(&rpc2),
            &preflight,
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(rep_rec_lag.reconciled_action.as_deref(), Some("pending_in_flight"));
        assert!(rep_rec_lag.busy_pending_tx);
        assert_eq!(rep_rec_lag.cleared_pending_txid, None);

        node2.lock().unwrap().tip = rec_eff_final;
        let rep_rec_cleared = sync_vault_checked(
            &vault_path,
            &rpc1,
            Some(&rpc2),
            &preflight,
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(rep_rec_cleared.reconciled_action.as_deref(), Some("cleared_expired_pending_tx"));
        assert!(!rep_rec_cleared.busy_pending_tx);
        assert_eq!(rep_rec_cleared.cleared_pending_txid.as_deref(), Some(rec_txid.as_str()));
        assert_eq!(rep_rec_cleared.cleared_pending_kind.as_deref(), Some("recover"));
    }

    #[test]
    fn recovery_secret_stdin_reader_enforces_bounds_utf8_hex_and_test_vector() {
        let valid = htlc_harness::seq_bytes(0x44);
        let hex_valid = hex::encode(valid);
        let padded = format!(" \n {} \t {} \r\n", &hex_valid[..20], &hex_valid[20..]);
        let parsed = read_recovery_secret_from_reader(padded.as_bytes()).unwrap();
        assert_eq!(*parsed.master().bytes(), valid);

        // Oversize (> 4096 bytes) refused
        let oversize = vec![b'a'; MAX_RECOVERY_SECRET_STDIN_BYTES + 1];
        let err_over = read_recovery_secret_from_reader(&oversize[..]).unwrap_err();
        assert!(err_over.contains("4096"), "{err_over}");

        // Invalid UTF-8 refused without echoing bytes
        let bad_utf8 = [0xff_u8, 0xfe, 0xfd];
        let err_utf8 = read_recovery_secret_from_reader(&bad_utf8[..]).unwrap_err();
        assert!(err_utf8.contains("UTF-8"), "{err_utf8}");

        // Wrong length refused
        let err_len = read_recovery_secret_from_reader(&b"abcd"[..]).unwrap_err();
        assert!(err_len.contains("64 hex"), "{err_len}");

        // Non-hex refused without echoing input characters
        let bad_hex = "zz".repeat(32);
        let err_hex = read_recovery_secret_from_reader(bad_hex.as_bytes()).unwrap_err();
        assert!(err_hex.contains("not valid hex"), "{err_hex}");
        assert!(!err_hex.contains("zz"));

        // Public test vector & all-zero refused
        let pub_vec = hex::encode(htlc_harness::seq_bytes(0));
        assert!(read_recovery_secret_from_reader(pub_vec.as_bytes())
            .unwrap_err()
            .contains("public test vector"));
        let all_zero = "00".repeat(32);
        assert!(read_recovery_secret_from_reader(all_zero.as_bytes())
            .unwrap_err()
            .contains("public test vector"));
    }

    #[test]
    fn match_wallet_enforces_max_index_cap_and_128_entry_dir_cap_and_flag_conflicts() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("cap.mm-vault.json");
        let scan_dir = TempDir::new().unwrap();
        let spend_key = WalletKey::from_secret(Secret::from_bytes([0x17u8; 32]));
        let recov_key = WalletKey::from_secret(Secret::from_bytes([0x27u8; 32]));
        let cfg = MmVaultConfig {
            spending_key_hex: spend_key.address().to_bech32(),
            recovery_key_hex: recov_key.address().to_bech32(),
            payout_recipient_hex: None,
            start_height: 300_000,
            period_blocks: 1_000,
            budget_micronoid: 50_000_000,
            max_payout_micronoid: 20_000_000,
            max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
            min_retained_micronoid: 1_000_000,
            recover_at: 305_000,
            expected_claim_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        };
        MmVaultState::new("cap-vault".to_string(), cfg)
            .unwrap()
            .save_new(&vault_path)
            .unwrap();

        // --max-index > 256 refused
        let err_max = run_mm_vault_cmd(&[
            "match-wallet".into(),
            "--vault".into(),
            vault_path.to_str().unwrap().into(),
            "--dir".into(),
            scan_dir.path().to_str().unwrap().into(),
            "--max-index".into(),
            "257".into(),
        ])
        .unwrap_err();
        assert!(err_max.contains("0..=256"), "{err_max}");

        // 130 dummy entries trigger the 128-entry scan cap warning
        for i in 0..130 {
            std::fs::write(scan_dir.path().join(format!("dummy-{i:03}.txt")), b"x").unwrap();
        }
        let rep = match_vault_wallets(&MatchWalletRequest {
            vault_path: vault_path.clone(),
            dir: scan_dir.path().to_path_buf(),
            max_index: 20,
        })
        .unwrap();
        assert!(rep.ok);
        assert!(!rep.unique);
        assert!(rep.matches.is_empty());
        assert!(
            rep.warnings
                .iter()
                .any(|w| w.contains("capped at 128 entries")),
            "{:?}",
            rep.warnings
        );
        for w in &rep.warnings {
            assert!(!w.contains(scan_dir.path().to_str().unwrap()));
        }

        // Flag conflict checks on recover
        let err_retry_key = run_mm_vault_cmd(&[
            "recover".into(),
            "--vault".into(),
            vault_path.to_str().unwrap().into(),
            "--retry-pending".into(),
            "--recovery-key-file".into(),
            "wallet.key".into(),
        ])
        .unwrap_err();
        assert!(err_retry_key.contains("--retry-pending cannot be combined"));

        let err_idx_stdin = run_mm_vault_cmd(&[
            "recover".into(),
            "--vault".into(),
            vault_path.to_str().unwrap().into(),
            "--recovery-secret-stdin".into(),
            "--recovery-index".into(),
            "3".into(),
        ])
        .unwrap_err();
        assert!(err_idx_stdin.contains("--recovery-index requires --recovery-key-file"));
    }
}
