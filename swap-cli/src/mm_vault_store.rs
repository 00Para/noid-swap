//! Sealed, crash-safe persistent state store for live Parano1d `period_budget_wallet`
//! (`mm_vault`) shards (`no1d-mm-vault-state-v1`).
//!
//! Every `CLAIM_CONTINUE` call on a Parano1d `period_budget_wallet` consumes the vault UTXO
//! and creates a successor `ObjectOpening` at a new `o1...` root address. Losing the latest
//! `ObjectOpening` prevents hot continuing spends until `recover_at`.
//!
//! Security and persistence invariants:
//! - Strict `#[serde(deny_unknown_fields)]` on every persisted type.
//! - On load, `validate()` enforces schema version, `MmVaultConfig::validate()`,
//!   canonical 699-byte `ObjectOpening` decoding + `check_mm_vault_opening`, program/policy
//!   invariance across `initial_opening_hex`, optional `history_base_opening_hex`, and
//!   `current_opening_hex`, root address match, exact `VaultAccountingState` parity against
//!   `state_counters(&current_opening)`, bounded `last_noid_tip` and `observed_confirmed_tip`
//!   sanity checks, full state-transition replay across retained `history` from
//!   `history_base_opening_hex` (or `initial_opening_hex`), and full cryptographic
//!   `verify_mm_vault_call` (GKR authorization proof + `check_call`) verification plus
//!   exact height/fee/payout/slot parity checks on any `pending_tx.intent_hex`.
//! - Checkpointed history pruning (`MAX_RETAINED_HISTORY = 512`) plus strict pre-write
//!   `MAX_VAULT_STATE_FILE_BYTES` (4 MiB) enforcement inside `save()` / `save_new()` so
//!   long-lived shards can never serialize a state file that `load()` would refuse.
//! - Atomic `0600` temp-file (`O_NOFOLLOW`) + `fsync` + rename + safe post-rename directory
//!   sync handling, paired with hardened exclusive `.lock` coordination (`VaultLock`:
//!   `O_NOFOLLOW`, `0o600`, `flock`, post-lock `fstat`/`lstat` `dev`+`ino`+`nlink == 1`+`uid`
//!   binding).
//! - TOCTOU-safe hardened reads (`O_NOFOLLOW`, no symlinks, no hardlinks, strict `0o077 == 0`
//!   no group/other access, Unix owner `uid == geteuid()`, 4 MiB upper size cap).

use std::collections::HashSet;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use htlc_harness::mm_vault::{
    build_mm_vault, check_mm_vault_opening, state_counters, verify_mm_vault_call, MmVaultParams,
    MIN_CONTINUING_PAYMENT_FEE_BASE, MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY,
    MM_VAULT_OPENING_BYTES,
};
use htlc_harness::MIN_CLOSE_FEE;
use noid_gkr::wallet_authorization::WalletAuthorizationBundle;
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::integer_program::pack_state;
use noid_tx::experimental_object::{ObjectIntent, ObjectOpening};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::maker::config::MmVaultConfig;
use crate::maker::state::VaultAccountingState;
use crate::maker::MIN_NOID_DUST_MICRO;
use crate::params::{self, B_EPOCH, NOID_FINALITY_DEPTH};
use crate::parano1d_ext::{
    parent_dir, sync_dir, validate_canonical_lower_bounded_hex,
    validate_canonical_lower_fixed_hex,
};
#[cfg(unix)]
use crate::parano1d_ext::{UNIX_O_NOFOLLOW, UNIX_O_NONBLOCK};

/// Canonical schema identifier for persisted MM vault shard state files.
pub const MM_VAULT_STATE_SCHEMA: &str = "no1d-mm-vault-state-v1";

/// Recommended maximum vault epoch length (`recover_at - start_height`) in blocks (~7 days at 30s).
/// Longer epochs trigger an explicit operator warning at vault creation.
pub const DEFAULT_MAX_EPOCH_WARN_BLOCKS: u64 = 20_160;

/// Safe 8x state-occupancy fee ceiling for 1-in/2-out continuing spends (26,500 μNOID).
pub const SAFE_OCCUPANCY_MAX_FEE_MICRONOID: u64 = MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY;

/// Maximum permitted `mm-vault.json` file size on disk (4 MiB), enforced on both `load()` and `save()`.
pub const MAX_VAULT_STATE_FILE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum retained finalized transitions kept in `history` before checkpoint-pruning oldest
/// `FundHtlc` records into `history_base_opening_hex` (keeps state files well under 4 MiB).
pub const MAX_RETAINED_HISTORY: usize = 512;

/// Exclusive upper bound for valid Parano1d tip heights (`u64::MAX - 10_000`) so `+ 1`,
/// `+ NOID_FINALITY_DEPTH`, and window arithmetic can never silently saturate or brick a shard.
pub const MAX_VALID_NOID_TIP: u64 = u64::MAX - 10_000;

/// Maximum encoded `ObjectIntent` size accepted in `pending_tx.intent_hex` (1 MiB).
pub const MAX_PENDING_INTENT_BYTES: usize = 1024 * 1024;

/// Maximum length of a `vault_id` shard label.
pub const MAX_VAULT_ID_LEN: usize = 64;

/// Default exclusive `.lock` wait timeout in seconds. N-4: the lock is held for a whole `fund-htlc` (a multi-second
/// GKR proof plus submit), so a `sync` or `status` that queues behind one must wait longer than a proof takes, never
/// give up after 10 s and count as a settlement error.
pub const DEFAULT_VAULT_LOCK_TIMEOUT_SECS: u64 = 120;

/// Boundary-straddle warning lead window in blocks (~2.4 hours at 30s).
pub const BOUNDARY_STRADDLE_WARN_BLOCKS: u64 = 288;

/// Kind of vault transaction recorded in `history` or `pending_tx`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultTxKind {
    FundHtlc,
    Recover,
}

impl VaultTxKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            VaultTxKind::FundHtlc => "fund_htlc",
            VaultTxKind::Recover => "recover",
        }
    }
}

/// Append-only audit record of one confirmed vault transition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultTransitionRecord {
    pub txid: String,
    pub kind: VaultTxKind,
    pub call_height: u64,
    pub payout_recipient: String,
    pub payout_micronoid: u64,
    pub fee_micronoid: u64,
    #[serde(default)]
    pub successor_root: Option<String>,
    #[serde(default)]
    pub successor_opening_hex: Option<String>,
}

/// Crash-safe pre-submit record written atomically to disk BEFORE `paranoid_submitTxIntent`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingVaultSend {
    pub kind: VaultTxKind,
    pub txid: String,
    pub intent_hex: String,
    pub epoch_anchor: String,
    pub anchor_height: u64,
    pub call_height: u64,
    pub payout_recipient: String,
    pub payout_micronoid: u64,
    pub fee_micronoid: u64,
    #[serde(default)]
    pub expected_successor_opening_hex: Option<String>,
    #[serde(default)]
    pub expected_successor_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_successor_slot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_slot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_creation_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_amount_micronoid: Option<u64>,
    /// Tip height when the pending transaction's on-chain effect was first observed; finality
    /// requires `tip >= observed_confirmed_tip + NOID_FINALITY_DEPTH` (18 blocks) before advancing
    /// `current_opening_hex`, recording `history`, or clearing `pending_tx`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_confirmed_tip: Option<u64>,
    /// Decimal `creation_id` of the observed successor UTXO (for `FundHtlc`) so reorg replacement
    /// before 18-block finality is detected and resets the finality counter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_successor_creation_id: Option<String>,
    /// Canonical inclusion block height confirmed via `paranoid_getTx(txid)` + `paranoid_getBlockHash(height)` (C-7).
    /// Finality requires `tip >= observed_inclusion_height + NOID_FINALITY_DEPTH` (18 blocks) with an
    /// unchanged canonical block hash; any change resets the finality baseline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_inclusion_height: Option<u64>,
    /// Canonical 64-char lowercase hex `block_hash` at `observed_inclusion_height` confirmed via
    /// `paranoid_getTx(txid)` and cross-checked against `paranoid_getBlockHash(inclusion_height)` (C-7).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_block_hash: Option<String>,
}

impl PendingVaultSend {
    /// Raw epoch anchor expiry height (`anchor_height + 144`).
    pub const fn last_valid_height(&self) -> u64 {
        self.anchor_height.saturating_add(B_EPOCH)
    }

    /// Exact last block height at which this pending transaction can validly be included on chain:
    /// - `Recover`: `anchor_height + B_EPOCH` (`anchor_height + 144`).
    /// - `FundHtlc` resetting the period (`call_height >= state.accounting.next_boundary_height`):
    ///   `call_height` ONLY, because `period_budget_wallet` commits `State1 = call_height + period_blocks`
    ///   inside the successor opening's root address.
    /// - `FundHtlc` inside the current period (`call_height < state.accounting.next_boundary_height`):
    ///   `min(anchor_height + B_EPOCH, next_boundary_height - 1, recover_at - 1)`.
    /// - In all cases, if `next_auth_boundary(call_height)` is `Some(b)`, clamped to `b - 1`
    ///   because a proof built at `call_height` is invalid from height `b` onward.
    pub fn effective_last_valid_height(&self, state: &MmVaultState) -> u64 {
        self.effective_last_valid_height_with_boundaries(state, crate::params::AUTH_BOUNDARIES)
    }

    /// Testable variant of [`Self::effective_last_valid_height`] accepting an explicit
    /// owner-authorization boundary list.
    pub fn effective_last_valid_height_with_boundaries(
        &self,
        state: &MmVaultState,
        boundaries: &[u64],
    ) -> u64 {
        let epoch_end = self.anchor_height.saturating_add(B_EPOCH);
        let raw = match self.kind {
            VaultTxKind::Recover => epoch_end,
            VaultTxKind::FundHtlc => {
                if self.call_height >= state.accounting.next_boundary_height {
                    self.call_height
                } else {
                    epoch_end
                        .min(state.accounting.next_boundary_height.saturating_sub(1))
                        .min(state.params.recover_at.saturating_sub(1))
                }
            }
        };
        match crate::params::next_auth_boundary_in(self.call_height, boundaries) {
            Some(b) => raw.min(b.saturating_sub(1)),
            None => raw,
        }
    }

    /// Tip height from which any possible effect of this transaction is final (`effective_last_valid_height + 18`).
    pub fn effective_final_after_tip(&self, state: &MmVaultState) -> u64 {
        self.effective_last_valid_height(state)
            .saturating_add(NOID_FINALITY_DEPTH)
    }

    /// Testable variant of [`Self::effective_final_after_tip`] accepting an explicit
    /// owner-authorization boundary list.
    pub fn effective_final_after_tip_with_boundaries(
        &self,
        state: &MmVaultState,
        boundaries: &[u64],
    ) -> u64 {
        self.effective_last_valid_height_with_boundaries(state, boundaries)
            .saturating_add(NOID_FINALITY_DEPTH)
    }

    /// Legacy alias: raw epoch finality height (`anchor_height + 144 + 18`).
    pub const fn final_after_tip(&self) -> u64 {
        self.last_valid_height().saturating_add(NOID_FINALITY_DEPTH)
    }
}

/// Schema tag of every line of the successor recovery log.
pub const SUCCESSOR_LOG_SCHEMA: &str = "no1d-mm-vault-successor-log-v1";
/// Upper bound on the append-only successor log (64 MiB, roughly 20,000 transitions). Past it, a new `fund-htlc` is refused
/// (fail closed) until the operator archives the log beside the vault.
pub const MAX_SUCCESSOR_LOG_BYTES: u64 = 64 * 1024 * 1024;

/// One line of `<vault>.successors.jsonl`: the durable audit/recovery record of a vault transaction, written BEFORE the
/// transaction is handed to any node (N-1). A successor opening that only lives in `pending_tx` is lost when `pending_tx`
/// is rolled back, cleared as expired, or the state file is replaced by an older copy; this log keeps it so that a
/// transaction that landed anyway can always be followed to its successor root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuccessorLogEntry {
    pub schema: String,
    /// `pre_broadcast` (written before any submit), `rolled_back_not_sent`, `cleared_expired`, or `confirmed`.
    pub event: String,
    pub vault_id: String,
    pub kind: VaultTxKind,
    pub txid: String,
    pub call_height: u64,
    pub anchor_height: u64,
    pub payout_recipient: String,
    pub payout_micronoid: u64,
    pub fee_micronoid: u64,
    #[serde(default)]
    pub expected_successor_root: Option<String>,
    #[serde(default)]
    pub expected_successor_slot: Option<u32>,
    #[serde(default)]
    pub expected_successor_opening_hex: Option<String>,
    pub logged_at_unix: u64,
}

