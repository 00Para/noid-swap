//! Pre-proved equivalence proof pool for BTC/SHA-256 legs (`docs/ideas.md` #2a, B4a).
//!
//! Allows Alice to pre-compute slow `SHA256(s) <-> Addr(s)` equivalence proofs ahead of time
//! and pop one atomically per swap with strict `T9` one-time anti-reuse protection:
//!
//! - Public index (`<pool_dir>/pool-index.json`, schema `"no1d-proof-pool-v1"`) stores ONLY
//!   public commitments (`id`, `variant`, `sha256_hex`, `addr_hex`, `receipt_sha256`,
//!   `receipt_verified`, timestamps, `consumed`, `swap_tag`) and NEVER contains any secret.
//! - Sealed entries live in individual `0600`-permissioned files under
//!   `<pool_dir>/entries/<id>.json` inside a `0700` directory, with the 32-byte secret
//!   encrypted at rest via [`crate::swapfile::EncryptedSecret`] (Argon2id + XChaCha20-Poly1305)
//!   under domain AAD binding `(id, variant, sha256_hex, addr_hex, receipt_sha256, receipt_verified)`.
//! - Both `insert_entry` and `pop_next` recompute `SHA256(secret)` and `Addr(secret)` (using
//!   `crate::secret::Secret`), reject public test vectors, and refuse any mismatch.
//! - `T9` anti-reuse: `insert_entry` rejects any `sha256_hex` OR `addr_hex` that already exists
//!   in the index (available OR consumed) OR in any configured [`HashlockRegistry`], and `pop_next`
//!   atomically registers the hashlock in all configured `HashlockRegistry` instances before
//!   burning and returning the entry. `prune_consumed` NEVER deletes consumed tombstones.
//! - Explicit zkVM receipt verification gate: by default `insert_entry` requires real
//!   `equiv-prove verify` verification matching `crate::params::EQUIV_IMAGE_ID` (setting
//!   `receipt_verified = true`), and `pop_next` / `peek_check` refuse unverified entries unless
//!   the caller explicitly opts in (`allow_unverified_receipt = true`).
//! - Atomic burn-before-return: `pop_next` acquires an exclusive lock (`pool.lock`), validates
//!   and decrypts the sealed entry, registers in `HashlockRegistry`, marks `consumed = true` and
//!   atomically writes + fsyncs + renames `pool-index.json`, and deletes `entries/<id>.json`
//!   BEFORE returning the entry.
//! - Secret material is zeroized on drop and ALWAYS redacted in `Debug` output.

use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::client::stock::{CommandRunner, Step, StepOutput, StockError};
use crate::equiv::parse_verify_output;
use crate::params::EQUIV_IMAGE_ID;
use crate::secret::{sha256, Secret, Variant};
use crate::swapfile::{EncryptedSecret, HashlockRegistry, KdfParams, Passphrase, SwapFileError};

use super::{
    atomic_write_0600, atomic_write_new_0600, create_dir_0700, normalize_bounded_hex,
    normalize_fixed_hex, read_regular_file_bounded, read_secret_file_0600, sha256_hex, sync_dir,
    system_now_unix, validate_canonical_lower_bounded_hex, validate_canonical_lower_fixed_hex,
};

#[cfg(unix)]
use super::UNIX_O_NOFOLLOW;

/// Schema identifier for `<pool_dir>/pool-index.json`.
pub const POOL_SCHEMA: &str = "no1d-proof-pool-v1";

/// Domain-separated AEAD associated-data label for sealed proof-pool entries.
pub const AAD_LABEL_PROOF_POOL: &[u8] = b"noid-swap/proof-pool-entry/v2";

/// Filename of the public pool index inside `pool_dir`.
pub const POOL_INDEX_FILE: &str = "pool-index.json";

/// Subdirectory inside `pool_dir` holding individual `0600` sealed entry files.
pub const POOL_ENTRIES_DIR: &str = "entries";

/// Lockfile name inside `pool_dir`.
const POOL_LOCK_FILE: &str = "pool.lock";

/// Maximum decoded byte length of a stored equivalence receipt (4 MiB; succinct receipts are ~223 KiB).
pub const MAX_EQUIV_RECEIPT_BYTES: usize = 4 * 1024 * 1024;

const MAX_INDEX_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ENTRY_FILE_BYTES: usize = MAX_EQUIV_RECEIPT_BYTES * 2 + 64 * 1024;
const LOCK_WAIT: Duration = Duration::from_secs(5);

/// Errors returned by proof-pool operations. Never includes raw secret material or passphrases.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProofPoolError {
    /// Input syntax or bounds error (never echoes secret hex).
    InvalidInput(String),
    /// `PROJECT.md` hard rule 1: public test vector (`00..00` or `00 01 .. 1f`) refused.
    PublicTestVector,
    /// `SHA256(secret)` did not match supplied `sha256_hex`.
    HashMismatch { expected: String, actual: String },
    /// `Addr(secret)` (or `Addr(Derive(secret, 0))`) did not match supplied `addr_hex`.
    AddrMismatch { expected: String, actual: String },
    /// T9 anti-reuse: `sha256_hex` already exists in the pool or in `HashlockRegistry`.
    DuplicateHashlock(String),
    /// T9 anti-reuse: `addr_hex` already exists in the pool (available or consumed).
    DuplicateAuthority(String),
    /// No unconsumed entry is available for the requested variant.
    PoolEmpty { variant: Variant },
    /// Entry lacks zkVM equivalence receipt verification and `allow_unverified_receipt` was false.
    UnverifiedReceipt,
    /// Running the pinned `equiv-prove` verifier failed or returned a mismatched image ID.
    EquivVerifyFailed(String),
    /// Wrong passphrase or tampered AEAD ciphertext when opening a sealed entry.
    WrongPassphrase,
    /// On-disk index or entry integrity failure (tampered, corrupted, symlinked, or missing file).
    Integrity(String),
    /// Filesystem or locking error.
    Io(String),
    /// JSON encoding/decoding error.
    Json(String),
}

