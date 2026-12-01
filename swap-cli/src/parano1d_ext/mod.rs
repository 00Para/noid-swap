//! Parano1d protocol extensions for `swap-cli` (Part B):
//!
//! - [`preflight`]: Parano1d contract protocol & node health preflight (`paranoid_getContractProtocol`,
//!   `paranoid_getPeerCount`, `paranoid_getNodeStatus`, `paranoid_getChainInfo`).
//! - [`receipts`]: Portable Parano1d contract receipts (`walletWatchObject`, `walletListObjectReceipts`,
//!   `exportObjectReceipt`, `verifyObjectReceipt`, `walletImportObjectReceipt`) with strict
//!   `1,110,624`-byte decoded bounds and SHA-256 tamper-checked `.noid-receipt.json` archives.
//! - [`proof_pool`]: Pre-proved `SHA256(s) <-> Addr(s)` equivalence proof pool with strict `T9`
//!   one-time anti-reuse enforcement and atomic burn-before-return pops.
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

/// Validate and normalize an exact-length hex string (optional `0x`/`0X` prefix, surrounding
/// whitespace trimmed) into lowercase hex without prefix.
pub(crate) fn normalize_fixed_hex(label: &str, text: &str, exact_bytes: usize) -> Result<String, String> {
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
pub(crate) fn normalize_bounded_hex(label: &str, text: &str, max_bytes: usize) -> Result<String, String> {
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

/// Read a file into memory with a strict upper bound so untrusted files cannot cause OOM.
pub(crate) fn read_file_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if let Ok(meta) = file.metadata() {
        if meta.len() > max_bytes as u64 {
            return Err(format!(
                "{}: file size {} bytes exceeds limit of {max_bytes} bytes",
                path.display(),
                meta.len()
            ));
        }
    }
    let mut buf = Vec::new();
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

/// Create a directory (and parents if needed), setting mode `0o700` on Unix for the leaf directory.
pub(crate) fn create_dir_0700(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("create {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod 0700 {}: {e}", path.display()))?;
    }
    Ok(())
}

fn parent_dir(path: &Path) -> &Path {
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
        .ok_or_else(|| format!("{}: invalid target filename", path.display()))?;
    Ok(parent_dir(path).join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        hex::encode(nonce)
    )))
}

#[cfg(unix)]
pub(crate) fn sync_dir(dir: &Path) -> Result<(), String> {
    let f = std::fs::File::open(dir).map_err(|e| format!("open dir {}: {e}", dir.display()))?;
    f.sync_all()
        .map_err(|e| format!("sync dir {}: {e}", dir.display()))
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
    }
    opts.open(path)
}

/// Atomically replace `path` with `bytes`: create uniquely-named temp file (`0600` on Unix),
/// write + `fsync`, atomic `rename`, and `fsync` parent directory.
pub(crate) fn atomic_write_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = unique_tmp_path(path)?;
    let write_res = (|| -> Result<(), String> {
        let mut f = open_new_0600(&tmp).map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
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
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    sync_dir(parent_dir(path))?;
    Ok(())
}

/// Atomically create a NEW file at `path` (`0600` on Unix) without ever overwriting an existing file.
pub(crate) fn atomic_write_new_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if path.exists() {
        return Err(format!("{} already exists; refusing to overwrite", path.display()));
    }
    let tmp = unique_tmp_path(path)?;
    let write_res = (|| -> Result<(), String> {
        let mut f = open_new_0600(&tmp).map_err(|e| format!("create temp {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .map_err(|e| format!("write temp {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("fsync temp {}: {e}", tmp.display()))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    match std::fs::hard_link(&tmp, path) {
        Ok(()) => {
            if let Err(e) = std::fs::remove_file(&tmp) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!(
                        "{} written, but temp {} could not be removed: {e}",
                        path.display(),
                        tmp.display()
                    ));
                }
            }
            sync_dir(parent_dir(path))?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = std::fs::remove_file(&tmp);
            Err(format!("{} already exists; refusing to overwrite", path.display()))
        }
        Err(_) => {
            // Fallback when hard links are unsupported: exclusive create_new directly.
            let _ = std::fs::remove_file(&tmp);
            let mut f = open_new_0600(path).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    format!("{} already exists; refusing to overwrite", path.display())
                } else {
                    format!("create {}: {e}", path.display())
                }
            })?;
            f.write_all(bytes)
                .map_err(|e| format!("write {}: {e}", path.display()))?;
            f.sync_all()
                .map_err(|e| format!("fsync {}: {e}", path.display()))?;
            sync_dir(parent_dir(path))?;
            Ok(())
        }
    }
}

/// Redact URL to `scheme://host[:port]` (strips credentials, path, query, fragment).
pub(crate) fn redact_url(url: &str) -> String {
    let trimmed = url.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return "<redacted-url>".to_string();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or(authority);
    format!("{}://{host}", scheme.to_ascii_lowercase())
}