impl SuccessorLogEntry {
    pub fn from_pending(event: &str, vault_id: &str, p: &PendingVaultSend) -> Self {
        Self {
            schema: SUCCESSOR_LOG_SCHEMA.to_string(),
            event: event.to_string(),
            vault_id: vault_id.to_string(),
            kind: p.kind,
            txid: p.txid.clone(),
            call_height: p.call_height,
            anchor_height: p.anchor_height,
            payout_recipient: p.payout_recipient.clone(),
            payout_micronoid: p.payout_micronoid,
            fee_micronoid: p.fee_micronoid,
            expected_successor_root: p.expected_successor_root.clone(),
            expected_successor_slot: p.expected_successor_slot,
            expected_successor_opening_hex: p.expected_successor_opening_hex.clone(),
            logged_at_unix: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        }
    }
}

/// `<vault>.successors.jsonl`
pub fn successor_log_path(vault_path: &Path) -> PathBuf {
    let mut s = vault_path.as_os_str().to_os_string();
    s.push(".successors.jsonl");
    PathBuf::from(s)
}

/// Append one entry to the successor log: `O_APPEND` + `O_NOFOLLOW` + `0600`, a regular file owned by this user with a single
/// link, one `write_all` of one `\n`-terminated JSON line, `fsync`, and a directory sync when the file was just created.
/// The caller holds the vault lock. A failure is an `Err`: the caller must NOT go on to persist or send the transaction.
/// A post-write directory-sync failure is only a warning (`Ok(Some(..))`): the line is on disk.
pub fn append_successor_log(vault_path: &Path, entry: &SuccessorLogEntry) -> Result<Option<String>, String> {
    let path = successor_log_path(vault_path);
    let parent = parent_dir(&path);
    let pmeta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("parent directory {}: {e}", parent.display()))?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "parent directory {} is not a regular directory (refusing symlink or non-directory)",
            parent.display()
        ));
    }
    let existed = match std::fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!("{}: refusing a symlink or non-regular successor log", path.display()));
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("stat {}: {e}", path.display())),
    };
    let mut line = serde_json::to_vec(entry).map_err(|e| format!("serialize successor log entry: {e}"))?;
    line.push(b'\n');
    let mut opts = std::fs::OpenOptions::new();
    opts.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
        if UNIX_O_NOFOLLOW != 0 {
            opts.custom_flags(UNIX_O_NOFOLLOW);
        }
    }
    let mut f = opts
        .open(&path)
        .map_err(|e| format!("open successor log {}: {e}", path.display()))?;
    let meta = f
        .metadata()
        .map_err(|e| format!("fstat successor log {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        let euid = current_euid();
        if meta.uid() != euid {
            return Err(format!(
                "successor log {} is owned by uid {} (current euid {euid})",
                path.display(),
                meta.uid()
            ));
        }
        if meta.nlink() != 1 {
            return Err(format!(
                "successor log {} has hardlink count {} (expected 1)",
                path.display(),
                meta.nlink()
            ));
        }
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "successor log {} permissions are too permissive (expected 0600)",
                path.display()
            ));
        }
    }
    if meta.len().saturating_add(line.len() as u64) > MAX_SUCCESSOR_LOG_BYTES {
        return Err(format!(
            "successor log {} would exceed {MAX_SUCCESSOR_LOG_BYTES} bytes; archive it beside the vault and retry",
            path.display()
        ));
    }
    // A log that does not end in a complete record (a crash in the middle of an earlier append, a disk-full cut, a hand edit) must not be
    // appended to: `O_APPEND` would glue this record onto the fragment, one unparseable line would swallow it, and the successor opening
    // it carries (the whole point of the log, N-1) would be lost without a sound. Refuse, before anything is persisted or sent.
    if meta.len() > 0 {
        verify_successor_log_intact(vault_path)?;
    }
    f.write_all(&line)
        .map_err(|e| format!("write successor log {}: {e}", path.display()))?;
    f.sync_all()
        .map_err(|e| format!("fsync successor log {}: {e}", path.display()))?;
    if existed {
        return Ok(None);
    }
    match sync_dir(parent) {
        Ok(()) => Ok(None),
        Err(e) => Ok(Some(format!(
            "successor log {} created, but parent directory fsync failed ({e})",
            path.display()
        ))),
    }
}

/// Fail-closed integrity check of `<vault>.successors.jsonl` before it is appended to (and by every mutating `mm-vault sync`): the file
/// must be a regular file, end in a newline (no truncated last line) and hold only valid [`SuccessorLogEntry`] lines. A missing or empty
/// log is fine. The message is the operator's: it names the file, what is wrong and what to do; it never prints the line's content.
pub fn verify_successor_log_intact(vault_path: &Path) -> Result<(), String> {
    const REMEDY: &str = "Nothing was persisted or sent. The log holds the successor opening of every vault transaction, so it must not be \
        appended to or ignored: inspect the file beside the vault, restore it from a backup (or, if it is only a torn last line you have \
        confirmed is not a transaction that landed, repair it by hand and keep a copy), then retry";
    let path = successor_log_path(vault_path);

    #[cfg(unix)]
    let fallback_lmeta = if UNIX_O_NOFOLLOW == 0 {
        let lmeta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("stat {}: {e}", path.display())),
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!("{}: refusing a symlink or non-regular successor log", path.display()));
        }
        Some(lmeta)
    } else {
        None
    };

    #[cfg(not(unix))]
    {
        let lmeta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("stat {}: {e}", path.display())),
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!("{}: refusing a symlink or non-regular successor log", path.display()));
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    if UNIX_O_NOFOLLOW != 0 {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(UNIX_O_NOFOLLOW | UNIX_O_NONBLOCK);
    }
    let file = match opts.open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            if std::fs::symlink_metadata(&path)
                .is_ok_and(|m| m.file_type().is_symlink() || !m.is_file())
            {
                return Err(format!("{}: refusing a symlink or non-regular successor log", path.display()));
            }
            return Err(format!("open {}: {e}", path.display()));
        }
    };
    let meta = file
        .metadata()
        .map_err(|e| format!("stat {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{}: refusing a symlink or non-regular successor log", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        if let Some(lmeta) = fallback_lmeta {
            if meta.dev() != lmeta.dev() || meta.ino() != lmeta.ino() {
                return Err(format!(
                    "{}: successor log changed concurrently while opening (refusing TOCTOU race)",
                    path.display()
                ));
            }
        }
        if meta.nlink() != 1 {
            return Err(format!(
                "{}: refusing hardlinked successor log (nlink={}, expected 1)",
                path.display(),
                meta.nlink()
            ));
        }
        let euid = current_euid();
        if meta.uid() != euid {
            return Err(format!(
                "{}: successor log owner uid {} does not match current euid {euid}",
                path.display(),
                meta.uid()
            ));
        }
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "{}: successor log permissions {:04o} are too permissive (expected 0600; no group/other access)",
                path.display(),
                mode
            ));
        }
    }
    if meta.len() > MAX_SUCCESSOR_LOG_BYTES {
        return Err(format!(
            "successor log {} is {} bytes, above the {MAX_SUCCESSOR_LOG_BYTES} byte limit; archive it beside the vault and retry",
            path.display(),
            meta.len()
        ));
    }
    let mut bytes = Vec::new();
    let cap = MAX_SUCCESSOR_LOG_BYTES.saturating_add(1);
    file.take(cap)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read {}: {e}", path.display()))?;
    if bytes.len() as u64 > MAX_SUCCESSOR_LOG_BYTES {
        return Err(format!(
            "successor log {} exceeds the {MAX_SUCCESSOR_LOG_BYTES} byte limit; archive it beside the vault and retry",
            path.display()
        ));
    }
    if bytes.is_empty() {
        return Ok(());
    }
    if bytes.last() != Some(&b'\n') {
        return Err(format!(
            "successor log {} is damaged: its last line is truncated (it does not end with a newline: a crash in the middle of a write, or an \
             edit). {REMEDY}",
            path.display()
        ));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|e| format!("successor log {} is damaged: not UTF-8 ({e}). {REMEDY}", path.display()))?;
    for (i, line) in text.split('\n').enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if let Err(e) = serde_json::from_str::<SuccessorLogEntry>(line) {
            return Err(format!(
                "successor log {} is damaged: line {} is not a valid successor record ({e}). {REMEDY}",
                path.display(),
                i + 1
            ));
        }
    }
    Ok(())
}

/// Read every line of the successor log (for tests and operator tooling). Missing file = empty.
pub fn read_successor_log(vault_path: &Path) -> Result<Vec<SuccessorLogEntry>, String> {
    let path = successor_log_path(vault_path);
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    let text = String::from_utf8(bytes).map_err(|e| format!("{}: not UTF-8: {e}", path.display()))?;
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<SuccessorLogEntry>(l).map_err(|e| format!("{}: {e}", path.display())))
        .collect()
}

/// Persistent state of one Parano1d `period_budget_wallet` (`mm_vault`) shard.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MmVaultState {
    pub schema: String,
    pub vault_id: String,
    pub params: MmVaultConfig,
    pub initial_opening_hex: String,
    pub initial_root_address: String,
    pub current_opening_hex: String,
    pub current_root_address: String,
    #[serde(default)]
    pub current_slot: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_creation_id: Option<u64>,
    pub current_balance_micronoid: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub closed: bool,
    pub accounting: VaultAccountingState,
    /// Opening checkpoint immediately preceding `history[0]` once oldest finalized transitions
    /// have been pruned to keep the persisted shard file bounded under 4 MiB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_base_opening_hex: Option<String>,
    /// Number of oldest finalized transitions checkpoint-pruned into `history_base_opening_hex`.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub history_pruned_count: u64,
    #[serde(default)]
    pub history: Vec<VaultTransitionRecord>,
    #[serde(default)]
    pub pending_tx: Option<PendingVaultSend>,
    /// Crash-durable record of the most recently cleared expired `pending_tx` (set on
    /// `cleared_expired_pending_tx`, cleared when a new `pending_tx` is persisted or confirmed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cleared_pending_txid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cleared_pending_kind: Option<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[cfg(unix)]
fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: POSIX `geteuid()` has no preconditions, never fails, and returns `uid_t` (`u32`).
    unsafe { geteuid() }
}

fn open_new_vault_file_0600(path: &Path) -> Result<std::fs::File, std::io::Error> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
        if UNIX_O_NOFOLLOW != 0 {
            opts.custom_flags(UNIX_O_NOFOLLOW);
        }
    }
    opts.open(path)
}

fn unique_vault_tmp_path(path: &Path) -> Result<PathBuf, String> {
    let mut nonce = [0u8; 8];
    getrandom::getrandom(&mut nonce).map_err(|e| format!("random temp suffix: {e}"))?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{}: invalid target filename", path.display()))?;
    Ok(parent_dir(path).join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        hex::encode(nonce)
    )))
}