impl fmt::Display for ProofPoolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProofPoolError::InvalidInput(m) => write!(f, "invalid proof pool input: {m}"),
            ProofPoolError::PublicTestVector => write!(
                f,
                "refusing public test vector secret (all-zero or 00 01 .. 1f)"
            ),
            ProofPoolError::HashMismatch { expected, actual } => write!(
                f,
                "SHA-256(secret) mismatch: expected {expected}, computed {actual}"
            ),
            ProofPoolError::AddrMismatch { expected, actual } => write!(
                f,
                "Addr(secret) mismatch: expected {expected}, computed {actual}"
            ),
            ProofPoolError::DuplicateHashlock(h) => write!(
                f,
                "T9 anti-reuse refusal: sha256_hex {h} already exists in pool or hashlock registry"
            ),
            ProofPoolError::DuplicateAuthority(a) => write!(
                f,
                "T9 anti-reuse refusal: addr_hex {a} already exists in pool (available or consumed)"
            ),
            ProofPoolError::PoolEmpty { variant } => {
                write!(f, "proof pool has no available entries for variant {variant}")
            }
            ProofPoolError::UnverifiedReceipt => write!(
                f,
                "equivalence receipt is not zkVM-verified: supply --equiv-prove BIN (or explicitly opt in with --allow-unverified-receipt)"
            ),
            ProofPoolError::EquivVerifyFailed(m) => {
                write!(f, "equivalence receipt verification failed: {m}")
            }
            ProofPoolError::WrongPassphrase => {
                write!(f, "wrong pool passphrase (or tampered sealed entry ciphertext)")
            }
            ProofPoolError::Integrity(m) => write!(f, "proof pool integrity error: {m}"),
            ProofPoolError::Io(m) => write!(f, "proof pool io error: {m}"),
            ProofPoolError::Json(m) => write!(f, "proof pool json error: {m}"),
        }
    }
}

impl std::error::Error for ProofPoolError {}

/// Public index entry stored in `<pool_dir>/pool-index.json`. Contains ZERO secrets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PoolIndexEntry {
    pub id: String,
    pub variant: Variant,
    pub sha256_hex: String,
    pub addr_hex: String,
    pub receipt_sha256: String,
    /// `true` ONLY when verified by `equiv-prove verify` against pinned `EQUIV_IMAGE_ID`.
    pub receipt_verified: bool,
    pub created_at_unix: u64,
    pub consumed: bool,
    pub consumed_at_unix: Option<u64>,
    pub swap_tag: Option<String>,
}

/// Top-level public index stored in `<pool_dir>/pool-index.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PoolIndex {
    pub schema: String,
    pub entries: Vec<PoolIndexEntry>,
}

impl Default for PoolIndex {
    fn default() -> Self {
        Self {
            schema: POOL_SCHEMA.to_string(),
            entries: Vec::new(),
        }
    }
}

/// Input to [`insert_entry`]. Secret is zeroized on drop and redacted in `Debug`.
pub struct PoolInsertInput {
    pub variant: Variant,
    secret_hex: Zeroizing<String>,
    pub sha256_hex: String,
    pub addr_hex: String,
    pub receipt_hex: String,
}

impl PoolInsertInput {
    pub fn new(
        variant: Variant,
        secret_hex: impl Into<String>,
        sha256_hex: impl Into<String>,
        addr_hex: impl Into<String>,
        receipt_hex: impl Into<String>,
    ) -> Self {
        Self {
            variant,
            secret_hex: Zeroizing::new(secret_hex.into()),
            sha256_hex: sha256_hex.into(),
            addr_hex: addr_hex.into(),
            receipt_hex: receipt_hex.into(),
        }
    }
}

impl fmt::Debug for PoolInsertInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PoolInsertInput")
            .field("variant", &self.variant)
            .field("secret_hex", &"<redacted>")
            .field("sha256_hex", &self.sha256_hex)
            .field("addr_hex", &self.addr_hex)
            .field("receipt_hex_len", &self.receipt_hex.len())
            .finish()
    }
}

/// How [`insert_entry`] gates zkVM equivalence receipt verification.
pub enum EquivVerifyMode<'a> {
    /// Run `equiv-prove verify <variant> <H> <A> <receipt>` via `runner` and require exit 0,
    /// matching `OK:` line, and pinned `crate::params::EQUIV_IMAGE_ID`.
    Verify {
        bin: &'a Path,
        runner: &'a mut dyn CommandRunner,
    },
    /// Explicit opt-in to accept an unverified receipt (`receipt_verified = false`).
    AllowUnverified,
}

/// Options for [`insert_entry`].
pub struct PoolInsertOptions<'a> {
    pub passphrase: &'a Passphrase,
    pub kdf: &'a KdfParams,
    /// External `HashlockRegistry` files checked for T9 reuse on insert.
    pub registries: &'a [&'a HashlockRegistry],
    /// zkVM verification mode (`Verify` required by default; `AllowUnverified` only on explicit opt-in).
    pub verify: EquivVerifyMode<'a>,
}

/// Options for [`pop_next`] and [`peek_check`].
pub struct PoolAccessOptions<'a> {
    pub passphrase: &'a Passphrase,
    /// External `HashlockRegistry` files checked and atomically updated on [`pop_next`].
    pub registries: &'a [&'a HashlockRegistry],
    /// When `false` (default), refuses entries with `receipt_verified == false`.
    pub allow_unverified_receipt: bool,
}

/// Individual sealed entry stored on disk in `<pool_dir>/entries/<id>.json` (`0600`).
/// Secret is ALWAYS encrypted at rest via `EncryptedSecret` (Argon2id + XChaCha20-Poly1305);
/// plaintext secrets are NEVER written to `entries/<id>.json`.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SealedEntryFile {
    id: String,
    variant: Variant,
    encrypted_secret: EncryptedSecret,
    sha256_hex: String,
    addr_hex: String,
    receipt_hex: String,
    receipt_verified: bool,
}

