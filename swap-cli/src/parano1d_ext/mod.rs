//! Parano1d protocol extensions for `swap-cli` (Part B):
//!
//! - [`preflight`]: Parano1d contract protocol & node health preflight (`paranoid_getContractProtocol`,
//!   `paranoid_getPeerCount`, `paranoid_getNodeStatus`, `paranoid_getChainInfo`, plus optional
//!   fee/mempool telemetry).
//! - [`receipts`]: Portable Parano1d contract receipts (`walletWatchObject`, `walletListObjectReceipts`,
//!   `exportObjectReceipt`, `verifyObjectReceipt`, `walletImportObjectReceipt`) with strict
//!   `1,110,624`-byte decoded bounds, binary `O1OBJRC4`/`O1OBJRC5` parsing, and SHA-256 tamper-checked
//!   `.noid-receipt.json` archives.
//! - [`proof_pool`]: Pre-proved `SHA256(s) <-> Addr(s)` equivalence proof pool with Argon2id +
//!   XChaCha20-Poly1305 encryption at rest, `HashlockRegistry` + tombstoned `T9` one-time
//!   anti-reuse enforcement, explicit zkVM verification gating, and atomic burn-before-return pops.
//! - [`mempool_diag`]: Pure read-only secondary diagnostic client and offline parser for Noidium's
//!   contract mempool endpoint (never authoritative for swap safety gates).
//! - [`cli`]: Standalone subcommand dispatch for `noid-preflight`, `noid-receipt`, `proof-pool`,
//!   and `noid-mempool-diag`.

pub mod cli;
pub mod mempool_diag;
pub mod preflight;
pub mod proof_pool;
pub mod receipts;

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};

use zeroize::Zeroizing;

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0x0100;

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
pub(crate) const UNIX_O_NONBLOCK: i32 = 0x0004;

#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86")))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0o400000;

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0o100000;

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")
))]
pub(crate) const UNIX_O_NONBLOCK: i32 = 0o4000;

#[cfg(all(
    unix,
    not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")
        )
    ))
))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0;

#[cfg(all(
    unix,
    not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")
        )
    ))
))]
pub(crate) const UNIX_O_NONBLOCK: i32 = 0;

#[cfg(unix)]
pub(crate) fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: POSIX `geteuid()` has no preconditions, never fails, and returns `uid_t` (`u32`).
    unsafe { geteuid() }
}

/// Current Unix timestamp in seconds.
pub(crate) fn system_now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Lowercase SHA-256 hex digest of `bytes`.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(crate::secret::sha256(bytes))
}

fn is_lower_hex_byte(b: u8) -> bool {
    matches!(b, b'0'..=b'9' | b'a'..=b'f')
}

/// Validate strict canonical lowercase hex of exact byte length `exact_bytes`
/// (no `0x` prefix, no uppercase letters, no whitespace).
pub(crate) fn validate_canonical_lower_fixed_hex(
    label: &str,
    text: &str,
    exact_bytes: usize,
) -> Result<(), String> {
    let want_chars = exact_bytes
        .checked_mul(2)
        .ok_or_else(|| format!("{label}: byte size overflow"))?;
    if text.len() != want_chars {
        return Err(format!(
            "{label}: expected canonical {want_chars}-char lowercase hex ({exact_bytes} bytes), got {} chars",
            text.len()
        ));
    }
    if !text.bytes().all(is_lower_hex_byte) {
        return Err(format!(
            "{label}: must be canonical lowercase hex without 0x prefix or whitespace"
        ));
    }
    Ok(())
}

/// Validate strict canonical lowercase hex of non-empty even length up to `max_bytes`
/// (no `0x` prefix, no uppercase letters, no whitespace).
pub(crate) fn validate_canonical_lower_bounded_hex(
    label: &str,
    text: &str,
    max_bytes: usize,
) -> Result<(), String> {
    if text.is_empty() {
        return Err(format!("{label}: hex string must not be empty"));
    }
    if text.len() % 2 != 0 {
        return Err(format!("{label}: hex string has odd length ({})", text.len()));
    }
    let max_chars = max_bytes
        .checked_mul(2)
        .ok_or_else(|| format!("{label}: max byte size overflow"))?;
    if text.len() > max_chars {
        return Err(format!(
            "{label}: decoded size {} bytes exceeds maximum {max_bytes} bytes",
            text.len() / 2
        ));
    }
    if !text.bytes().all(is_lower_hex_byte) {
        return Err(format!(
            "{label}: must be canonical lowercase hex without 0x prefix or whitespace"
        ));
    }
    Ok(())
}