/// Hardened read for vault state files (L2 + H-7):
/// - On Unix with `UNIX_O_NOFOLLOW != 0`, opens directly with `O_NOFOLLOW | O_NONBLOCK` and
///   validates via `file.metadata()` (`fstat`) without a racy pre-open `lstat` inode comparison so
///   concurrent readers (`status` / `inspect_shard_pool`) never false-fail during atomic `save()`
///   renames.
/// - Rejects symlinks, FIFOs, and non-regular files, hardlinked files (`nlink != 1`), foreign
///   owners (`uid != geteuid()` on Unix), and ANY group/other access bits (`mode & 0o077 != 0`,
///   blocking `0644`/`0640` leaks of broadcastable `pending_tx.intent_hex`).
/// - Enforces strict `max_bytes` cap into a `Zeroizing<Vec<u8>>` buffer.
fn read_hardened_vault_file(path: &Path, max_bytes: usize) -> Result<Zeroizing<Vec<u8>>, String> {
    #[cfg(unix)]
    let fallback_lmeta = if UNIX_O_NOFOLLOW == 0 {
        let lmeta =
            std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!(
                "{}: refusing symlink or non-regular vault state file",
                path.display()
            ));
        }
        Some(lmeta)
    } else {
        None
    };

    #[cfg(not(unix))]
    {
        let lmeta =
            std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!(
                "{}: refusing symlink or non-regular vault state file",
                path.display()
            ));
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    if UNIX_O_NOFOLLOW != 0 {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(UNIX_O_NOFOLLOW | UNIX_O_NONBLOCK);
    }
    let file = opts.open(path).map_err(|e| {
        if std::fs::symlink_metadata(path)
            .is_ok_and(|m| m.file_type().is_symlink() || !m.is_file())
        {
            format!(
                "{}: refusing symlink or non-regular vault state file",
                path.display()
            )
        } else {
            format!("{}: {e}", path.display())
        }
    })?;
    let fmeta = file
        .metadata()
        .map_err(|e| format!("{}: stat opened file: {e}", path.display()))?;
    if !fmeta.is_file() {
        return Err(format!(
            "{}: opened target is not a regular file",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        if let Some(lmeta) = fallback_lmeta {
            if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
                return Err(format!(
                    "{}: vault state file changed concurrently while opening (refusing TOCTOU race)",
                    path.display()
                ));
            }
        }
        // Allow nlink == 0 when a concurrent atomic save() rename unlinks this inode between
        // open() and fstat(); strictly refuse hardlinked files (nlink > 1).
        if fmeta.nlink() > 1 {
            return Err(format!(
                "{}: refusing hardlinked vault state file (nlink={}, expected 1)",
                path.display(),
                fmeta.nlink()
            ));
        }
        let euid = current_euid();
        if fmeta.uid() != euid {
            return Err(format!(
                "{}: vault state file owner uid {} does not match current euid {euid}",
                path.display(),
                fmeta.uid()
            ));
        }
        let mode = fmeta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "{}: vault state file permissions {:04o} are too permissive (expected 0600; no group/other access)",
                path.display(),
                mode
            ));
        }
    }

    if fmeta.len() > max_bytes as u64 {
        return Err(format!(
            "{}: vault state file size {} bytes exceeds limit of {max_bytes} bytes",
            path.display(),
            fmeta.len()
        ));
    }
    let mut buf = Zeroizing::new(Vec::new());
    let cap = (max_bytes as u64).saturating_add(1);
    file.take(cap)
        .read_to_end(&mut buf)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if buf.len() > max_bytes {
        return Err(format!(
            "{}: vault state file exceeds limit of {max_bytes} bytes",
            path.display()
        ));
    }
    Ok(buf)
}