impl fmt::Debug for SealedEntryFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedEntryFile")
            .field("id", &self.id)
            .field("variant", &self.variant)
            .field("encrypted_secret", &"<sealed>")
            .field("sha256_hex", &self.sha256_hex)
            .field("addr_hex", &self.addr_hex)
            .field("receipt_hex_len", &self.receipt_hex.len())
            .field("receipt_verified", &self.receipt_verified)
            .finish()
    }
}

/// Ephemeral popped handoff file written by [`PoppedPoolEntry::write_to_0600_file`].
/// Zeroizes `secret_hex` on drop.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PoppedEntryFile {
    id: String,
    variant: Variant,
    secret_hex: String,
    sha256_hex: String,
    addr_hex: String,
    receipt_hex: String,
    receipt_verified: bool,
    swap_tag: String,
    consumed_at_unix: u64,
}

impl Drop for PoppedEntryFile {
    fn drop(&mut self) {
        self.secret_hex.zeroize();
    }
}

/// One atomically burned & popped pool entry returned to the caller.
///
/// The secret is zeroized on drop and NEVER printed by `Debug`.
pub struct PoppedPoolEntry {
    pub id: String,
    pub variant: Variant,
    secret_hex: Zeroizing<String>,
    pub sha256_hex: String,
    pub addr_hex: String,
    pub receipt_hex: String,
    pub receipt_sha256: String,
    pub receipt_verified: bool,
    pub swap_tag: String,
    pub consumed_at_unix: u64,
}

impl PoppedPoolEntry {
    /// Raw 64-character lowercase hex secret (no `0x` prefix). Handle with care; never log.
    pub fn secret_hex(&self) -> &str {
        self.secret_hex.as_str()
    }

    /// Decode the secret into a zeroizing [`Secret`].
    pub fn secret(&self) -> Result<Secret, ProofPoolError> {
        Secret::from_hex(self.secret_hex.as_str())
            .map_err(|_| ProofPoolError::Integrity("popped secret_hex is invalid".to_string()))
    }

    /// Public-only summary suitable for JSON output or logs (never includes `secret_hex`).
    pub fn public_summary(&self) -> PoppedPoolSummary {
        PoppedPoolSummary {
            id: self.id.clone(),
            variant: self.variant,
            sha256_hex: self.sha256_hex.clone(),
            addr_hex: self.addr_hex.clone(),
            receipt_sha256: self.receipt_sha256.clone(),
            receipt_verified: self.receipt_verified,
            swap_tag: self.swap_tag.clone(),
            consumed_at_unix: self.consumed_at_unix,
        }
    }

    /// Write the popped entry (including `secret_hex`) to a NEW `0600` file on disk,
    /// refusing to overwrite any existing file.
    pub fn write_to_0600_file(&self, path: &Path) -> Result<(), ProofPoolError> {
        let payload = PoppedEntryFile {
            id: self.id.clone(),
            variant: self.variant,
            secret_hex: self.secret_hex.as_str().to_string(),
            sha256_hex: self.sha256_hex.clone(),
            addr_hex: self.addr_hex.clone(),
            receipt_hex: self.receipt_hex.clone(),
            receipt_verified: self.receipt_verified,
            swap_tag: self.swap_tag.clone(),
            consumed_at_unix: self.consumed_at_unix,
        };
        let bytes = Zeroizing::new(
            serde_json::to_vec_pretty(&payload)
                .map_err(|e| ProofPoolError::Json(format!("serialize popped entry: {e}")))?,
        );
        atomic_write_new_0600(path, &bytes).map_err(ProofPoolError::Io)
    }
}

impl fmt::Debug for PoppedPoolEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PoppedPoolEntry")
            .field("id", &self.id)
            .field("variant", &self.variant)
            .field("secret_hex", &"<redacted>")
            .field("sha256_hex", &self.sha256_hex)
            .field("addr_hex", &self.addr_hex)
            .field("receipt_sha256", &self.receipt_sha256)
            .field("receipt_verified", &self.receipt_verified)
            .field("swap_tag", &self.swap_tag)
            .field("consumed_at_unix", &self.consumed_at_unix)
            .finish()
    }
}

/// Public-only summary of a popped entry (contains ZERO secret material).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoppedPoolSummary {
    pub id: String,
    pub variant: Variant,
    pub sha256_hex: String,
    pub addr_hex: String,
    pub receipt_sha256: String,
    pub receipt_verified: bool,
    pub swap_tag: String,
    pub consumed_at_unix: u64,
}

/// Counts for one variant in [`PoolStatus`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VariantPoolCounts {
    pub available: usize,
    pub available_verified: usize,
    pub available_unverified: usize,
    pub consumed: usize,
}

/// Public pool status summary (`pool_status`). Contains ZERO secret material.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolStatus {
    pub schema: String,
    pub total: usize,
    pub available: usize,
    pub available_verified: usize,
    pub available_unverified: usize,
    pub consumed: usize,
    pub raw: VariantPoolCounts,
    pub stock: VariantPoolCounts,
}

/// Report returned by [`prune_consumed`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PruneReport {
    pub removed_entry_files: usize,
    pub retained_consumed_tombstones: usize,
    pub available_entries: usize,
}

struct PoolLock {
    _file: std::fs::File,
}

impl PoolLock {
    fn acquire(pool_dir: &Path) -> Result<Self, ProofPoolError> {
        create_dir_0700(pool_dir).map_err(ProofPoolError::Io)?;
        let lock_path = pool_dir.join(POOL_LOCK_FILE);

        match std::fs::symlink_metadata(&lock_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(ProofPoolError::Integrity(format!(
                        "{}: lockfile is a symlink or non-regular file",
                        lock_path.display()
                    )));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(ProofPoolError::Io(format!(
                    "stat {}: {e}",
                    lock_path.display()
                )));
            }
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
            .map_err(|e| ProofPoolError::Io(format!("open {}: {e}", lock_path.display())))?;
        let fmeta = file
            .metadata()
            .map_err(|e| ProofPoolError::Io(format!("fstat {}: {e}", lock_path.display())))?;
        if !fmeta.is_file() {
            return Err(ProofPoolError::Integrity(format!(
                "{}: opened lockfile is not a regular file",
                lock_path.display()
            )));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
            if fmeta.nlink() != 1 {
                return Err(ProofPoolError::Integrity(format!(
                    "{}: refusing hardlinked lockfile (nlink={})",
                    lock_path.display(),
                    fmeta.nlink()
                )));
            }
            let mode = fmeta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(ProofPoolError::Integrity(format!(
                    "{}: lockfile permissions {:04o} are too permissive (expected 0600)",
                    lock_path.display(),
                    mode
                )));
            }
        }