/// Validate and normalize an exact-length hex string (optional `0x`/`0X` prefix, surrounding
/// whitespace trimmed) into lowercase hex without prefix.
pub(crate) fn normalize_fixed_hex(
    label: &str,
    text: &str,
    exact_bytes: usize,
) -> Result<String, String> {
    let trimmed = text.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    let want_chars = exact_bytes
        .checked_mul(2)
        .ok_or_else(|| format!("{label}: byte size overflow"))?;
    if stripped.len() != want_chars {
        return Err(format!(
            "{label}: expected {want_chars} hex characters ({exact_bytes} bytes), got {}",
            stripped.len()
        ));
    }
    if !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("{label}: contains non-hex characters"));
    }
    Ok(stripped.to_ascii_lowercase())
}

/// Validate and normalize a non-empty, even-length, bounded hex string (optional `0x`/`0X`
/// prefix, surrounding whitespace trimmed) into lowercase hex without prefix.
/// Enforces `max_bytes` BEFORE decoding or allocating full binary output.
pub(crate) fn normalize_bounded_hex(
    label: &str,
    text: &str,
    max_bytes: usize,
) -> Result<String, String> {
    let trimmed = text.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if stripped.is_empty() {
        return Err(format!("{label}: hex string must not be empty"));
    }
    if stripped.len() % 2 != 0 {
        return Err(format!(
            "{label}: hex string has odd length ({})",
            stripped.len()
        ));
    }
    let max_chars = max_bytes
        .checked_mul(2)
        .ok_or_else(|| format!("{label}: max byte size overflow"))?;
    if stripped.len() > max_chars {
        return Err(format!(
            "{label}: decoded size {} bytes exceeds maximum {max_bytes} bytes",
            stripped.len() / 2
        ));
    }
    if !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("{label}: contains non-hex characters"));
    }
    Ok(stripped.to_ascii_lowercase())
}

fn open_regular_file_checked_io(
    path: &Path,
    require_secret_0600: bool,
) -> Result<Option<(std::fs::File, std::fs::Metadata)>, String> {
    #[cfg(unix)]
    let fallback_lmeta = if UNIX_O_NOFOLLOW == 0 {
        let lmeta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!(
                "{}: refusing symlink or non-regular file",
                path.display()
            ));
        }
        Some(lmeta)
    } else {
        None
    };

    #[cfg(not(unix))]
    {
        let lmeta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            return Err(format!(
                "{}: refusing symlink or non-regular file",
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
    let file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            if std::fs::symlink_metadata(path)
                .is_ok_and(|m| m.file_type().is_symlink() || !m.is_file())
            {
                return Err(format!(
                    "{}: refusing symlink or non-regular file",
                    path.display()
                ));
            }
            return Err(format!("{}: {e}", path.display()));
        }
    };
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
                    "{}: file changed concurrently while opening (refusing TOCTOU race)",
                    path.display()
                ));
            }
        }
        if require_secret_0600 {
            if fmeta.nlink() != 1 {
                return Err(format!(
                    "{}: refusing hardlinked secret file (nlink={}, expected 1)",
                    path.display(),
                    fmeta.nlink()
                ));
            }
            let euid = current_euid();
            if fmeta.uid() != euid {
                return Err(format!(
                    "{}: secret file owner uid {} does not match current euid {euid}",
                    path.display(),
                    fmeta.uid()
                ));
            }
            let mode = fmeta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(format!(
                    "{}: secret file permissions {:04o} are too permissive (expected 0600; no group/other access)",
                    path.display(),
                    mode
                ));
            }
        }
    }
    #[cfg(not(unix))]
    let _ = require_secret_0600;

    Ok(Some((file, fmeta)))
}