/// Atomically replace `path` with `bytes` (`0600` + `O_NOFOLLOW` + `fsync` + `rename`).
///
/// Pre-rename failures fail closed and remove the temp file. Once `rename` has committed the
/// `fsync`'d file on disk, a post-rename `sync_dir` failure returns `Ok(Some(warning))` instead
/// of `Err` so callers persisting `pending_tx` are never misled into thinking the file was NOT
/// written (L3).
fn atomic_write_vault_0600(path: &Path, bytes: &[u8]) -> Result<Option<String>, String> {
    let parent = parent_dir(path);
    let pmeta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("parent directory {}: {e}", parent.display()))?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "parent directory {} is not a regular directory (refusing symlink or non-directory)",
            parent.display()
        ));
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "{}: refusing to overwrite symlink or non-regular file",
                    path.display()
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt as _;
                let euid = current_euid();
                if meta.uid() != euid {
                    return Err(format!(
                        "{}: refusing to overwrite vault state file owned by uid {} (current euid {euid})",
                        path.display(),
                        meta.uid()
                    ));
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("stat {}: {e}", path.display())),
    }

    let tmp = unique_vault_tmp_path(path)?;
    let write_res = (|| -> Result<(), String> {
        let mut f = open_new_vault_file_0600(&tmp)
            .map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .map_err(|e| format!("write temp {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("fsync temp {}: {e}", tmp.display()))?;
        Ok(())
    })();
    if let Err(e) = write_res.and_then(|()| {
        std::fs::rename(&tmp, path)
            .map_err(|e| format!("rename {} -> {}: {e}", tmp.display(), path.display()))
    }) {
        let cleanup_note = match std::fs::remove_file(&tmp) {
            Ok(()) => String::new(),
            Err(rm) if rm.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(rm) => format!("; temp {} could not be removed ({rm})", tmp.display()),
        };
        return Err(format!("{e}{cleanup_note}"));
    }

    match sync_dir(parent) {
        Ok(()) => Ok(None),
        Err(e) => Ok(Some(format!(
            "vault state committed via atomic rename to {}, but parent directory fsync failed ({e})",
            path.display()
        ))),
    }
}

/// Atomically create a NEW vault state file at `path` (`0600` + `O_NOFOLLOW`, never overwrites).
/// Handles post-commit `sync_dir` failures as a warning (`Ok(Some(warning))`) rather than falsely
/// reporting that creation failed (L3).
fn atomic_write_new_vault_0600(path: &Path, bytes: &[u8]) -> Result<Option<String>, String> {
    let parent = parent_dir(path);
    let pmeta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("parent directory {}: {e}", parent.display()))?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "parent directory {} is not a regular directory (refusing symlink or non-directory)",
            parent.display()
        ));
    }
    match std::fs::symlink_metadata(path) {
        Ok(_) => {
            return Err(format!(
                "{} already exists; refusing to overwrite",
                path.display()
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("stat {}: {e}", path.display())),
    }
    let tmp = unique_vault_tmp_path(path)?;
    let left_over = |what: &str| -> String {
        match std::fs::remove_file(&tmp) {
            Ok(()) => String::new(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => format!(
                "; {what} {} could not be removed ({e}): remove it by hand",
                tmp.display()
            ),
        }
    };
    let write_res = (|| -> Result<(), String> {
        let mut f = open_new_vault_file_0600(&tmp)
            .map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .map_err(|e| format!("write temp {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("fsync temp {}: {e}", tmp.display()))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        return Err(format!("{e}{}", left_over("temporary file")));
    }
    let linked = std::fs::hard_link(&tmp, path);
    let removal = left_over("temporary name");
    match linked {
        Ok(()) => {
            if !removal.is_empty() {
                return Err(format!("{} was written{removal}", path.display()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(format!(
                "{} already exists; refusing to overwrite{removal}",
                path.display()
            ));
        }
        Err(_) => {
            if !removal.is_empty() {
                return Err(format!("{} was not written{removal}", path.display()));
            }
            let mut f = open_new_vault_file_0600(path).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    format!("{} already exists; refusing to overwrite", path.display())
                } else {
                    format!("create {}: {e}", path.display())
                }
            })?;
            if let Err(e) = f
                .write_all(bytes)
                .map_err(|e| format!("write {}: {e}", path.display()))
                .and_then(|()| {
                    f.sync_all()
                        .map_err(|e| format!("fsync {}: {e}", path.display()))
                })
            {
                drop(f);
                let unlink_note = match std::fs::remove_file(path) {
                    Ok(()) => String::new(),
                    Err(rm) if rm.kind() == std::io::ErrorKind::NotFound => String::new(),
                    Err(rm) => {
                        format!("; partial file {} could not be removed ({rm})", path.display())
                    }
                };
                return Err(format!("{e}{unlink_note}"));
            }
        }
    }
    match sync_dir(parent) {
        Ok(()) => Ok(None),
        Err(e) => Ok(Some(format!(
            "new vault state committed to {}, but parent directory fsync failed ({e})",
            path.display()
        ))),
    }
}

/// Hardened exclusive advisory lock on `<vault_path>.lock` (L1).
///
/// Opens `<vault_path>.lock` with `O_NOFOLLOW` and mode `0o600`, acquires an exclusive OS file
/// lock (`File::try_lock`), and verifies `fstat(fd)` matches `lstat(lock_path)` (`dev`, `ino`,
/// `nlink == 1`, non-symlink regular file, `uid == geteuid()`, `(mode & 0o077) == 0`) so
/// unlinking or replacing `<vault_path>.lock` cannot create a split-brain second lock.
#[derive(Debug)]
pub struct VaultLock {
    file: std::fs::File,
    path: PathBuf,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

fn verify_lock_identity(
    file: &std::fs::File,
    lock_path: &Path,
) -> Result<(u64, u64), String> {
    let fmeta = file
        .metadata()
        .map_err(|e| format!("fstat lock file {}: {e}", lock_path.display()))?;
    if !fmeta.is_file() {
        return Err(format!(
            "lock file {} is not a regular file",
            lock_path.display()
        ));
    }
    let lmeta = std::fs::symlink_metadata(lock_path).map_err(|e| {
        format!(
            "lock file {} was unlinked or became inaccessible while locked ({e}); refusing split-brain lock",
            lock_path.display()
        )
    })?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(format!(
            "lock file {} is a symlink or non-regular file; refusing split-brain lock",
            lock_path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(format!(
                "lock file {} was replaced while locked (fd dev/ino ({},{}) != path ({},{})); refusing split-brain lock",
                lock_path.display(),
                fmeta.dev(),
                fmeta.ino(),
                lmeta.dev(),
                lmeta.ino()
            ));
        }
        if fmeta.nlink() != 1 {
            return Err(format!(
                "lock file {} has unexpected hardlink count nlink={} (expected 1); refusing lock",
                lock_path.display(),
                fmeta.nlink()
            ));
        }
        let euid = current_euid();
        if fmeta.uid() != euid {
            return Err(format!(
                "lock file {} owner uid {} does not match current euid {euid}",
                lock_path.display(),
                fmeta.uid()
            ));
        }
        let mode = fmeta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "lock file {} permissions {:04o} are too permissive (expected 0600; no group/other access)",
                lock_path.display(),
                mode
            ));
        }
        Ok((fmeta.dev(), fmeta.ino()))
    }
    #[cfg(not(unix))]
    {
        Ok((0, 0))
    }
}

impl VaultLock {
    /// Path to the `<vault_path>.lock` file held by this guard.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Re-verify that the locked file descriptor is still bound to the exact same on-disk
    /// `<vault_path>.lock` inode (`dev`+`ino`, `nlink == 1`, non-symlink, `0600`, `uid == euid`).
    pub fn verify_still_bound(&self) -> Result<(), String> {
        let (_dev, _ino) = verify_lock_identity(&self.file, &self.path)?;
        #[cfg(unix)]
        if _dev != self.dev || _ino != self.ino {
            return Err(format!(
                "lock file {} inode changed since acquisition; refusing split-brain write",
                self.path.display()
            ));
        }
        Ok(())
    }
}

/// Acquire a hardened exclusive `.lock` file beside `vault_path` (`O_NOFOLLOW`, `0o600`,
/// exclusive `flock`, and post-lock `fstat`/`lstat` inode/link/uid/mode binding).
pub fn lock_vault_file(vault_path: &Path, wait: Duration) -> Result<VaultLock, String> {
    let mut s = vault_path.as_os_str().to_os_string();
    s.push(".lock");
    let lock_path = PathBuf::from(s);

    let parent = parent_dir(&lock_path);
    let pmeta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("parent directory {}: {e}", parent.display()))?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "parent directory {} is not a regular directory (refusing symlink or non-directory)",
            parent.display()
        ));
    }

    match std::fs::symlink_metadata(&lock_path) {
        Ok(lmeta) => {
            if lmeta.file_type().is_symlink() || !lmeta.is_file() {
                return Err(format!(
                    "lock file {} is a symlink or non-regular file; refusing lock",
                    lock_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("stat lock file {}: {e}", lock_path.display())),
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
        if UNIX_O_NOFOLLOW != 0 {
            opts.custom_flags(UNIX_O_NOFOLLOW);
        }
    }
    let file = opts
        .open(&lock_path)
        .map_err(|e| format!("open lock file {}: {e}", lock_path.display()))?;

    let start = std::time::Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => {
                let (_dev, _ino) = verify_lock_identity(&file, &lock_path)?;
                return Ok(VaultLock {
                    file,
                    path: lock_path,
                    #[cfg(unix)]
                    dev: _dev,
                    #[cfg(unix)]
                    ino: _ino,
                });
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                if start.elapsed() >= wait {
                    return Err(format!(
                        "{} is in use by another swap-cli command (lock file {}); wait for it to finish, then run this again",
                        vault_path.display(),
                        lock_path.display()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(std::fs::TryLockError::Error(e)) => {
                return Err(format!("lock file {}: {e}", lock_path.display()));
            }
        }
    }
}

fn validate_vault_id(vault_id: &str) -> Result<(), String> {
    if vault_id.is_empty() || vault_id.trim() != vault_id {
        return Err("vault_id must be non-empty without leading/trailing whitespace".to_string());
    }
    if vault_id.len() > MAX_VAULT_ID_LEN {
        return Err(format!(
            "vault_id length {} exceeds maximum {MAX_VAULT_ID_LEN}",
            vault_id.len()
        ));
    }
    if !vault_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!(
            "vault_id {vault_id:?} contains disallowed characters (allowed: A-Z, a-z, 0-9, '-', '_', '.')"
        ));
    }
    Ok(())
}

/// Decode and strictly validate a canonical 699-byte MM vault `ObjectOpening` hex string.
pub fn decode_mm_vault_opening(label: &str, opening_hex: &str) -> Result<ObjectOpening, String> {
    validate_canonical_lower_fixed_hex(label, opening_hex, MM_VAULT_OPENING_BYTES)?;
    let bytes = hex::decode(opening_hex).map_err(|e| format!("{label}: hex decode failed: {e}"))?;
    let opening = ObjectOpening::from_bytes(&bytes)
        .map_err(|e| format!("{label}: invalid ObjectOpening bytes: {e}"))?;
    check_mm_vault_opening(&opening).map_err(|e| format!("{label}: {e}"))?;
    Ok(opening)
}

/// Ensure two openings belong to the exact same `period_budget_wallet` contract (identical
/// immutable program, authorities, recipients, deadline, and rules; only persistent state differs).
fn ensure_same_vault_contract(
    label: &str,
    initial: &ObjectOpening,
    candidate: &ObjectOpening,
) -> Result<(), String> {
    if candidate.program != initial.program
        || candidate.claim_authority != initial.claim_authority
        || candidate.recovery_authority != initial.recovery_authority
        || candidate.claim_recipient != initial.claim_recipient
        || candidate.recovery_recipient != initial.recovery_recipient
        || candidate.deadline != initial.deadline
        || candidate.rules != initial.rules
    {
        return Err(format!(
            "{label}: opening does not match initial vault program/policy/authorities"
        ));
    }
    Ok(())
}

impl MmVaultState {
    /// Compile a fresh `period_budget_wallet` opening and construct an initial validated state.
    pub fn new(vault_id: String, params: MmVaultConfig) -> Result<Self, String> {
        validate_vault_id(&vault_id)?;
        let mm_params = params.validate()?;
        let compiled = build_mm_vault(&mm_params)
            .map_err(|e| format!("failed to compile mm_vault opening: {e}"))?;
        let opening_hex = compiled.opening_hex();
        let root_address = compiled.root_address().to_bech32();
        let [_remaining_budget, initial_boundary] = compiled.state_counters();

        let state = Self {
            schema: MM_VAULT_STATE_SCHEMA.to_string(),
            vault_id,
            params,
            initial_opening_hex: opening_hex.clone(),
            initial_root_address: root_address.clone(),
            current_opening_hex: opening_hex,
            current_root_address: root_address,
            current_slot: None,
            current_creation_id: None,
            current_balance_micronoid: 0,
            closed: false,
            accounting: VaultAccountingState {
                next_boundary_height: initial_boundary,
                spent_in_period_micronoid: 0,
                vault_balance_micronoid: 0,
                last_noid_tip: 0,
            },
            history_base_opening_hex: None,
            history_pruned_count: 0,
            history: Vec::new(),
            pending_tx: None,
            last_cleared_pending_txid: None,
            last_cleared_pending_kind: None,
        };
        state.validate()?;
        Ok(state)
    }

    /// Total number of finalized transitions recorded across the shard's lifetime
    /// (`history_pruned_count + history.len()`).
    pub fn total_history_len(&self) -> u64 {
        self.history_pruned_count
            .saturating_add(self.history.len() as u64)
    }

    /// Prune oldest finalized `FundHtlc` transitions when `history.len() > max_retained`,
    /// advancing `history_base_opening_hex` to the last pruned transition's `successor_opening_hex`
    /// and incrementing `history_pruned_count`. Never prunes a terminal `Recover` record.
    pub fn prune_history_to(&mut self, max_retained: usize) -> Result<usize, String> {
        let min_keep = usize::from(self.closed);
        let target = max_retained.max(min_keep);
        if self.history.len() <= target {
            return Ok(0);
        }
        let mut prune_count = self.history.len() - target;
        while prune_count > 0 && self.history[prune_count - 1].kind == VaultTxKind::Recover {
            prune_count -= 1;
        }
        if prune_count == 0 {
            return Ok(0);
        }
        let checkpoint_hex = self.history[prune_count - 1]
            .successor_opening_hex
            .clone()
            .ok_or_else(|| {
                "cannot prune fund_htlc transition missing successor_opening_hex".to_string()
            })?;
        let initial = self.initial_opening()?;
        let checkpoint = decode_mm_vault_opening("history_base_opening_hex", &checkpoint_hex)?;
        ensure_same_vault_contract("history_base_opening_hex", &initial, &checkpoint)?;
        self.history.drain(0..prune_count);
        self.history_base_opening_hex = Some(checkpoint_hex);
        self.history_pruned_count = self
            .history_pruned_count
            .checked_add(prune_count as u64)
            .ok_or_else(|| "history_pruned_count overflow".to_string())?;
        Ok(prune_count)
    }

    /// Append a finalized transition and checkpoint-prune oldest entries beyond
    /// `MAX_RETAINED_HISTORY` so long-lived shards never cross `MAX_VAULT_STATE_FILE_BYTES`.
    pub fn push_history_transition(
        &mut self,
        rec: VaultTransitionRecord,
    ) -> Result<usize, String> {
        self.history.push(rec);
        self.prune_history_to(MAX_RETAINED_HISTORY)
    }

    /// Fail-closed validation of every field, opening, root address, accounting counter,
    /// tip bounds, checkpointed history transition replay, and full cryptographic
    /// `verify_mm_vault_call` (GKR authorization proof + `check_call`) verification of any
    /// `pending_tx.intent_hex`.
    pub fn validate(&self) -> Result<MmVaultParams, String> {
        if self.schema != MM_VAULT_STATE_SCHEMA {
            return Err(format!(
                "unsupported mm_vault state schema {:?} (expected {:?})",
                self.schema, MM_VAULT_STATE_SCHEMA
            ));
        }
        validate_vault_id(&self.vault_id)?;

        let mm_params = self.params.validate()?;
        let compiled = build_mm_vault(&mm_params)
            .map_err(|e| format!("mm_vault params failed compilation: {e}"))?;

        let initial_opening =
            decode_mm_vault_opening("initial_opening_hex", &self.initial_opening_hex)?;
        if &initial_opening != compiled.opening() {
            return Err(
                "initial_opening_hex does not match compiled opening for params".to_string(),
            );
        }
        let [_initial_rem, initial_boundary] = state_counters(&initial_opening);
        let expected_initial_root = initial_opening.root().to_bech32();
        if self.initial_root_address != expected_initial_root {
            return Err(format!(
                "initial_root_address {:?} does not match initial opening root {:?}",
                self.initial_root_address, expected_initial_root
            ));
        }

        let current_opening =
            decode_mm_vault_opening("current_opening_hex", &self.current_opening_hex)?;
        ensure_same_vault_contract("current_opening_hex", &initial_opening, &current_opening)?;
        let expected_current_root = current_opening.root().to_bech32();
        if self.current_root_address != expected_current_root {
            return Err(format!(
                "current_root_address {:?} does not match current opening root {:?}",
                self.current_root_address, expected_current_root
            ));
        }

        if let Some(slot) = self.current_slot {
            u32::try_from(slot)
                .map_err(|_| format!("current_slot {slot} exceeds u32 Parano1d slot index range"))?;
        }
        if self.current_balance_micronoid > 0 && self.current_slot.is_none() {
            return Err(format!(
                "current_balance_micronoid ({}) > 0 requires current_slot to be set",
                self.current_balance_micronoid
            ));
        }
        // M2: Reject saturated/absurd `last_noid_tip` values so `+ 1` / `+ 18` arithmetic cannot overflow or brick the shard.
        if self.accounting.last_noid_tip >= MAX_VALID_NOID_TIP {
            return Err(format!(
                "accounting.last_noid_tip ({}) exceeds maximum valid tip ({})",
                self.accounting.last_noid_tip,
                MAX_VALID_NOID_TIP - 1
            ));
        }

        let [remaining_budget, next_boundary] = state_counters(&current_opening);
        let expected_spent = mm_params
            .budget_micronoid
            .checked_sub(remaining_budget)
            .ok_or_else(|| {
                format!(
                    "decoded remaining_budget {remaining_budget} exceeds budget_micronoid {}",
                    mm_params.budget_micronoid
                )
            })?;
        if self.accounting.next_boundary_height != next_boundary {
            return Err(format!(
                "accounting.next_boundary_height ({}) does not match current_opening state counter ({next_boundary})",
                self.accounting.next_boundary_height
            ));
        }
        if self.accounting.spent_in_period_micronoid != expected_spent {
            return Err(format!(
                "accounting.spent_in_period_micronoid ({}) does not match current_opening spent ({expected_spent}, remaining_budget={remaining_budget})",
                self.accounting.spent_in_period_micronoid
            ));
        }
        if self.accounting.vault_balance_micronoid != self.current_balance_micronoid {
            return Err(format!(
                "accounting.vault_balance_micronoid ({}) does not match current_balance_micronoid ({})",
                self.accounting.vault_balance_micronoid, self.current_balance_micronoid
            ));
        }

        if self.closed && self.current_balance_micronoid != 0 {
            return Err(format!(
                "closed vault must have current_balance_micronoid == 0 (got {})",
                self.current_balance_micronoid
            ));
        }

        // M1 + L5: Validate optional pruned-history checkpoint (`history_base_opening_hex`) and
        // replay the exact `[remaining_budget, next_boundary]` transition rule across retained `history`.
        let mut sim_opening = match (&self.history_base_opening_hex, self.history_pruned_count) {
            (None, 0) => initial_opening.clone(),
            (Some(_), 0) => {
                return Err(
                    "history_base_opening_hex is set but history_pruned_count == 0".to_string(),
                );
            }
            (None, n) => {
                return Err(format!(
                    "history_pruned_count is {n} but history_base_opening_hex is missing"
                ));
            }
            (Some(base_hex), _) => {
                let base_opening =
                    decode_mm_vault_opening("history_base_opening_hex", base_hex)?;
                ensure_same_vault_contract(
                    "history_base_opening_hex",
                    &initial_opening,
                    &base_opening,
                )?;
                let [base_rem, base_boundary] = state_counters(&base_opening);
                if base_rem > mm_params.budget_micronoid {
                    return Err(format!(
                        "history_base_opening_hex remaining_budget {base_rem} exceeds budget_micronoid {}",
                        mm_params.budget_micronoid
                    ));
                }
                if base_boundary < initial_boundary {
                    return Err(format!(
                        "history_base_opening_hex next_boundary {base_boundary} precedes initial boundary {initial_boundary}"
                    ));
                }
                base_opening
            }
        };
        let mut seen_txids = HashSet::with_capacity(self.history.len());
        let mut saw_recover = false;
        for (idx, rec) in self.history.iter().enumerate() {
            if saw_recover && rec.kind != VaultTxKind::Recover {
                return Err(format!(
                    "history[{idx}]: found non-recover transition after terminal recover record"
                ));
            }
            validate_canonical_lower_fixed_hex(&format!("history[{idx}].txid"), &rec.txid, 32)?;
            if !seen_txids.insert(rec.txid.as_str()) {
                return Err(format!("history[{idx}]: duplicate txid {}", rec.txid));
            }
            let recip_addr = Address::parse(&rec.payout_recipient).map_err(|e| {
                format!(
                    "history[{idx}].payout_recipient {:?}: invalid address: {e}",
                    rec.payout_recipient
                )
            })?;
            if rec.payout_micronoid == 0 || rec.fee_micronoid == 0 {
                return Err(format!(
                    "history[{idx}]: payout_micronoid and fee_micronoid must be > 0"
                ));
            }
            match rec.kind {
                VaultTxKind::FundHtlc => {
                    if rec.call_height < mm_params.start_height
                        || rec.call_height >= mm_params.recover_at
                    {
                        return Err(format!(
                            "history[{idx}]: fund_htlc call_height {} outside active window [{}..{})",
                            rec.call_height, mm_params.start_height, mm_params.recover_at
                        ));
                    }
                    if rec.payout_micronoid > mm_params.max_payout_micronoid {
                        return Err(format!(
                            "history[{idx}]: payout_micronoid {} exceeds max_payout_micronoid {}",
                            rec.payout_micronoid, mm_params.max_payout_micronoid
                        ));
                    }
                    if rec.fee_micronoid < MIN_CONTINUING_PAYMENT_FEE_BASE
                        || rec.fee_micronoid > mm_params.max_fee_micronoid
                    {
                        return Err(format!(
                            "history[{idx}]: fee_micronoid {} outside [{MIN_CONTINUING_PAYMENT_FEE_BASE}..={}]",
                            rec.fee_micronoid, mm_params.max_fee_micronoid
                        ));
                    }
                    if let Some(fixed) = mm_params.payout_recipient {
                        if recip_addr != fixed {
                            return Err(format!(
                                "history[{idx}]: payout_recipient {} does not match fixed vault payout_recipient {}",
                                recip_addr.to_bech32(),
                                fixed.to_bech32()
                            ));
                        }
                    }

                    let succ_hex = rec.successor_opening_hex.as_deref().ok_or_else(|| {
                        format!("history[{idx}]: fund_htlc missing successor_opening_hex")
                    })?;
                    let succ_root = rec.successor_root.as_deref().ok_or_else(|| {
                        format!("history[{idx}]: fund_htlc missing successor_root")
                    })?;
                    let succ = decode_mm_vault_opening(
                        &format!("history[{idx}].successor_opening_hex"),
                        succ_hex,
                    )?;
                    ensure_same_vault_contract(
                        &format!("history[{idx}].successor_opening_hex"),
                        &initial_opening,
                        &succ,
                    )?;
                    let derived_root = succ.root().to_bech32();
                    if succ_root != derived_root {
                        return Err(format!(
                            "history[{idx}].successor_root {succ_root:?} does not match decoded opening root {derived_root:?}"
                        ));
                    }

                    let [cur_rem, cur_boundary] = state_counters(&sim_opening);
                    let (base_rem, expected_next_boundary) = if rec.call_height >= cur_boundary {
                        let nb = rec
                            .call_height
                            .checked_add(mm_params.period_blocks)
                            .ok_or_else(|| {
                                format!("history[{idx}]: next_boundary overflow")
                            })?;
                        (mm_params.budget_micronoid, nb)
                    } else {
                        (cur_rem, cur_boundary)
                    };
                    let debit = rec
                        .payout_micronoid
                        .checked_add(rec.fee_micronoid)
                        .ok_or_else(|| format!("history[{idx}]: payout + fee overflow"))?;
                    let expected_rem = base_rem.checked_sub(debit).ok_or_else(|| {
                        format!(
                            "history[{idx}]: debit {debit} exceeds remaining budget {base_rem} at height {}",
                            rec.call_height
                        )
                    })?;
                    let expected_succ =
                        sim_opening.successor(pack_state([expected_rem, expected_next_boundary]));
                    if succ != expected_succ {
                        return Err(format!(
                            "history[{idx}]: successor_opening_hex state {:?} does not match replayed transition [{expected_rem}, {expected_next_boundary}]",
                            state_counters(&succ)
                        ));
                    }
                    sim_opening = succ;
                }
                VaultTxKind::Recover => {
                    if rec.successor_opening_hex.is_some() || rec.successor_root.is_some() {
                        return Err(format!(
                            "history[{idx}]: terminal recover record must not carry successor opening/root"
                        ));
                    }
                    if rec.call_height < mm_params.recover_at {
                        return Err(format!(
                            "history[{idx}]: recover call_height {} precedes recover_at {}",
                            rec.call_height, mm_params.recover_at
                        ));
                    }
                    if rec.fee_micronoid < MIN_CLOSE_FEE
                        || rec.fee_micronoid > mm_params.max_fee_micronoid
                    {
                        return Err(format!(
                            "history[{idx}]: recover fee_micronoid {} outside [{MIN_CLOSE_FEE}..={}]",
                            rec.fee_micronoid, mm_params.max_fee_micronoid
                        ));
                    }
                    if recip_addr != mm_params.recovery_key {
                        return Err(format!(
                            "history[{idx}]: recover payout_recipient {} does not match recovery_key {}",
                            recip_addr.to_bech32(),
                            mm_params.recovery_key.to_bech32()
                        ));
                    }
                    saw_recover = true;
                }
            }
        }
        if saw_recover && !self.closed && self.current_balance_micronoid <= MIN_CLOSE_FEE {
            return Err(
                "history contains terminal recover record with closed == false, but no spendable (> MIN_CLOSE_FEE) balance remains"
                    .to_string(),
            );
        }
        if self.closed && !saw_recover {
            return Err("closed == true requires a terminal recover record in history".to_string());
        }
        if sim_opening != current_opening {
            return Err(
                "current_opening_hex does not match replayed state opening from history base + history"
                    .to_string(),
            );
        }

        if let Some(pending) = &self.pending_tx {
            if self.closed {
                return Err("closed vault must not carry a pending_tx".to_string());
            }
            validate_canonical_lower_fixed_hex("pending_tx.txid", &pending.txid, 32)?;
            if seen_txids.contains(pending.txid.as_str()) {
                return Err(format!(
                    "pending_tx.txid {} already exists in history",
                    pending.txid
                ));
            }
            validate_canonical_lower_fixed_hex(
                "pending_tx.epoch_anchor",
                &pending.epoch_anchor,
                32,
            )?;
            validate_canonical_lower_bounded_hex(
                "pending_tx.intent_hex",
                &pending.intent_hex,
                MAX_PENDING_INTENT_BYTES,
            )?;
            let expected_anchor_h = params::epoch_anchor_height_for_child(pending.call_height);
            if pending.anchor_height != expected_anchor_h {
                return Err(format!(
                    "pending_tx.anchor_height ({}) does not match call_height {} (expected {expected_anchor_h})",
                    pending.anchor_height, pending.call_height
                ));
            }
            let pending_recip = Address::parse(&pending.payout_recipient).map_err(|e| {
                format!(
                    "pending_tx.payout_recipient {:?}: invalid address: {e}",
                    pending.payout_recipient
                )
            })?;
            if pending.payout_micronoid == 0 || pending.fee_micronoid == 0 {
                return Err("pending_tx payout_micronoid and fee_micronoid must be > 0".to_string());
            }

            // M2 + M-9: Enforce strict `observed_confirmed_tip` bounds with NO `last_noid_tip == 0`
            // bypass, so `observed_confirmed_tip` can never bypass 18-block finality or saturate arithmetic.
            if let Some(obs_tip) = pending.observed_confirmed_tip {
                if self.accounting.last_noid_tip == 0 {
                    return Err(
                        "pending_tx.observed_confirmed_tip cannot be set when accounting.last_noid_tip == 0"
                            .to_string(),
                    );
                }
                if obs_tip >= MAX_VALID_NOID_TIP {
                    return Err(format!(
                        "pending_tx.observed_confirmed_tip ({obs_tip}) exceeds maximum valid tip ({})",
                        MAX_VALID_NOID_TIP - 1
                    ));
                }
                if obs_tip < pending.call_height {
                    return Err(format!(
                        "pending_tx.observed_confirmed_tip ({obs_tip}) precedes pending_tx.call_height ({})",
                        pending.call_height
                    ));
                }
                if obs_tip > self.accounting.last_noid_tip {
                    return Err(format!(
                        "pending_tx.observed_confirmed_tip ({obs_tip}) exceeds accounting.last_noid_tip ({})",
                        self.accounting.last_noid_tip
                    ));
                }
            }

            // C-7: Validate canonical inclusion height + block hash pair when recorded.
            match (pending.observed_inclusion_height, &pending.observed_block_hash) {
                (None, None) => {}
                (Some(_), None) | (None, Some(_)) => {
                    return Err(
                        "pending_tx.observed_inclusion_height and pending_tx.observed_block_hash must both be set or both be absent"
                            .to_string(),
                    );
                }
                (Some(incl_h), Some(block_hash)) => {
                    if pending.observed_confirmed_tip.is_none() {
                        return Err(
                            "pending_tx.observed_inclusion_height/observed_block_hash require observed_confirmed_tip"
                                .to_string(),
                        );
                    }
                    if incl_h == 0 || incl_h >= MAX_VALID_NOID_TIP {
                        return Err(format!(
                            "pending_tx.observed_inclusion_height ({incl_h}) exceeds valid tip range (1..{})",
                            MAX_VALID_NOID_TIP - 1
                        ));
                    }
                    if incl_h < pending.anchor_height.saturating_add(1) {
                        return Err(format!(
                            "pending_tx.observed_inclusion_height ({incl_h}) cannot precede anchor_height + 1 ({})",
                            pending.anchor_height.saturating_add(1)
                        ));
                    }
                    if incl_h > self.accounting.last_noid_tip {
                        return Err(format!(
                            "pending_tx.observed_inclusion_height ({incl_h}) exceeds accounting.last_noid_tip ({})",
                            self.accounting.last_noid_tip
                        ));
                    }
                    validate_canonical_lower_fixed_hex(
                        "pending_tx.observed_block_hash",
                        block_hash,
                        32,
                    )?;
                }
            }

            if let Some(cid_str) = &pending.observed_successor_creation_id {
                if pending.observed_confirmed_tip.is_none()
                    || pending.kind != VaultTxKind::FundHtlc
                {
                    return Err(
                        "pending_tx.observed_successor_creation_id requires fund_htlc and observed_confirmed_tip"
                            .to_string(),
                    );
                }
                let parsed: u64 = cid_str.parse().map_err(|e| {
                    format!("pending_tx.observed_successor_creation_id invalid u64: {e}")
                })?;
                if parsed.to_string() != *cid_str {
                    return Err(
                        "pending_tx.observed_successor_creation_id must be canonical decimal u64"
                            .to_string(),
                    );
                }
            }

            // M3: Enforce exact height/fee/payout/recipient parity with finalized `history` records
            // so a pending tx can never pass `validate()` and then fail on finalization into `history`.
            match pending.kind {
                VaultTxKind::FundHtlc => {
                    if pending.call_height < mm_params.start_height
                        || pending.call_height >= mm_params.recover_at
                    {
                        return Err(format!(
                            "pending_tx (fund_htlc): call_height {} outside active window [{}..{})",
                            pending.call_height, mm_params.start_height, mm_params.recover_at
                        ));
                    }
                    if pending.payout_micronoid > mm_params.max_payout_micronoid {
                        return Err(format!(
                            "pending_tx (fund_htlc): payout_micronoid {} exceeds max_payout_micronoid {}",
                            pending.payout_micronoid, mm_params.max_payout_micronoid
                        ));
                    }
                    if pending.fee_micronoid < MIN_CONTINUING_PAYMENT_FEE_BASE
                        || pending.fee_micronoid > mm_params.max_fee_micronoid
                    {
                        return Err(format!(
                            "pending_tx (fund_htlc): fee_micronoid {} outside [{MIN_CONTINUING_PAYMENT_FEE_BASE}..={}]",
                            pending.fee_micronoid, mm_params.max_fee_micronoid
                        ));
                    }
                    if let Some(fixed) = mm_params.payout_recipient {
                        if pending_recip != fixed {
                            return Err(format!(
                                "pending_tx (fund_htlc): payout_recipient {} does not match fixed vault payout_recipient {}",
                                pending_recip.to_bech32(),
                                fixed.to_bech32()
                            ));
                        }
                    }
                }
                VaultTxKind::Recover => {
                    if pending.call_height < mm_params.recover_at {
                        return Err(format!(
                            "pending_tx (recover): call_height {} precedes recover_at {}",
                            pending.call_height, mm_params.recover_at
                        ));
                    }
                    if pending.fee_micronoid < MIN_CLOSE_FEE
                        || pending.fee_micronoid > mm_params.max_fee_micronoid
                    {
                        return Err(format!(
                            "pending_tx (recover): fee_micronoid {} outside [{MIN_CLOSE_FEE}..={}]",
                            pending.fee_micronoid, mm_params.max_fee_micronoid
                        ));
                    }
                    if pending_recip != mm_params.recovery_key {
                        return Err(
                            "pending_tx (recover) payout_recipient does not match recovery_key"
                                .to_string(),
                        );
                    }
                }
            }

            let intent_bytes = hex::decode(&pending.intent_hex)
                .map_err(|e| format!("pending_tx.intent_hex decode: {e}"))?;
            let intent = ObjectIntent::from_bytes(&intent_bytes)
                .map_err(|e| format!("pending_tx.intent_hex invalid ObjectIntent: {e:?}"))?;
            if intent.opening != current_opening {
                return Err(
                    "pending_tx.intent_hex opening does not match current_opening_hex".to_string(),
                );
            }
            if intent.spend.pages.len() != 1 {
                return Err(format!(
                    "pending_tx.intent_hex must contain exactly 1 TxPage (got {})",
                    intent.spend.pages.len()
                ));
            }
            let page = &intent.spend.pages[0];
            let auth_bundle =
                WalletAuthorizationBundle::from_bytes(&intent.spend.authorization_bytes).map_err(
                    |e| {
                        format!(
                            "pending_tx.intent_hex invalid WalletAuthorizationBundle: {e:?}"
                        )
                    },
                )?;
            if hex::encode(page.body.epoch_anchor) != pending.epoch_anchor {
                return Err(
                    "pending_tx.epoch_anchor does not match epoch_anchor inside intent_hex"
                        .to_string(),
                );
            }
            let computed_txid = noid_tx::hash_paged_spend(&intent.spend.pages)
                .map_err(|e| format!("pending_tx txid hash failed: {e:?}"))?;
            if hex::encode(computed_txid.0) != pending.txid {
                return Err(format!(
                    "pending_tx.txid ({}) does not match intent_hex txid ({})",
                    pending.txid,
                    hex::encode(computed_txid.0)
                ));
            }

            // Full cryptographic GKR authorization proof + consensus transition verification (H2 + M3).
            let checked =
                verify_mm_vault_call(page, &current_opening, pending.call_height, &auth_bundle)
                    .map_err(|e| format!("pending_tx.intent_hex failed verify_mm_vault_call: {e}"))?;
            let expect_terminal = pending.kind == VaultTxKind::Recover;
            if checked.terminal != expect_terminal {
                return Err(format!(
                    "pending_tx.kind ({:?}) disagrees with intent check_call terminal={}",
                    pending.kind, checked.terminal
                ));
            }
            if page.body.fee != pending.fee_micronoid {
                return Err(format!(
                    "pending_tx.fee_micronoid ({}) does not match intent fee ({})",
                    pending.fee_micronoid, page.body.fee
                ));
            }
            let live_in = &page.body.inputs[0];
            if pending.input_slot != Some(live_in.slot_index)
                || pending.input_creation_id != Some(live_in.creation_id)
                || pending.input_amount_micronoid != Some(live_in.amount)
            {
                return Err(format!(
                    "pending_tx input metadata ({:?}, {:?}, {:?}) does not match intent inputs[0] (slot={}, cid={}, amount={})",
                    pending.input_slot,
                    pending.input_creation_id,
                    pending.input_amount_micronoid,
                    live_in.slot_index,
                    live_in.creation_id,
                    live_in.amount
                ));
            }

            match pending.kind {
                VaultTxKind::FundHtlc => {
                    if checked.authority != mm_params.spending_key {
                        return Err(
                            "pending_tx (fund_htlc) check_call authority does not match spending_key"
                                .to_string(),
                        );
                    }
                    let succ_hex = pending
                        .expected_successor_opening_hex
                        .as_deref()
                        .ok_or_else(|| {
                            "pending_tx (fund_htlc) missing expected_successor_opening_hex"
                                .to_string()
                        })?;
                    let succ_root = pending
                        .expected_successor_root
                        .as_deref()
                        .ok_or_else(|| {
                            "pending_tx (fund_htlc) missing expected_successor_root".to_string()
                        })?;
                    let decoded_succ = decode_mm_vault_opening(
                        "pending_tx.expected_successor_opening_hex",
                        succ_hex,
                    )?;
                    ensure_same_vault_contract(
                        "pending_tx.expected_successor_opening_hex",
                        &initial_opening,
                        &decoded_succ,
                    )?;
                    let derived_root = decoded_succ.root().to_bech32();
                    if succ_root != derived_root {
                        return Err(format!(
                            "pending_tx.expected_successor_root {succ_root:?} does not match decoded opening root {derived_root:?}"
                        ));
                    }
                    let expected_succ = current_opening.successor(checked.next);
                    if decoded_succ != expected_succ {
                        return Err(
                            "pending_tx.expected_successor_opening_hex does not match current_opening.successor(checked.next)"
                                .to_string(),
                        );
                    }
                    let succ_out = &page.body.outputs[0];
                    if succ_out.owner != decoded_succ.root() {
                        return Err(
                            "pending_tx intent outputs[0].owner does not match expected successor root"
                                .to_string(),
                        );
                    }
                    if pending.expected_successor_slot != Some(succ_out.slot_index) {
                        return Err(format!(
                            "pending_tx.expected_successor_slot ({:?}) does not match intent outputs[0].slot_index ({})",
                            pending.expected_successor_slot, succ_out.slot_index
                        ));
                    }
                    let pay_out = &page.body.outputs[1];
                    if pay_out.owner != pending_recip {
                        return Err(format!(
                            "pending_tx.payout_recipient ({}) does not match intent outputs[1].owner ({})",
                            pending_recip.to_bech32(),
                            pay_out.owner.to_bech32()
                        ));
                    }
                    if pay_out.amount != pending.payout_micronoid {
                        return Err(format!(
                            "pending_tx.payout_micronoid ({}) does not match intent outputs[1].amount ({})",
                            pending.payout_micronoid, pay_out.amount
                        ));
                    }
                }
                VaultTxKind::Recover => {
                    if checked.authority != mm_params.recovery_key {
                        return Err(
                            "pending_tx (recover) check_call authority does not match recovery_key"
                                .to_string(),
                        );
                    }
                    if pending_recip != mm_params.recovery_key {
                        return Err(
                            "pending_tx (recover) payout_recipient does not match recovery_key"
                                .to_string(),
                        );
                    }
                    let out = &page.body.outputs[0];
                    if out.owner != mm_params.recovery_key {
                        return Err(
                            "pending_tx (recover) intent outputs[0].owner does not match recovery_key"
                                .to_string(),
                        );
                    }
                    if out.amount != pending.payout_micronoid {
                        return Err(format!(
                            "pending_tx (recover) payout_micronoid ({}) does not match intent outputs[0].amount ({})",
                            pending.payout_micronoid, out.amount
                        ));
                    }
                    if pending.expected_successor_opening_hex.is_some()
                        || pending.expected_successor_root.is_some()
                        || pending.expected_successor_slot.is_some()
                    {
                        return Err(
                            "pending_tx (recover) must not carry expected successor fields"
                                .to_string(),
                        );
                    }
                }
            }
        }

        match (
            self.last_cleared_pending_txid.as_deref(),
            self.last_cleared_pending_kind.as_deref(),
        ) {
            (None, None) => {}
            (Some(txid), Some(kind)) => {
                validate_canonical_lower_fixed_hex("last_cleared_pending_txid", txid, 32)?;
                if kind != "fund_htlc" && kind != "recover" {
                    return Err(format!(
                        "last_cleared_pending_kind must be \"fund_htlc\" or \"recover\" (got {kind:?})"
                    ));
                }
            }
            _ => {
                return Err(
                    "last_cleared_pending_txid and last_cleared_pending_kind must both be set or both be absent"
                        .to_string(),
                );
            }
        }

        Ok(mm_params)
    }

    /// Decode and return the current `ObjectOpening`.
    pub fn current_opening(&self) -> Result<ObjectOpening, String> {
        decode_mm_vault_opening("current_opening_hex", &self.current_opening_hex)
    }

    /// Decode and return the initial `ObjectOpening`.
    pub fn initial_opening(&self) -> Result<ObjectOpening, String> {
        decode_mm_vault_opening("initial_opening_hex", &self.initial_opening_hex)
    }

    /// Unpack `[remaining_budget, next_boundary]` from `current_opening_hex`.
    pub fn state_counters(&self) -> Result<[u64; 2], String> {
        Ok(state_counters(&self.current_opening()?))
    }

    /// Exact remaining fee-inclusive period budget at `tip_height` (matching `period_budget_wallet`
    /// and `MakerState::remaining_vault_budget_at`).
    pub fn remaining_budget_at(&self, tip_height: u64) -> Result<u64, String> {
        let mm_params = self.params.validate()?;
        if self.closed || tip_height < mm_params.start_height || tip_height >= mm_params.recover_at
        {
            return Ok(0);
        }
        if tip_height >= self.accounting.next_boundary_height {
            Ok(mm_params.budget_micronoid)
        } else {
            Ok(mm_params
                .budget_micronoid
                .saturating_sub(self.accounting.spent_in_period_micronoid))
        }
    }

    /// Maximum single continuing payout available for a call built at `tip_height` (`call_height = tip_height + 1`),
    /// returning `0` if closed, busy, outside active window, or `tip_height + 1 >= recover_at`.
    pub fn max_sell_payout_at(&self, tip_height: u64) -> Result<u64, String> {
        let mm_params = self.params.validate()?;
        if self.closed
            || self.pending_tx.is_some()
            || tip_height < mm_params.start_height
            || tip_height.saturating_add(1) >= mm_params.recover_at
        {
            return Ok(0);
        }
        let rem = self.remaining_budget_at(tip_height)?;
        Ok(self
            .params
            .max_sell_payout_micronoid(rem, self.current_balance_micronoid))
    }

    /// Check whether approaching the next period boundary exposes up to 2x period budget
    /// across the boundary (straddle attack window if the hot spending key were compromised).
    pub fn boundary_straddle_warning(&self, tip_height: u64) -> Option<String> {
        if self.closed
            || tip_height < self.params.start_height
            || tip_height >= self.params.recover_at
        {
            return None;
        }
        let next_boundary = self.accounting.next_boundary_height;
        if next_boundary >= self.params.recover_at || tip_height >= next_boundary {
            return None;
        }
        let blocks_to_boundary = next_boundary - tip_height;
        let warn_window = self.params.period_blocks.min(BOUNDARY_STRADDLE_WARN_BLOCKS);
        if blocks_to_boundary > warn_window {
            return None;
        }
        let rem_now = self
            .params
            .budget_micronoid
            .saturating_sub(self.accounting.spent_in_period_micronoid);
        if rem_now == 0 {
            return None;
        }
        let spendable_balance = self
            .current_balance_micronoid
            .saturating_sub(self.params.min_retained_micronoid);
        if spendable_balance <= rem_now {
            return None;
        }
        let max_straddle = rem_now
            .saturating_add(self.params.budget_micronoid)
            .min(spendable_balance);
        Some(format!(
            "2x boundary-straddle exposure warning: {blocks_to_boundary} block(s) until period boundary {next_boundary}; a compromised hot key could spend up to {max_straddle} μNOID across the boundary (remaining={rem_now} + next_period={})",
            self.params.budget_micronoid
        ))
    }

    fn serialize_validated(&self) -> Result<Vec<u8>, String> {
        self.validate()?;
        let mut bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("serialize mm_vault state: {e}"))?;
        bytes.push(b'\n');
        // M1: Enforce the exact same 4 MiB ceiling before writing so save() can never emit a file
        // that load() would refuse to read back.
        if bytes.len() > MAX_VAULT_STATE_FILE_BYTES {
            return Err(format!(
                "serialized mm_vault state size {} bytes exceeds MAX_VAULT_STATE_FILE_BYTES ({MAX_VAULT_STATE_FILE_BYTES} bytes); prune history before saving",
                bytes.len()
            ));
        }
        Ok(bytes)
    }

    /// Load and fail-closed validate an `MmVaultState` file from disk (`0600` strict, `uid == euid`).
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = read_hardened_vault_file(path, MAX_VAULT_STATE_FILE_BYTES)?;
        let st: Self = serde_json::from_slice(&raw)
            .map_err(|e| format!("{}: invalid mm_vault state JSON: {e}", path.display()))?;
        st.validate()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(st)
    }

    /// Validate, enforce 4 MiB cap, and atomically create a NEW vault state file (`0600`, never overwrites).
    pub fn save_new(&self, path: &Path) -> Result<(), String> {
        let bytes = self.serialize_validated()?;
        if let Some(warning) = atomic_write_new_vault_0600(path, &bytes)? {
            eprintln!("warning: {warning}");
        }
        Ok(())
    }

    /// Validate, enforce 4 MiB cap, and atomically replace an existing vault state file
    /// (`0600` + fsync + rename), returning `Ok(Some(warning))` if post-rename directory sync failed
    /// after the atomic rename already committed the file (L3).
    pub fn save_with_warning(&self, path: &Path) -> Result<Option<String>, String> {
        let bytes = self.serialize_validated()?;
        atomic_write_vault_0600(path, &bytes)
    }

    /// Validate, enforce 4 MiB cap, and atomically replace an existing vault state file
    /// (`0600` + fsync + rename).
    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(warning) = self.save_with_warning(path)? {
            eprintln!("warning: {warning}");
        }
        Ok(())
    }

    /// Acquire a hardened exclusive `.lock` file beside `vault_path` (`O_NOFOLLOW`, `0o600`,
    /// `flock`, and post-lock `fstat`/`lstat` binding).
    pub fn acquire_lock(path: &Path, wait: Duration) -> Result<VaultLock, String> {
        lock_vault_file(path, wait).map_err(|e| format!("acquire mm_vault lock: {e}"))
    }
}