        let start = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { _file: file }),
                Err(std::fs::TryLockError::WouldBlock) => {
                    if start.elapsed() >= LOCK_WAIT {
                        return Err(ProofPoolError::Io(format!(
                            "proof pool {} is locked by another process",
                            pool_dir.display()
                        )));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(std::fs::TryLockError::Error(e)) => {
                    return Err(ProofPoolError::Io(format!(
                        "lock {}: {e}",
                        lock_path.display()
                    )));
                }
            }
        }
    }
}

/// Deterministic domain-bound AAD context and 32-byte digest binding every public field of a
/// sealed pool entry to its AEAD ciphertext.
fn entry_aad_binding(
    id: &str,
    variant: Variant,
    sha256_hex: &str,
    addr_hex: &str,
    receipt_sha256: &str,
    receipt_verified: bool,
) -> (Vec<u8>, [u8; 32]) {
    let mut ctx = Vec::with_capacity(256);
    let push_field = |buf: &mut Vec<u8>, bytes: &[u8]| {
        buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(bytes);
    };
    push_field(&mut ctx, id.as_bytes());
    push_field(&mut ctx, variant.to_string().as_bytes());
    push_field(&mut ctx, sha256_hex.as_bytes());
    push_field(&mut ctx, addr_hex.as_bytes());
    push_field(&mut ctx, receipt_sha256.as_bytes());
    ctx.push(u8::from(receipt_verified));
    let digest = sha256(&ctx);
    (ctx, digest)
}

fn validate_entry_id(id: &str) -> Result<(), ProofPoolError> {
    if id.is_empty() || id.len() > 64 {
        return Err(ProofPoolError::Integrity(format!(
            "invalid pool entry id length ({})",
            id.len()
        )));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ProofPoolError::Integrity(format!(
            "invalid pool entry id {id:?}: only [A-Za-z0-9_-] allowed"
        )));
    }
    Ok(())
}

fn validate_swap_tag(tag: &str) -> Result<String, ProofPoolError> {
    let t = tag.trim();
    if t.is_empty() || t.len() > 128 {
        return Err(ProofPoolError::InvalidInput(
            "swap_tag must be 1..=128 non-whitespace characters".to_string(),
        ));
    }
    if t.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ProofPoolError::InvalidInput(
            "swap_tag must not contain control characters".to_string(),
        ));
    }
    Ok(t.to_string())
}

fn generate_entry_id() -> Result<String, ProofPoolError> {
    let mut raw = [0u8; 16];
    getrandom::getrandom(&mut raw)
        .map_err(|e| ProofPoolError::Io(format!("random entry id: {e}")))?;
    Ok(hex::encode(raw))
}

fn decode_hex32_checked(label: &str, hex_str: &str) -> Result<[u8; 32], ProofPoolError> {
    let bytes = hex::decode(hex_str)
        .map_err(|e| ProofPoolError::Integrity(format!("{label}: {e}")))?;
    bytes
        .try_into()
        .map_err(|_| ProofPoolError::Integrity(format!("{label}: expected 32 bytes")))
}

/// Strictly verify `secret`, `sha256_hex`, and `addr_hex` consistency for `variant`.
/// Returns `(Secret, canonical_sha256_hex, canonical_addr_hex)`.
fn verify_secret_bindings(
    variant: Variant,
    secret_hex: &str,
    sha256_hex_in: &str,
    addr_hex_in: &str,
) -> Result<(Secret, String, String), ProofPoolError> {
    let secret = Secret::from_hex(secret_hex).map_err(|_| {
        ProofPoolError::InvalidInput(
            "secret_hex must be exactly 64 hex characters (32 bytes); value not shown".to_string(),
        )
    })?;
    if secret.is_public_test_vector() {
        return Err(ProofPoolError::PublicTestVector);
    }
    let want_sha = normalize_fixed_hex("sha256_hex", sha256_hex_in, 32)
        .map_err(ProofPoolError::InvalidInput)?;
    let want_addr = normalize_fixed_hex("addr_hex", addr_hex_in, 32)
        .map_err(ProofPoolError::InvalidInput)?;

    let actual_sha = hex::encode(secret.hashlock());
    if actual_sha != want_sha {
        return Err(ProofPoolError::HashMismatch {
            expected: want_sha,
            actual: actual_sha,
        });
    }
    let actual_addr = hex::encode(secret.authority(variant).0);
    if actual_addr != want_addr {
        return Err(ProofPoolError::AddrMismatch {
            expected: want_addr,
            actual: actual_addr,
        });
    }

    Ok((secret, actual_sha, actual_addr))
}

fn index_path(pool_dir: &Path) -> PathBuf {
    pool_dir.join(POOL_INDEX_FILE)
}

fn entries_dir(pool_dir: &Path) -> PathBuf {
    pool_dir.join(POOL_ENTRIES_DIR)
}

fn entry_file_path(pool_dir: &Path, id: &str) -> Result<PathBuf, ProofPoolError> {
    validate_entry_id(id)?;
    Ok(entries_dir(pool_dir).join(format!("{id}.json")))
}