fn open_regular_file_checked(
    path: &Path,
    require_secret_0600: bool,
) -> Result<(std::fs::File, std::fs::Metadata), String> {
    match open_regular_file_checked_io(path, require_secret_0600)? {
        Some(found) => Ok(found),
        None => Err(format!("{}: file not found", path.display())),
    }
}

fn read_checked_file_bounded(
    path: &Path,
    file: std::fs::File,
    fmeta: std::fs::Metadata,
    max_bytes: usize,
) -> Result<Zeroizing<Vec<u8>>, String> {
    if fmeta.len() > max_bytes as u64 {
        return Err(format!(
            "{}: file size {} bytes exceeds limit of {max_bytes} bytes",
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
            "{}: file exceeds limit of {max_bytes} bytes",
            path.display()
        ));
    }
    Ok(buf)
}

/// Read a regular (non-symlink, non-FIFO, non-directory) file into memory with a strict upper bound.
/// Buffers are zeroized automatically if an oversize or read error occurs.
pub(crate) fn read_regular_file_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let (file, fmeta) = open_regular_file_checked(path, false)?;
    let mut buf = read_checked_file_bounded(path, file, fmeta, max_bytes)?;
    Ok(std::mem::take(&mut *buf))
}

/// Read a secret file (`0600` or stricter, `uid == geteuid()`, `nlink == 1`, non-symlink regular
/// file) with a strict upper bound into a `Zeroizing<Vec<u8>>` buffer (automatically wiped on drop
/// or oversize error).
pub(crate) fn read_secret_file_0600(
    path: &Path,
    max_bytes: usize,
) -> Result<Zeroizing<Vec<u8>>, String> {
    let (file, fmeta) = open_regular_file_checked(path, true)?;
    read_checked_file_bounded(path, file, fmeta, max_bytes)
}

/// Like [`read_secret_file_0600`], returning `Ok(None)` when `path` does not exist.
pub(crate) fn read_secret_file_0600_if_exists(
    path: &Path,
    max_bytes: usize,
) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    match open_regular_file_checked_io(path, true)? {
        Some((file, fmeta)) => read_checked_file_bounded(path, file, fmeta, max_bytes).map(Some),
        None => Ok(None),
    }
}

/// Create a directory (and parents if needed) with mode `0o700` on Unix, rejecting symlinks,
/// non-directories, and any existing directory with group/other permissions (`mode & 0o077 != 0`).
pub(crate) fn create_dir_0700(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "{}: refusing symlink or non-directory path",
                    path.display()
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let mode = meta.permissions().mode() & 0o777;
                if mode & 0o077 != 0 {
                    return Err(format!(
                        "{}: directory permissions {:04o} are too permissive (expected 0700; no group/other access)",
                        path.display(),
                        mode
                    ));
                }
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt as _;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(path)
                    .map_err(|err| format!("create {}: {err}", path.display()))?;
            }
            #[cfg(not(unix))]
            {
                std::fs::create_dir_all(path)
                    .map_err(|err| format!("create {}: {err}", path.display()))?;
            }
            let meta = std::fs::symlink_metadata(path)
                .map_err(|err| format!("stat {}: {err}", path.display()))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "{}: created path is not a regular directory",
                    path.display()
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let mode = meta.permissions().mode() & 0o777;
                if mode & 0o077 != 0 {
                    return Err(format!(
                        "{}: directory permissions {:04o} are too permissive (expected 0700)",
                        path.display(),
                        mode
                    ));
                }
            }
            Ok(())
        }
        Err(e) => Err(format!("stat {}: {e}", path.display())),
    }
}

pub(crate) fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    }
}

fn unique_tmp_path(path: &Path) -> Result<PathBuf, String> {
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

#[cfg(unix)]
fn dir_sync_unsupported(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::Unsupported | std::io::ErrorKind::InvalidInput
    )
}

#[cfg(unix)]
pub(crate) fn sync_dir(dir: &Path) -> Result<(), String> {
    let f = std::fs::File::open(dir).map_err(|e| format!("open dir {}: {e}", dir.display()))?;
    match f.sync_all() {
        Ok(()) => Ok(()),
        Err(e) if dir_sync_unsupported(&e) => Ok(()),
        Err(e) => Err(format!("sync dir {}: {e}", dir.display())),
    }
}

#[cfg(not(unix))]
pub(crate) fn sync_dir(_dir: &Path) -> Result<(), String> {
    Ok(())
}