/// Per-shard inspection result used by the multi-vault shard pool summary.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShardStatus {
    pub path: String,
    pub vault_id: String,
    pub current_root_address: String,
    pub idle: bool,
    pub busy_pending_tx: bool,
    pub closed: bool,
    pub in_active_window: bool,
    pub current_balance_micronoid: u64,
    pub remaining_budget_micronoid: u64,
    pub sell_capacity_micronoid: u64,
}

/// Aggregate capacity and concurrency snapshot across configured `mm_vault_shards`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShardPoolSummary {
    pub total_shards: usize,
    /// Number of shards currently in their active height window `[start_height, recover_at - 1)`.
    pub active_window_shards: usize,
    /// Number of shards ready to fund a fresh `sell-noid` HTLC right now without `SlotConflict`.
    pub idle_shards: usize,
    /// Number of shards currently occupied by an unconfirmed `pending_tx`.
    pub busy_shards: usize,
    /// Number of non-busy shards that are closed, fixed-recipient, outside active window, or depleted below dust.
    pub inactive_or_depleted_shards: usize,
    /// Total NOID balance across all valid shards (idle + busy), for inventory skew tracking.
    pub total_balance_micronoid: u64,
    /// Total NOID balance across idle HTLC-capable shards.
    pub total_idle_balance_micronoid: u64,
    /// Sum of remaining period budgets across idle HTLC-capable shards.
    pub total_idle_remaining_budget_micronoid: u64,
    /// Aggregate sellable payout capacity across all idle HTLC-capable shards (`sum(max_sell_payout_micronoid)`).
    pub total_sell_capacity_micronoid: u64,
    /// Largest single-swap payout executable by any single idle shard.
    pub max_single_shard_sell_micronoid: u64,
    /// Per-idle-shard sellable capacities sorted descending so `idle_shard_sell_capacities[open_sell_swaps]`
    /// yields the conservative worst-case remaining single-shard capacity across heterogeneous shards.
    pub idle_shard_sell_capacities: Vec<u64>,
    pub shards: Vec<ShardStatus>,
    /// Any shard load or validation error. Non-empty => caller MUST fail closed.
    pub errors: Vec<String>,
}