fn validate_index(index: &PoolIndex) -> Result<(), ProofPoolError> {
    if index.schema != POOL_SCHEMA {
        return Err(ProofPoolError::Integrity(format!(
            "unsupported pool index schema {:?} (expected {:?})",
            index.schema, POOL_SCHEMA
        )));
    }
    let mut ids = HashSet::with_capacity(index.entries.len());
    let mut hashes = HashSet::with_capacity(index.entries.len());
    let mut addrs = HashSet::with_capacity(index.entries.len());
    for entry in &index.entries {
        validate_entry_id(&entry.id)?;
        validate_canonical_lower_fixed_hex("index.sha256_hex", &entry.sha256_hex, 32)
            .map_err(ProofPoolError::Integrity)?;
        validate_canonical_lower_fixed_hex("index.addr_hex", &entry.addr_hex, 32)
            .map_err(ProofPoolError::Integrity)?;
        validate_canonical_lower_fixed_hex("index.receipt_sha256", &entry.receipt_sha256, 32)
            .map_err(ProofPoolError::Integrity)?;
        if entry.consumed {
            if entry.consumed_at_unix.is_none() {
                return Err(ProofPoolError::Integrity(format!(
                    "consumed entry {} is missing consumed_at_unix",
                    entry.id
                )));
            }
            match &entry.swap_tag {
                Some(tag) => {
                    let _ = validate_swap_tag(tag).map_err(|e| {
                        ProofPoolError::Integrity(format!(
                            "consumed entry {} has invalid swap_tag: {e}",
                            entry.id
                        ))
                    })?;
                }
                None => {
                    return Err(ProofPoolError::Integrity(format!(
                        "consumed entry {} is missing swap_tag",
                        entry.id
                    )));
                }
            }
        } else if entry.consumed_at_unix.is_some() || entry.swap_tag.is_some() {
            return Err(ProofPoolError::Integrity(format!(
                "unconsumed entry {} must have consumed_at_unix=null and swap_tag=null",
                entry.id
            )));
        }

        if !ids.insert(entry.id.clone()) {
            return Err(ProofPoolError::Integrity(format!(
                "duplicate entry id {:?} in pool index",
                entry.id
            )));
        }
        if !hashes.insert(entry.sha256_hex.clone()) {
            return Err(ProofPoolError::Integrity(format!(
                "T9 invariant broken in pool index: duplicate sha256_hex {}",
                entry.sha256_hex
            )));
        }
        if !addrs.insert(entry.addr_hex.clone()) {
            return Err(ProofPoolError::Integrity(format!(
                "T9 invariant broken in pool index: duplicate addr_hex {}",
                entry.addr_hex
            )));
        }
    }
    Ok(())
}

/// Fail-closed index loader (C-1): returns `Ok(PoolIndex::default())` ONLY on
/// `ErrorKind::NotFound`, fails closed on all other I/O errors, and rejects symlinks/non-regular
/// files with `ProofPoolError::Integrity` so T9 tombstones can never be silently wiped.
fn load_index_if_exists(pool_dir: &Path) -> Result<PoolIndex, ProofPoolError> {
    let path = index_path(pool_dir);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(PoolIndex::default()),
        Err(e) => return Err(ProofPoolError::Io(format!("stat {}: {e}", path.display()))),
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(ProofPoolError::Integrity(format!(
                    "{}: refusing symlink or non-regular pool index file",
                    path.display()
                )));
            }
        }
    }
    let bytes =
        read_regular_file_bounded(&path, MAX_INDEX_FILE_BYTES).map_err(ProofPoolError::Io)?;
    let index: PoolIndex = serde_json::from_slice(&bytes)
        .map_err(|e| ProofPoolError::Json(format!("{}: {e}", path.display())))?;
    validate_index(&index)?;
    Ok(index)
}

fn save_index_atomic(pool_dir: &Path, index: &PoolIndex) -> Result<(), ProofPoolError> {
    validate_index(index)?;
    let bytes = serde_json::to_vec_pretty(index)
        .map_err(|e| ProofPoolError::Json(format!("serialize pool index: {e}")))?;
    atomic_write_0600(&index_path(pool_dir), &bytes).map_err(ProofPoolError::Io)
}

fn run_equiv_verifier(
    pool_dir: &Path,
    bin: &Path,
    runner: &mut dyn CommandRunner,
    variant: Variant,
    h: [u8; 32],
    a: [u8; 32],
    receipt_bytes: &[u8],
) -> Result<(), ProofPoolError> {
    let mut nonce = [0u8; 8];
    getrandom::getrandom(&mut nonce)
        .map_err(|e| ProofPoolError::Io(format!("random temp suffix: {e}")))?;
    let tmp_receipt = pool_dir.join(format!(
        ".equiv-verify.{}.{}.tmp",
        std::process::id(),
        hex::encode(nonce)
    ));
    atomic_write_new_0600(&tmp_receipt, receipt_bytes).map_err(ProofPoolError::Io)?;
    let step = Step::EquivVerify {
        bin: bin.to_path_buf(),
        variant,
        h,
        a,
        receipt: tmp_receipt.clone(),
    };
    let run_res = runner.run(&step);
    let _ = std::fs::remove_file(&tmp_receipt);

    let stdout = match run_res {
        Ok(StepOutput::Verified { stdout }) => stdout,
        Ok(_) => {
            return Err(ProofPoolError::EquivVerifyFailed(
                "runner returned unexpected output variant".to_string(),
            ));
        }
        Err(StockError::Command { detail, .. }) => {
            return Err(ProofPoolError::EquivVerifyFailed(detail));
        }
        Err(e) => return Err(ProofPoolError::EquivVerifyFailed(e.to_string())),
    };
    let image_id = parse_verify_output(&stdout, variant, &h, &a)
        .map_err(|e| ProofPoolError::EquivVerifyFailed(e.to_string()))?;
    if image_id != EQUIV_IMAGE_ID {
        return Err(ProofPoolError::EquivVerifyFailed(format!(
            "verifier reported image id {}, expected pinned {}",
            hex::encode(image_id),
            hex::encode(EQUIV_IMAGE_ID)
        )));
    }
    Ok(())
}