fn open_new_0600(path: &Path) -> Result<std::fs::File, std::io::Error> {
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

/// Pre-validate that `path` is a valid, non-existent new-file target inside an existing,
/// non-symlink writable parent directory BEFORE executing an irreversible operation (e.g.
/// burning a proof-pool entry).
pub(crate) fn precheck_new_output_file(path: &Path) -> Result<(), String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty());
    if name.is_none() {
        return Err(format!("{}: invalid target filename", path.display()));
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
    let parent = parent_dir(path);
    let pmeta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("parent directory {}: {e}", parent.display()))?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "parent directory {} is not a regular directory",
            parent.display()
        ));
    }
    let probe = unique_tmp_path(path)?;
    let probe_file = open_new_0600(&probe).map_err(|e| {
        format!(
            "parent directory {} is not writable: {e}",
            parent.display()
        )
    })?;
    drop(probe_file);
    std::fs::remove_file(&probe).map_err(|e| {
        format!(
            "cleanup write probe {} failed: {e}",
            probe.display()
        )
    })?;
    Ok(())
}

/// Atomically replace `path` with `bytes`: verify non-symlink regular parent directory and
/// target (failing closed on stat errors other than `NotFound`), create uniquely-named temp
/// file (`0600` on Unix), write + `fsync`, atomic `rename`, and `fsync` parent directory.
pub(crate) fn atomic_write_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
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
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("stat {}: {e}", path.display())),
    }
    let tmp = unique_tmp_path(path)?;
    let write_res = (|| -> Result<(), String> {
        let mut f =
            open_new_0600(&tmp).map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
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
    sync_dir(parent_dir(path))?;
    Ok(())
}

/// Atomically create a NEW file at `path` (`0600` on Unix) without ever overwriting an existing
/// file or symlink. Propagates temporary-file cleanup errors and unlinks partial targets on
/// fallback write/sync failure.
pub(crate) fn atomic_write_new_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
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
    let tmp = unique_tmp_path(path)?;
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
        let mut f =
            open_new_0600(&tmp).map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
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
            sync_dir(parent_dir(path))?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(format!(
            "{} already exists; refusing to overwrite{removal}",
            path.display()
        )),
        Err(_) => {
            if !removal.is_empty() {
                return Err(format!("{} was not written{removal}", path.display()));
            }
            // Fallback when hard links are unsupported: exclusive create_new directly.
            let mut f = open_new_0600(path).map_err(|e| {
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
                    Err(rm) => format!("; partial file {} could not be removed ({rm})", path.display()),
                };
                return Err(format!("{e}{unlink_note}"));
            }
            sync_dir(parent_dir(path))?;
            Ok(())
        }
    }
}

/// Redact URL to `scheme://host[:port]` (strips credentials, path, query, fragment, backslashes,
/// and rejects/redacts malformed authorities, `@` after delimiters, and control characters so
/// logs/errors are never injected or credential-leaked).
pub(crate) fn redact_url(url: &str) -> String {
    crate::watch::http::redact_url_for_error(url)
}

#[cfg(test)]
mod tests {
    use super::redact_url;

    #[test]
    fn redact_url_never_leaks_credentials_with_delimiters_or_malformed_authority() {
        for secret_url in [
            "https://alice:TOPSECRET#1@mempool.space/signet/api",
            "https://alice:TOPSECRET/x@mempool.space/signet/api",
            "https://alice:TOPSECRET?x@mempool.space/signet/api",
            "https://alice:TOPSECRET\\x@mempool.space/signet/api",
            "https://user:APIKEY/signet/api",
        ] {
            let out = redact_url(secret_url);
            assert_eq!(out, "<redacted-url>", "url={secret_url} got={out}");
            assert!(!out.contains("TOPSECRET"), "{out}");
            assert!(!out.contains("APIKEY"), "{out}");
        }
        assert_eq!(
            redact_url("https://alice:TOPSECRET@mempool.space/signet/api?key=LEAK"),
            "https://mempool.space"
        );
        assert_eq!(
            redact_url("http://127.0.0.1:8545/v1/SECRET_KEY"),
            "http://127.0.0.1:8545"
        );
    }
}