impl ShardPoolSummary {
    pub fn is_valid(&self) -> bool {
        self.errors.is_empty()
    }
}

/// Inspect all configured `mm-vault.json` shard files at `tip_height`.
///
/// Fails closed (records an entry in `errors`) if any shard file is missing, unreadable,
/// corrupt, fails `MmVaultState::validate()`, has `tip_height < state.accounting.last_noid_tip`,
/// or duplicates an earlier canonical path, `vault_id`, `initial_root_address`, or
/// `current_root_address`. Shards configured with a fixed `payout_recipient_hex` are excluded
/// from HTLC-capable idle shards.
pub fn inspect_shard_pool(shard_paths: &[PathBuf], tip_height: u64) -> ShardPoolSummary {
    let mut summary = ShardPoolSummary {
        total_shards: shard_paths.len(),
        ..ShardPoolSummary::default()
    };
    if tip_height >= MAX_VALID_NOID_TIP {
        summary.errors.push(format!(
            "tip_height {tip_height} exceeds maximum valid tip ({})",
            MAX_VALID_NOID_TIP - 1
        ));
        return summary;
    }
    let mut seen_canonical_paths = HashSet::with_capacity(shard_paths.len());
    let mut seen_ids = HashSet::with_capacity(shard_paths.len());
    let mut seen_initial_roots = HashSet::with_capacity(shard_paths.len());
    let mut seen_current_roots = HashSet::with_capacity(shard_paths.len());

    for path in shard_paths {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.clone());
        if !seen_canonical_paths.insert(canonical.clone()) {
            summary.errors.push(format!(
                "duplicate mm_vault shard canonical path: {} ({})",
                path.display(),
                canonical.display()
            ));
            continue;
        }

        let state = match MmVaultState::load(path) {
            Ok(s) => s,
            Err(e) => {
                summary.errors.push(format!("mm_vault shard invalid: {e}"));
                continue;
            }
        };
        if !seen_ids.insert(state.vault_id.clone()) {
            summary.errors.push(format!(
                "duplicate mm_vault shard vault_id {:?} at {}",
                state.vault_id,
                path.display()
            ));
            continue;
        }
        if !seen_initial_roots.insert(state.initial_root_address.clone()) {
            summary.errors.push(format!(
                "duplicate mm_vault shard initial_root_address {} at {}",
                state.initial_root_address,
                path.display()
            ));
            continue;
        }
        if !seen_current_roots.insert(state.current_root_address.clone()) {
            summary.errors.push(format!(
                "duplicate mm_vault shard current_root_address {} at {}",
                state.current_root_address,
                path.display()
            ));
            continue;
        }

        if tip_height < state.accounting.last_noid_tip {
            summary.errors.push(format!(
                "mm_vault shard {} ({}): observed tip_height {tip_height} regressed below shard last_noid_tip {}",
                state.vault_id,
                path.display(),
                state.accounting.last_noid_tip
            ));
            continue;
        }

        let remaining_budget = match state.remaining_budget_at(tip_height) {
            Ok(v) => v,
            Err(e) => {
                summary.errors.push(format!(
                    "mm_vault shard {} ({}): {e}",
                    state.vault_id,
                    path.display()
                ));
                continue;
            }
        };
        let raw_sell_cap = match state.max_sell_payout_at(tip_height) {
            Ok(v) => v,
            Err(e) => {
                summary.errors.push(format!(
                    "mm_vault shard {} ({}): {e}",
                    state.vault_id,
                    path.display()
                ));
                continue;
            }
        };

        let busy = state.pending_tx.is_some();
        let fixed_recipient = state.params.payout_recipient_hex.is_some();
        // Next continuing spend executes at call_height = tip_height + 1, which must be < recover_at.
        let in_active_window = !state.closed
            && tip_height >= state.params.start_height
            && tip_height.saturating_add(1) < state.params.recover_at;
        let sell_cap = if fixed_recipient || !in_active_window {
            0
        } else {
            raw_sell_cap
        };

        // Idle HTLC-capable shard: flexible recipient, no in-flight tx, inside active window, >= dust.
        let idle = !busy && !fixed_recipient && in_active_window && sell_cap >= MIN_NOID_DUST_MICRO;

        if in_active_window && !fixed_recipient {
            summary.active_window_shards += 1;
        }

        summary.total_balance_micronoid = summary
            .total_balance_micronoid
            .saturating_add(state.current_balance_micronoid);

        if busy {
            summary.busy_shards += 1;
        } else if idle {
            summary.idle_shards += 1;
            summary.total_idle_balance_micronoid = summary
                .total_idle_balance_micronoid
                .saturating_add(state.current_balance_micronoid);
            summary.total_idle_remaining_budget_micronoid = summary
                .total_idle_remaining_budget_micronoid
                .saturating_add(remaining_budget);
            summary.total_sell_capacity_micronoid = summary
                .total_sell_capacity_micronoid
                .saturating_add(sell_cap);
            summary.max_single_shard_sell_micronoid =
                summary.max_single_shard_sell_micronoid.max(sell_cap);
            summary.idle_shard_sell_capacities.push(sell_cap);
        } else {
            summary.inactive_or_depleted_shards += 1;
        }

        summary.shards.push(ShardStatus {
            path: path.display().to_string(),
            vault_id: state.vault_id,
            current_root_address: state.current_root_address,
            idle,
            busy_pending_tx: busy,
            closed: state.closed,
            in_active_window,
            current_balance_micronoid: state.current_balance_micronoid,
            remaining_budget_micronoid: remaining_budget,
            sell_capacity_micronoid: sell_cap,
        });
    }

    summary
        .idle_shard_sell_capacities
        .sort_by(|a, b| b.cmp(a));

    summary
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_params() -> MmVaultConfig {
        let spend = htlc_harness::addr(htlc_harness::seq_bytes(1));
        let recov = htlc_harness::addr(htlc_harness::seq_bytes(2));
        MmVaultConfig {
            spending_key_hex: spend.to_bech32(),
            recovery_key_hex: recov.to_bech32(),
            payout_recipient_hex: None,
            start_height: 300_000,
            period_blocks: 2_880,
            budget_micronoid: 100_000_000,
            max_payout_micronoid: 25_000_000,
            max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
            min_retained_micronoid: 1_000_000,
            recover_at: 300_000 + 2_880 * 7,
            expected_claim_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        }
    }

    #[test]
    fn new_save_load_roundtrip_and_tamper_detection() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("shard-0.mm-vault.json");
        let st = MmVaultState::new("shard-0".to_string(), sample_params()).unwrap();
        st.save_new(&path).unwrap();
        // save_new must never overwrite an existing file
        assert!(st.save_new(&path).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let loaded = MmVaultState::load(&path).unwrap();
        assert_eq!(loaded, st);

        // Positive balance with current_slot == None must be rejected (M2).
        let mut no_slot = loaded.clone();
        no_slot.current_balance_micronoid = 5_000_000;
        no_slot.accounting.vault_balance_micronoid = 5_000_000;
        assert!(no_slot.validate().unwrap_err().contains("current_slot"));

        // Tamper accounting counter -> rejected on load
        let mut tampered = loaded.clone();
        tampered.accounting.spent_in_period_micronoid = 123_456;
        let err = tampered.validate().unwrap_err();
        assert!(err.contains("spent_in_period_micronoid"), "{err}");

        // Tamper schema -> rejected
        let mut bad_schema = loaded.clone();
        bad_schema.schema = "no1d-mm-vault-state-v99".to_string();
        assert!(bad_schema.validate().unwrap_err().contains("schema"));

        // Tamper unknown JSON field -> rejected by deny_unknown_fields
        let mut v: serde_json::Value = serde_json::to_value(&loaded).unwrap();
        v.as_object_mut()
            .unwrap()
            .insert("sneaky".into(), serde_json::json!(true));
        let bad_path = dir.path().join("bad.json");
        atomic_write_vault_0600(&bad_path, serde_json::to_string(&v).unwrap().as_bytes()).unwrap();
        assert!(MmVaultState::load(&bad_path).is_err());
    }

    #[test]
    fn boundary_straddle_warning_fires_near_boundary() {
        let mut st = MmVaultState::new("shard-0".to_string(), sample_params()).unwrap();
        st.current_slot = Some(1);
        st.current_balance_micronoid = 200_000_000;
        st.accounting.vault_balance_micronoid = 200_000_000;
        // Far from boundary (302_880): no warning
        assert!(st.boundary_straddle_warning(300_500).is_none());
        // Within 288 blocks of boundary: warns on 2x exposure
        let w = st.boundary_straddle_warning(302_700).unwrap();
        assert!(w.contains("2x boundary-straddle"), "{w}");
    }

    #[test]
    fn audit_m1_history_checkpoint_pruning_replay_and_4mib_save_cap() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("long-lived.mm-vault.json");
        let mut params = sample_params();
        params.budget_micronoid = 5_000_000_000;
        params.max_payout_micronoid = 1_000_000;
        let mut st = MmVaultState::new("shard-long".to_string(), params).unwrap();
        st.current_slot = Some(10);
        st.current_creation_id = Some(1);
        st.current_balance_micronoid = 5_000_000_000;
        st.accounting.vault_balance_micronoid = 5_000_000_000;

        let recip = htlc_harness::addr(htlc_harness::seq_bytes(9)).to_bech32();
        let fee = SAFE_OCCUPANCY_MAX_FEE_MICRONOID;
        let payout = 500_000u64;
        let mut cur_opening = st.current_opening().unwrap();

        // Simulate 6 valid sequential continuing spends, then checkpoint-prune down to 2 retained entries.
        for i in 0..6u64 {
            let call_height = st.params.start_height + 1 + i;
            let [cur_rem, cur_boundary] = state_counters(&cur_opening);
            let next_rem = cur_rem - (payout + fee);
            let succ = cur_opening.successor(pack_state([next_rem, cur_boundary]));
            let succ_hex = hex::encode(succ.to_bytes().unwrap());
            let succ_root = succ.root().to_bech32();
            let mut txid = [0u8; 32];
            txid[0..8].copy_from_slice(&(i + 1).to_be_bytes());
            st.history.push(VaultTransitionRecord {
                txid: hex::encode(txid),
                kind: VaultTxKind::FundHtlc,
                call_height,
                payout_recipient: recip.clone(),
                payout_micronoid: payout,
                fee_micronoid: fee,
                successor_root: Some(succ_root.clone()),
                successor_opening_hex: Some(succ_hex.clone()),
            });
            cur_opening = succ;
            st.current_opening_hex = succ_hex;
            st.current_root_address = succ_root;
            st.accounting.spent_in_period_micronoid += payout + fee;
            st.current_balance_micronoid -= payout + fee;
            st.accounting.vault_balance_micronoid = st.current_balance_micronoid;
        }
        st.validate().expect("full unpruned history validates");

        let pruned = st.prune_history_to(2).expect("prune to 2 retained");
        assert_eq!(pruned, 4);
        assert_eq!(st.history.len(), 2);
        assert_eq!(st.history_pruned_count, 4);
        assert_eq!(st.total_history_len(), 6);
        assert!(st.history_base_opening_hex.is_some());
        st.save_new(&path).expect("save pruned checkpointed state");
        let reloaded = MmVaultState::load(&path).expect("reload pruned checkpointed state");
        assert_eq!(reloaded, st);

        // Tampering history_pruned_count without base or vice-versa must fail closed.
        let mut bad_count = reloaded.clone();
        bad_count.history_pruned_count = 0;
        assert!(bad_count
            .validate()
            .unwrap_err()
            .contains("history_pruned_count == 0"));

        let mut bad_base = reloaded.clone();
        bad_base.history_base_opening_hex = None;
        assert!(bad_base
            .validate()
            .unwrap_err()
            .contains("history_base_opening_hex is missing"));

        // Tampering checkpoint opening so replay diverges must fail closed.
        let mut wrong_base = reloaded.clone();
        wrong_base.history_base_opening_hex = Some(wrong_base.initial_opening_hex.clone());
        assert!(wrong_base
            .validate()
            .unwrap_err()
            .contains("replayed transition"));

        // M1: Enforce 4 MiB cap inside save() BEFORE writing!
        // Build enough valid transitions to exceed MAX_VAULT_STATE_FILE_BYTES (~2,500 entries > 4 MiB).
        let mut huge = MmVaultState::new("shard-huge".to_string(), st.params.clone()).unwrap();
        huge.current_slot = Some(10);
        huge.current_creation_id = Some(1);
        huge.current_balance_micronoid = 5_000_000_000;
        huge.accounting.vault_balance_micronoid = 5_000_000_000;
        let mut h_opening = huge.current_opening().unwrap();
        let tiny_payout = 100u64;
        for i in 0..2_500u64 {
            let call_height = huge.params.start_height + 1 + (i % 1000);
            let [cur_rem, cur_boundary] = state_counters(&h_opening);
            let next_rem = cur_rem - (tiny_payout + fee);
            let succ = h_opening.successor(pack_state([next_rem, cur_boundary]));
            let succ_hex = hex::encode(succ.to_bytes().unwrap());
            let succ_root = succ.root().to_bech32();
            let mut txid = [0u8; 32];
            txid[0..8].copy_from_slice(&(i + 1).to_be_bytes());
            huge.history.push(VaultTransitionRecord {
                txid: hex::encode(txid),
                kind: VaultTxKind::FundHtlc,
                call_height,
                payout_recipient: recip.clone(),
                payout_micronoid: tiny_payout,
                fee_micronoid: fee,
                successor_root: Some(succ_root.clone()),
                successor_opening_hex: Some(succ_hex.clone()),
            });
            h_opening = succ;
            huge.current_opening_hex = succ_hex;
            huge.current_root_address = succ_root;
            huge.accounting.spent_in_period_micronoid += tiny_payout + fee;
            huge.current_balance_micronoid -= tiny_payout + fee;
            huge.accounting.vault_balance_micronoid = huge.current_balance_micronoid;
        }
        let huge_path = dir.path().join("huge.mm-vault.json");
        let save_err = huge.save_new(&huge_path).unwrap_err();
        assert!(
            save_err.contains("MAX_VAULT_STATE_FILE_BYTES"),
            "expected 4 MiB save cap error, got: {save_err}"
        );
        assert!(
            !huge_path.exists(),
            "oversized vault state must never be written to disk"
        );

        // Pruning to MAX_RETAINED_HISTORY brings it well under 4 MiB and saves/loads cleanly!
        let pruned_huge = huge.prune_history_to(MAX_RETAINED_HISTORY).unwrap();
        assert_eq!(pruned_huge, 2_500 - MAX_RETAINED_HISTORY);
        huge.save_new(&huge_path).expect("pruned state saves cleanly");
        assert!(std::fs::metadata(&huge_path).unwrap().len() < MAX_VAULT_STATE_FILE_BYTES as u64);
        assert_eq!(MmVaultState::load(&huge_path).unwrap().total_history_len(), 2_500);
    }

    #[test]
    fn audit_m2_rejects_absurd_last_noid_tip_and_inspect_pool_tip_overflow() {
        let mut st = MmVaultState::new("shard-tip".to_string(), sample_params()).unwrap();
        st.accounting.last_noid_tip = u64::MAX;
        assert!(st
            .validate()
            .unwrap_err()
            .contains("exceeds maximum valid tip"));

        st.accounting.last_noid_tip = MAX_VALID_NOID_TIP;
        assert!(st
            .validate()
            .unwrap_err()
            .contains("exceeds maximum valid tip"));

        let dir = TempDir::new().unwrap();
        let p = dir.path().join("s.json");
        st.accounting.last_noid_tip = 300_000;
        st.save_new(&p).unwrap();
        let pool = inspect_shard_pool(&[p], u64::MAX);
        assert!(!pool.is_valid());
        assert!(pool.errors[0].contains("exceeds maximum valid tip"));
    }

    #[cfg(unix)]
    #[test]
    fn audit_l1_l2_hardened_lockfile_and_strict_0600_vault_load() {
        use std::os::unix::fs::{symlink, PermissionsExt as _};

        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("shard-sec.mm-vault.json");
        let st = MmVaultState::new("shard-sec".to_string(), sample_params()).unwrap();
        st.save_new(&vault_path).unwrap();

        // L2: Reject 0644 and 0640 vault state files (protects pending_tx.intent_hex from local users).
        for bad_mode in [0o644u32, 0o640u32, 0o604u32, 0o660u32] {
            std::fs::set_permissions(&vault_path, std::fs::Permissions::from_mode(bad_mode))
                .unwrap();
            let err = MmVaultState::load(&vault_path).unwrap_err();
            assert!(
                err.contains("too permissive"),
                "mode {bad_mode:04o} must be rejected, got: {err}"
            );
        }
        std::fs::set_permissions(&vault_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(MmVaultState::load(&vault_path).is_ok());

        // L1: Reject symlinked lockfile!
        let lock_path = PathBuf::from(format!("{}.lock", vault_path.display()));
        let decoy = dir.path().join("decoy.txt");
        std::fs::write(&decoy, b"decoy").unwrap();
        symlink(&decoy, &lock_path).unwrap();
        let sym_err = MmVaultState::acquire_lock(&vault_path, Duration::from_millis(50)).unwrap_err();
        assert!(
            sym_err.contains("symlink"),
            "symlink lockfile must be rejected, got: {sym_err}"
        );
        std::fs::remove_file(&lock_path).unwrap();

        // L1: Reject pre-existing permissive 0644 lockfile!
        std::fs::write(&lock_path, b"").unwrap();
        std::fs::set_permissions(&lock_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mode_err =
            MmVaultState::acquire_lock(&vault_path, Duration::from_millis(50)).unwrap_err();
        assert!(
            mode_err.contains("too permissive"),
            "0644 lockfile must be rejected, got: {mode_err}"
        );
        std::fs::remove_file(&lock_path).unwrap();

        // L1: Acquire fresh lock -> mode is 0600, exclusive contention blocks, and unlinking/replacing
        // the lockfile underneath is caught by `verify_still_bound()`!
        let lock1 = MmVaultState::acquire_lock(&vault_path, Duration::from_millis(50)).unwrap();
        let mode = std::fs::metadata(lock1.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        lock1.verify_still_bound().unwrap();

        let busy_err =
            MmVaultState::acquire_lock(&vault_path, Duration::from_millis(60)).unwrap_err();
        assert!(busy_err.contains("in use by another"), "{busy_err}");

        // Replace the lockfile on disk -> verify_still_bound() catches split-brain inode change!
        std::fs::remove_file(lock1.path()).unwrap();
        let err_unlinked = lock1.verify_still_bound().unwrap_err();
        assert!(err_unlinked.contains("unlinked"), "{err_unlinked}");

        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        opts.open(lock1.path()).unwrap();
        let err_replaced = lock1.verify_still_bound().unwrap_err();
        assert!(err_replaced.contains("replaced"), "{err_replaced}");
    }

    #[test]
    fn last_cleared_pending_fields_roundtrip_and_validation() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("cleared-meta.mm-vault.json");
        let mut st = MmVaultState::new("cleared-meta".to_string(), sample_params()).unwrap();
        st.last_cleared_pending_txid = Some("ab".repeat(32));
        st.last_cleared_pending_kind = Some("fund_htlc".to_string());
        st.save_new(&vault_path).unwrap();

        let loaded = MmVaultState::load(&vault_path).unwrap();
        assert_eq!(loaded.last_cleared_pending_txid.as_deref(), Some("ab".repeat(32).as_str()));
        assert_eq!(loaded.last_cleared_pending_kind.as_deref(), Some("fund_htlc"));

        // Half-set must be rejected fail-closed.
        let mut half = loaded.clone();
        half.last_cleared_pending_kind = None;
        assert!(half.validate().unwrap_err().contains("both be set or both be absent"));

        // Invalid kind must be rejected.
        let mut bad_kind = loaded.clone();
        bad_kind.last_cleared_pending_kind = Some("bogus".to_string());
        assert!(bad_kind.validate().unwrap_err().contains("last_cleared_pending_kind"));

        // Non-canonical hex txid must be rejected.
        let mut bad_txid = loaded.clone();
        bad_txid.last_cleared_pending_txid = Some("AB".repeat(32));
        assert!(bad_txid.validate().is_err());

        // Backwards-compatibility: omitting both fields in JSON deserializes cleanly as None.
        let mut json_val: serde_json::Value = serde_json::to_value(&loaded).unwrap();
        json_val.as_object_mut().unwrap().remove("last_cleared_pending_txid");
        json_val.as_object_mut().unwrap().remove("last_cleared_pending_kind");
        let legacy: MmVaultState = serde_json::from_value(json_val).unwrap();
        assert_eq!(legacy.last_cleared_pending_txid, None);
        assert_eq!(legacy.last_cleared_pending_kind, None);
        legacy.validate().unwrap();
    }
}