fn load_and_verify_sealed_entry(
    pool_dir: &Path,
    idx_entry: &PoolIndexEntry,
    passphrase: &Passphrase,
) -> Result<(SealedEntryFile, Zeroizing<String>), ProofPoolError> {
    let path = entry_file_path(pool_dir, &idx_entry.id)?;
    let raw = read_secret_file_0600(&path, MAX_ENTRY_FILE_BYTES).map_err(|e| {
        ProofPoolError::Integrity(format!(
            "sealed entry file for id {} failed 0600/regular-file check: {e}",
            idx_entry.id
        ))
    })?;
    let sealed: SealedEntryFile = serde_json::from_slice(&raw).map_err(|e| {
        ProofPoolError::Integrity(format!(
            "sealed entry file for id {} is not valid JSON: {e}",
            idx_entry.id
        ))
    })?;
    if sealed.id != idx_entry.id {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry id mismatch: file has {:?}, index has {:?}",
            sealed.id, idx_entry.id
        )));
    }
    if sealed.variant != idx_entry.variant {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry variant mismatch for id {}",
            idx_entry.id
        )));
    }
    if sealed.receipt_verified != idx_entry.receipt_verified {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry receipt_verified flag does not match index for id {}",
            idx_entry.id
        )));
    }
    validate_canonical_lower_fixed_hex("sealed.sha256_hex", &sealed.sha256_hex, 32)
        .map_err(ProofPoolError::Integrity)?;
    validate_canonical_lower_fixed_hex("sealed.addr_hex", &sealed.addr_hex, 32)
        .map_err(ProofPoolError::Integrity)?;
    validate_canonical_lower_bounded_hex(
        "sealed.receipt_hex",
        &sealed.receipt_hex,
        MAX_EQUIV_RECEIPT_BYTES,
    )
    .map_err(ProofPoolError::Integrity)?;

    if sealed.sha256_hex != idx_entry.sha256_hex {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry sha256_hex does not match index for id {}",
            idx_entry.id
        )));
    }
    if sealed.addr_hex != idx_entry.addr_hex {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry addr_hex does not match index for id {}",
            idx_entry.id
        )));
    }
    let decoded_receipt = hex::decode(&sealed.receipt_hex)
        .map_err(|e| ProofPoolError::Integrity(format!("receipt_hex decode: {e}")))?;
    let actual_receipt_sha = sha256_hex(&decoded_receipt);
    if actual_receipt_sha != idx_entry.receipt_sha256 {
        return Err(ProofPoolError::Integrity(format!(
            "sealed entry receipt_sha256 mismatch for id {}: expected {}, got {actual_receipt_sha}",
            idx_entry.id, idx_entry.receipt_sha256
        )));
    }

    let (aad_ctx, aad_digest) = entry_aad_binding(
        &idx_entry.id,
        idx_entry.variant,
        &idx_entry.sha256_hex,
        &idx_entry.addr_hex,
        &idx_entry.receipt_sha256,
        idx_entry.receipt_verified,
    );
    let secret = sealed
        .encrypted_secret
        .open_labeled(passphrase, aad_digest, AAD_LABEL_PROOF_POOL, &aad_ctx)
        .map_err(|e| match e {
            SwapFileError::WrongPassphrase => ProofPoolError::WrongPassphrase,
            SwapFileError::PublicSectionModified => ProofPoolError::Integrity(format!(
                "sealed entry AAD binding mismatch for id {}",
                idx_entry.id
            )),
            other => ProofPoolError::Integrity(format!(
                "decrypt sealed entry {}: {other}",
                idx_entry.id
            )),
        })?;

    if secret.is_public_test_vector() {
        return Err(ProofPoolError::PublicTestVector);
    }
    let actual_sha = hex::encode(secret.hashlock());
    if actual_sha != idx_entry.sha256_hex {
        return Err(ProofPoolError::HashMismatch {
            expected: idx_entry.sha256_hex.clone(),
            actual: actual_sha,
        });
    }
    let actual_addr = hex::encode(secret.authority(idx_entry.variant).0);
    if actual_addr != idx_entry.addr_hex {
        return Err(ProofPoolError::AddrMismatch {
            expected: idx_entry.addr_hex.clone(),
            actual: actual_addr,
        });
    }

    Ok((sealed, secret.stock_import_hex()))
}

/// Insert a pre-proved secret + equivalence receipt into the pool.
///
/// Recomputes `SHA256(secret)` and `Addr(secret)` locally, enforces `T9` anti-reuse across all
/// available AND consumed entries AND external `HashlockRegistry` files, verifies the zkVM
/// receipt unless explicitly opted out (`EquivVerifyMode::AllowUnverified`), encrypts the secret
/// at rest with Argon2id + XChaCha20-Poly1305 (`0600`), and updates `pool-index.json` atomically.
pub fn insert_entry(
    pool_dir: &Path,
    input: &PoolInsertInput,
    opts: PoolInsertOptions<'_>,
) -> Result<PoolIndexEntry, ProofPoolError> {
    let (secret, sha256_hex_clean, addr_hex_clean) = verify_secret_bindings(
        input.variant,
        input.secret_hex.as_str(),
        &input.sha256_hex,
        &input.addr_hex,
    )?;
    let clean_receipt_hex =
        normalize_bounded_hex("receipt_hex", &input.receipt_hex, MAX_EQUIV_RECEIPT_BYTES)
            .map_err(ProofPoolError::InvalidInput)?;
    let decoded_receipt = hex::decode(&clean_receipt_hex)
        .map_err(|e| ProofPoolError::InvalidInput(format!("receipt_hex decode: {e}")))?;
    let receipt_sha256 = sha256_hex(&decoded_receipt);
    let hashlock_bytes = secret.hashlock();
    let addr_bytes = secret.authority(input.variant).0;

    let _lock = PoolLock::acquire(pool_dir)?;
    create_dir_0700(&entries_dir(pool_dir)).map_err(ProofPoolError::Io)?;

    // Check external HashlockRegistry files BEFORE inserting.
    for reg in opts.registries {
        match reg.contains(&hashlock_bytes) {
            Ok(true) => return Err(ProofPoolError::DuplicateHashlock(sha256_hex_clean)),
            Ok(false) => {}
            Err(e) => {
                return Err(ProofPoolError::Io(format!(
                    "check hashlock registry {}: {e}",
                    reg.path().display()
                )));
            }
        }
    }

    let mut index = load_index_if_exists(pool_dir)?;
    for existing in &index.entries {
        if existing.sha256_hex == sha256_hex_clean {
            return Err(ProofPoolError::DuplicateHashlock(sha256_hex_clean));
        }
        if existing.addr_hex == addr_hex_clean {
            return Err(ProofPoolError::DuplicateAuthority(addr_hex_clean));
        }
    }

    let receipt_verified = match opts.verify {
        EquivVerifyMode::Verify { bin, runner } => {
            run_equiv_verifier(
                pool_dir,
                bin,
                runner,
                input.variant,
                hashlock_bytes,
                addr_bytes,
                &decoded_receipt,
            )?;
            true
        }
        EquivVerifyMode::AllowUnverified => false,
    };

    let id = loop {
        let candidate = generate_entry_id()?;
        if !index.entries.iter().any(|e| e.id == candidate) {
            break candidate;
        }
    };

    let (aad_ctx, aad_digest) = entry_aad_binding(
        &id,
        input.variant,
        &sha256_hex_clean,
        &addr_hex_clean,
        &receipt_sha256,
        receipt_verified,
    );
    let encrypted_secret = EncryptedSecret::seal_labeled(
        &secret,
        opts.passphrase,
        opts.kdf,
        aad_digest,
        AAD_LABEL_PROOF_POOL,
        &aad_ctx,
    )
    .map_err(|e| ProofPoolError::Integrity(format!("seal secret: {e}")))?;

    let sealed_path = entry_file_path(pool_dir, &id)?;
    let sealed = SealedEntryFile {
        id: id.clone(),
        variant: input.variant,
        encrypted_secret,
        sha256_hex: sha256_hex_clean.clone(),
        addr_hex: addr_hex_clean.clone(),
        receipt_hex: clean_receipt_hex,
        receipt_verified,
    };
    let sealed_bytes = serde_json::to_vec_pretty(&sealed)
        .map_err(|e| ProofPoolError::Json(format!("serialize sealed entry: {e}")))?;
    atomic_write_new_0600(&sealed_path, &sealed_bytes).map_err(ProofPoolError::Io)?;

    let public_entry = PoolIndexEntry {
        id,
        variant: input.variant,
        sha256_hex: sha256_hex_clean,
        addr_hex: addr_hex_clean,
        receipt_sha256,
        receipt_verified,
        created_at_unix: system_now_unix(),
        consumed: false,
        consumed_at_unix: None,
        swap_tag: None,
    };
    index.entries.push(public_entry.clone());
    if let Err(e) = save_index_atomic(pool_dir, &index) {
        let _ = std::fs::remove_file(&sealed_path);
        return Err(e);
    }

    Ok(public_entry)
}

fn select_available_position(
    entries: &[PoolIndexEntry],
    variant: Variant,
    allow_unverified_receipt: bool,
) -> Result<usize, ProofPoolError> {
    let mut saw_unverified = false;
    for (idx, e) in entries.iter().enumerate() {
        if !e.consumed && e.variant == variant {
            if e.receipt_verified || allow_unverified_receipt {
                return Ok(idx);
            }
            saw_unverified = true;
        }
    }
    if saw_unverified {
        Err(ProofPoolError::UnverifiedReceipt)
    } else {
        Err(ProofPoolError::PoolEmpty { variant })
    }
}

/// Atomically burn and return the next unconsumed pool entry for `variant`.
///
/// Burn-before-return sequence:
/// 1. Acquires exclusive `pool.lock`.
/// 2. Selects an available entry (refusing unverified entries unless `opts.allow_unverified_receipt`).
/// 3. Loads (`0600`, `nlink == 1`, non-symlink), decrypts, and cryptographically verifies the
///    sealed entry (`SHA256(s)`, `Addr(s)`, `receipt_sha256`, AEAD AAD binding).
/// 4. Atomically checks and records the hashlock across all `opts.registries` (`T9`).
/// 5. Marks `consumed = true`, `consumed_at_unix`, and `swap_tag` in `pool-index.json` and
///    atomically flushes + renames `pool-index.json` to disk FIRST.
/// 6. Deletes `entries/<id>.json` and syncs `entries/` BEFORE returning the entry.
pub fn pop_next(
    pool_dir: &Path,
    variant: Variant,
    swap_tag: &str,
    opts: &PoolAccessOptions<'_>,
) -> Result<PoppedPoolEntry, ProofPoolError> {
    let swap_tag = validate_swap_tag(swap_tag)?;
    let _lock = PoolLock::acquire(pool_dir)?;
    let mut index = load_index_if_exists(pool_dir)?;

    let pos = select_available_position(&index.entries, variant, opts.allow_unverified_receipt)?;
    let snapshot_entry = index.entries[pos].clone();
    let (sealed, clean_secret_hex) =
        load_and_verify_sealed_entry(pool_dir, &snapshot_entry, opts.passphrase)?;
    let sealed_path = entry_file_path(pool_dir, &snapshot_entry.id)?;
    let hashlock_bytes = decode_hex32_checked("sha256_hex", &snapshot_entry.sha256_hex)?;

    // Register in all external T9 HashlockRegistries BEFORE burning/returning.
    if let Err((idx, err)) = HashlockRegistry::register_all(opts.registries, &hashlock_bytes) {
        return match err {
            SwapFileError::HashlockReused => {
                Err(ProofPoolError::DuplicateHashlock(snapshot_entry.sha256_hex))
            }
            other => Err(ProofPoolError::Io(format!(
                "register hashlock in {}: {other}",
                opts.registries[idx].path().display()
            ))),
        };
    }

    let consumed_at_unix = system_now_unix();
    index.entries[pos].consumed = true;
    index.entries[pos].consumed_at_unix = Some(consumed_at_unix);
    index.entries[pos].swap_tag = Some(swap_tag.clone());

    // Burn-before-return step 1: durably commit consumed state to pool-index.json first.
    save_index_atomic(pool_dir, &index)?;

    // Burn-before-return step 2: remove sealed secret file from disk before returning.
    match std::fs::remove_file(&sealed_path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(ProofPoolError::Io(format!(
                "entry {} marked consumed in index, but failed to delete {}: {e}",
                snapshot_entry.id,
                sealed_path.display()
            )));
        }
    }
    sync_dir(&entries_dir(pool_dir)).map_err(ProofPoolError::Io)?;

    Ok(PoppedPoolEntry {
        id: snapshot_entry.id,
        variant: snapshot_entry.variant,
        secret_hex: clean_secret_hex,
        sha256_hex: snapshot_entry.sha256_hex,
        addr_hex: snapshot_entry.addr_hex,
        receipt_hex: sealed.receipt_hex,
        receipt_sha256: snapshot_entry.receipt_sha256,
        receipt_verified: snapshot_entry.receipt_verified,
        swap_tag,
        consumed_at_unix,
    })
}

/// Read-only verification of the next available entry for `variant` without consuming it
/// and without returning any secret material.
pub fn peek_check(
    pool_dir: &Path,
    variant: Variant,
    opts: &PoolAccessOptions<'_>,
) -> Result<PoolIndexEntry, ProofPoolError> {
    let _lock = PoolLock::acquire(pool_dir)?;
    let index = load_index_if_exists(pool_dir)?;
    let pos = select_available_position(&index.entries, variant, opts.allow_unverified_receipt)?;
    let entry = &index.entries[pos];
    let (_sealed, _clean_secret) =
        load_and_verify_sealed_entry(pool_dir, entry, opts.passphrase)?;
    Ok(entry.clone())
}

/// Return public counts of available and consumed entries per variant with zero secret exposure.
/// Acquires `PoolLock` whenever `pool_dir` already exists to prevent torn reads (L-2).
pub fn pool_status(pool_dir: &Path) -> Result<PoolStatus, ProofPoolError> {
    match std::fs::symlink_metadata(pool_dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PoolStatus {
                schema: POOL_SCHEMA.to_string(),
                total: 0,
                available: 0,
                available_verified: 0,
                available_unverified: 0,
                consumed: 0,
                raw: VariantPoolCounts::default(),
                stock: VariantPoolCounts::default(),
            });
        }
        Err(e) => {
            return Err(ProofPoolError::Io(format!(
                "stat {}: {e}",
                pool_dir.display()
            )));
        }
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ProofPoolError::Integrity(format!(
                    "{}: pool_dir is a symlink or not a directory",
                    pool_dir.display()
                )));
            }
        }
    }

    let _lock = PoolLock::acquire(pool_dir)?;
    let index = load_index_if_exists(pool_dir)?;
    let mut raw = VariantPoolCounts::default();
    let mut stock = VariantPoolCounts::default();
    for entry in &index.entries {
        let bucket = match entry.variant {
            Variant::Raw => &mut raw,
            Variant::Stock => &mut stock,
        };
        if entry.consumed {
            bucket.consumed += 1;
        } else {
            bucket.available += 1;
            if entry.receipt_verified {
                bucket.available_verified += 1;
            } else {
                bucket.available_unverified += 1;
            }
        }
    }
    let available = raw.available + stock.available;
    let available_verified = raw.available_verified + stock.available_verified;
    let available_unverified = raw.available_unverified + stock.available_unverified;
    let consumed = raw.consumed + stock.consumed;
    Ok(PoolStatus {
        schema: index.schema,
        total: available + consumed,
        available,
        available_verified,
        available_unverified,
        consumed,
        raw,
        stock,
    })
}

/// Remove any leftover or orphaned secret files under `entries/` for already-consumed or
/// unindexed entries while PERMANENTLY preserving all consumed `sha256_hex` and `addr_hex`
/// tombstones in `pool-index.json` so `T9` anti-reuse is never weakened.
pub fn prune_consumed(pool_dir: &Path) -> Result<PruneReport, ProofPoolError> {
    let _lock = PoolLock::acquire(pool_dir)?;
    let index = load_index_if_exists(pool_dir)?;
    let active_ids: HashSet<&str> = index
        .entries
        .iter()
        .filter(|e| !e.consumed)
        .map(|e| e.id.as_str())
        .collect();
    let retained_consumed_tombstones = index.entries.iter().filter(|e| e.consumed).count();
    let available_entries = active_ids.len();

    let mut removed_entry_files = 0usize;
    let dir = entries_dir(pool_dir);
    match std::fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(ProofPoolError::Io(format!("stat {}: {e}", dir.display()))),
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ProofPoolError::Integrity(format!(
                    "{}: entries path is a symlink or not a directory",
                    dir.display()
                )));
            }
            let rd = std::fs::read_dir(&dir)
                .map_err(|e| ProofPoolError::Io(format!("read {}: {e}", dir.display())))?;
            for item in rd {
                let item = item.map_err(|e| {
                    ProofPoolError::Io(format!("read dir {}: {e}", dir.display()))
                })?;
                let ft = item.file_type().map_err(|e| {
                    ProofPoolError::Io(format!("file_type {}: {e}", item.path().display()))
                })?;
                if ft.is_symlink() {
                    return Err(ProofPoolError::Integrity(format!(
                        "{}: unexpected symlink inside proof pool entries directory",
                        item.path().display()
                    )));
                }
                if !ft.is_file() {
                    continue;
                }
                let path = item.path();
                let keep = item
                    .file_name()
                    .to_str()
                    .and_then(|name| name.strip_suffix(".json"))
                    .is_some_and(|id| active_ids.contains(id));
                if !keep {
                    std::fs::remove_file(&path).map_err(|e| {
                        ProofPoolError::Io(format!("remove {}: {e}", path.display()))
                    })?;
                    removed_entry_files += 1;
                }
            }
            if removed_entry_files > 0 {
                sync_dir(&dir).map_err(ProofPoolError::Io)?;
            }
        }
    }

    Ok(PruneReport {
        removed_entry_files,
        retained_consumed_tombstones,
        available_entries,
    })
}
