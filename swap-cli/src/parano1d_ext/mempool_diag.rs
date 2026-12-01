//! Secondary contract mempool propagation diagnostic client (B6).
//!
//! Pure read-only diagnostic client for `https://api.noidium.com/v1/mempool?kind=contract`
//! and strict offline parser [`parse_noidium_contract_mempool`].
//!
//! **NEVER authoritative:** Every [`MempoolDiagReport`] unconditionally sets
//! `authoritative = false` and `advisory = "Diagnostic only — never authoritative for swap safety gates"`.
//!
//! Security constraints:
//! - Strict `https://` URL enforcement (no plain HTTP, no credentials in URL, no control chars).
//! - No redirects (`--max-redirs 0`, no `-L`, `--proto =https`, `--proto-redir =https`, `-q`).
//! - Default 10-second timeout + hard watchdog kill.
//! - Hard `512 KiB` response body cap enforced in BOTH HTTP transport and offline parser.
//! - Optional `NOIDIUM_API_KEY` Bearer header is attached ONLY when the parsed URL targets
//!   `https://api.noidium.com` (default port 443), passed via `curl -K -` stdin (never in
//!   process argv, never in child environment, never logged or echoed in errors).

use std::fmt;
use std::io::{Read as _, Write as _};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

use crate::watch::exec::default_program;

use super::{normalize_fixed_hex, redact_url};

/// Default Noidium contract mempool endpoint.
pub const DEFAULT_NOIDIUM_MEMPOOL_URL: &str = "https://api.noidium.com/v1/mempool?kind=contract";

/// Exact host permitted to receive the optional `NOIDIUM_API_KEY` Bearer token.
pub const NOIDIUM_API_HOST: &str = "api.noidium.com";

/// Environment variable name for the optional Noidium API key.
pub const NOIDIUM_API_KEY_ENV: &str = "NOIDIUM_API_KEY";

/// Default HTTP request timeout (10 seconds).
pub const DEFAULT_DIAG_TIMEOUT: Duration = Duration::from_secs(10);

/// Hard response body cap (512 KiB).
pub const MAX_MEMPOOL_DIAG_BODY_BYTES: usize = 512 * 1024;

/// Mandatory non-authoritative advisory embedded in every report.
pub const MEMPOOL_DIAG_ADVISORY: &str =
    "Diagnostic only — never authoritative for swap safety gates";

/// Errors returned by the diagnostic client or offline parser. Never contains API keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MempoolDiagError {
    /// Invalid txid, URL, or API key format.
    InvalidInput(String),
    /// Response body exceeded [`MAX_MEMPOOL_DIAG_BODY_BYTES`] (512 KiB).
    ResponseTooLarge { bytes: usize, max_bytes: usize },
    /// Transport / curl execution failure.
    Transport(String),
    /// Malformed or unexpected JSON response shape.
    Decode(String),
}

impl fmt::Display for MempoolDiagError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MempoolDiagError::InvalidInput(m) => write!(f, "invalid input: {m}"),
            MempoolDiagError::ResponseTooLarge { bytes, max_bytes } => write!(
                f,
                "mempool diagnostic response ({bytes} bytes) exceeds maximum ({max_bytes} bytes)"
            ),
            MempoolDiagError::Transport(m) => write!(f, "transport: {m}"),
            MempoolDiagError::Decode(m) => write!(f, "decode: {m}"),
        }
    }
}

impl std::error::Error for MempoolDiagError {}

/// Secondary mempool propagation report. Always non-authoritative.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MempoolDiagReport {
    /// Always `false`: secondary explorer diagnostics are never authoritative.
    pub authoritative: bool,
    /// Fixed advisory string reminding callers not to gate swap safety on this output.
    pub advisory: String,
    /// Target logical transaction ID (64 lowercase hex chars).
    pub txid: String,
    /// Whether `txid` was found in the contract mempool listing.
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_height: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nodes_m: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seen_n: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fee_rate: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub age_s: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_through: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract_kind: Option<String>,
}

/// Parsed strict `https://` URL components.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedHttpsUrl {
    pub host: String,
    pub port: u16,
    pub normalized_url: String,
}

/// Strictly validate an `https://` URL (no plain HTTP, no whitespace/control bytes, no userinfo).
pub fn validate_https_url(url: &str) -> Result<ParsedHttpsUrl, MempoolDiagError> {
    if url.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(MempoolDiagError::InvalidInput(
            "url contains forbidden control characters".to_string(),
        ));
    }
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(MempoolDiagError::InvalidInput(
            "url must not be empty or contain whitespace".to_string(),
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return Err(MempoolDiagError::InvalidInput(format!(
            "{}: only https:// URLs are permitted",
            redact_url(trimmed)
        )));
    }
    let rest = &trimmed["https://".len()..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return Err(MempoolDiagError::InvalidInput(
            "url has empty host".to_string(),
        ));
    }
    if authority.contains('@') {
        return Err(MempoolDiagError::InvalidInput(
            "credentials in url are not permitted".to_string(),
        ));
    }
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (h, after) = inner
            .split_once(']')
            .ok_or_else(|| MempoolDiagError::InvalidInput("unterminated IPv6 host".to_string()))?;
        let port = match after.strip_prefix(':') {
            Some(p) => p
                .parse::<u16>()
                .map_err(|_| MempoolDiagError::InvalidInput("invalid port".to_string()))?,
            None if after.is_empty() => 443,
            None => {
                return Err(MempoolDiagError::InvalidInput(
                    "invalid characters after IPv6 host".to_string(),
                ));
            }
        };
        (format!("[{}]", h.to_ascii_lowercase()), port)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (
                h.to_ascii_lowercase(),
                p.parse::<u16>()
                    .map_err(|_| MempoolDiagError::InvalidInput("invalid port".to_string()))?,
            ),
            None => (authority.to_ascii_lowercase(), 443),
        }
    };
    if host.is_empty() || host.contains(':') && !host.starts_with('[') {
        return Err(MempoolDiagError::InvalidInput(
            "url has invalid host".to_string(),
        ));
    }
    Ok(ParsedHttpsUrl {
        host,
        port,
        normalized_url: trimmed.to_string(),
    })
}

/// Returns `true` ONLY if `url` is a valid `https://` URL targeting `api.noidium.com` on port 443.
pub fn should_send_noidium_api_key(url: &str) -> bool {
    validate_https_url(url)
        .is_ok_and(|u| u.host == NOIDIUM_API_HOST && u.port == 443)
}

fn sanitize_api_key(raw: &str) -> Result<Option<Zeroizing<String>>, MempoolDiagError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed
        .bytes()
        .any(|b| b < 0x21 || b >= 0x7f || b == b'"' || b == b'\\')
    {
        return Err(MempoolDiagError::InvalidInput(
            "NOIDIUM_API_KEY contains forbidden characters; key not shown".to_string(),
        ));
    }
    Ok(Some(Zeroizing::new(trimmed.to_string())))
}

/// Planned `curl` invocation built by [`build_curl_request_plan`].
///
/// `stdin_config` is redacted in `Debug` and zeroized on drop so the API key never leaks.
pub struct CurlRequestPlan {
    pub args: Vec<String>,
    stdin_config: Option<Zeroizing<String>>,
    pub sends_auth_header: bool,
}

impl CurlRequestPlan {
    /// Inspect whether a `curl -K -` stdin config carrying the Bearer header will be sent.
    pub fn has_stdin_auth_config(&self) -> bool {
        self.stdin_config.is_some()
    }
}

impl fmt::Debug for CurlRequestPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CurlRequestPlan")
            .field("args", &self.args)
            .field(
                "stdin_config",
                &self.stdin_config.as_ref().map(|_| "<redacted>"),
            )
            .field("sends_auth_header", &self.sends_auth_header)
            .finish()
    }
}

/// Build the exact `curl` argument list and optional stdin config for fetching `url`.
///
/// Guarantees:
/// - `https://` only (`--proto =https`, `--proto-redir =https`, `--max-redirs 0`, no `-L`, `-q`).
/// - `NOIDIUM_API_KEY` is NEVER placed in `args` and is ONLY attached via `-K -` stdin when
///   `should_send_noidium_api_key(url)` is `true`.
pub fn build_curl_request_plan(
    url: &str,
    api_key: Option<&str>,
    timeout: Duration,
) -> Result<CurlRequestPlan, MempoolDiagError> {
    let parsed = validate_https_url(url)?;
    let secs = timeout.as_secs().max(1);
    let clean_key = match api_key {
        Some(k) => sanitize_api_key(k)?,
        None => None,
    };
    let sends_auth_header =
        parsed.host == NOIDIUM_API_HOST && parsed.port == 443 && clean_key.is_some();

    let mut args = vec![
        "-q".to_string(),
        "-s".to_string(),
        "-S".to_string(),
        "--fail-with-body".to_string(),
        "--proto".to_string(),
        "=https".to_string(),
        "--proto-redir".to_string(),
        "=https".to_string(),
        "--max-redirs".to_string(),
        "0".to_string(),
        "--max-filesize".to_string(),
        MAX_MEMPOOL_DIAG_BODY_BYTES.to_string(),
        "--globoff".to_string(),
        "-m".to_string(),
        secs.to_string(),
        "-H".to_string(),
        "Accept: application/json".to_string(),
    ];

    let stdin_config = if sends_auth_header {
        args.push("-K".to_string());
        args.push("-".to_string());
        let key = clean_key.expect("checked is_some above");
        Some(Zeroizing::new(format!(
            "header = \"Authorization: Bearer {}\"\n",
            key.as_str()
        )))
    } else {
        None
    };

    args.push("--".to_string());
    args.push(parsed.normalized_url);

    Ok(CurlRequestPlan {
        args,
        stdin_config,
        sends_auth_header,
    })
}

fn parse_opt_u64(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Result<Option<u64>, MempoolDiagError> {
    for &key in keys {
        if let Some(val) = obj.get(key) {
            if val.is_null() {
                return Ok(None);
            }
            return val.as_u64().map(Some).ok_or_else(|| {
                MempoolDiagError::Decode(format!("field {key:?} must be an unsigned integer"))
            });
        }
    }
    Ok(None)
}

fn parse_opt_string(
    obj: &serde_json::Map<String, Value>,
    keys: &[&str],
) -> Result<Option<String>, MempoolDiagError> {
    for &key in keys {
        if let Some(val) = obj.get(key) {
            if val.is_null() {
                return Ok(None);
            }
            return val.as_str().map(|s| Some(s.to_string())).ok_or_else(|| {
                MempoolDiagError::Decode(format!("field {key:?} must be a string"))
            });
        }
    }
    Ok(None)
}

/// Strict offline parser for Noidium's contract mempool response payload.
///
/// Fails closed on:
/// - invalid `target_txid` (must be 64 hex chars),
/// - bodies exceeding [`MAX_MEMPOOL_DIAG_BODY_BYTES`] (512 KiB),
/// - malformed JSON or non-object root,
/// - missing or non-array transaction list (`txs` / `entries` / `transactions` / `items`),
/// - malformed entries or mismatched field types.
///
/// Always returns `authoritative = false` and the mandatory non-authoritative `advisory`.
pub fn parse_noidium_contract_mempool(
    json_bytes: &[u8],
    target_txid: &str,
) -> Result<MempoolDiagReport, MempoolDiagError> {
    let clean_target = normalize_fixed_hex("txid", target_txid, 32)
        .map_err(MempoolDiagError::InvalidInput)?;

    if json_bytes.len() > MAX_MEMPOOL_DIAG_BODY_BYTES {
        return Err(MempoolDiagError::ResponseTooLarge {
            bytes: json_bytes.len(),
            max_bytes: MAX_MEMPOOL_DIAG_BODY_BYTES,
        });
    }

    let root: Value = serde_json::from_slice(json_bytes)
        .map_err(|e| MempoolDiagError::Decode(format!("response is not valid JSON: {e}")))?;
    let obj = root
        .as_object()
        .ok_or_else(|| MempoolDiagError::Decode("response root must be a JSON object".to_string()))?;

    let tip_height = parse_opt_u64(obj, &["tip_height", "height"])?;
    let top_nodes_m = parse_opt_u64(obj, &["nodes_m", "observer_count", "nodes"])?;

    let list_val = obj
        .get("txs")
        .or_else(|| obj.get("entries"))
        .or_else(|| obj.get("transactions"))
        .or_else(|| obj.get("items"))
        .ok_or_else(|| {
            MempoolDiagError::Decode(
                "response missing contract mempool array (expected 'txs', 'entries', 'transactions', or 'items')"
                    .to_string(),
            )
        })?;
    let items = list_val.as_array().ok_or_else(|| {
        MempoolDiagError::Decode("contract mempool list field must be a JSON array".to_string())
    })?;

    let mut matched: Option<&serde_json::Map<String, Value>> = None;
    for (idx, item) in items.iter().enumerate() {
        let entry = item.as_object().ok_or_else(|| {
            MempoolDiagError::Decode(format!("mempool entry[{idx}] must be a JSON object"))
        })?;
        let raw_txid = entry
            .get("txid")
            .or_else(|| entry.get("tx_hash"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                MempoolDiagError::Decode(format!(
                    "mempool entry[{idx}] missing string 'txid' or 'tx_hash'"
                ))
            })?;
        let norm_txid = normalize_fixed_hex("entry.txid", raw_txid, 32).map_err(|e| {
            MempoolDiagError::Decode(format!("mempool entry[{idx}] invalid txid: {e}"))
        })?;
        if norm_txid == clean_target && matched.is_none() {
            matched = Some(entry);
        }
    }

    if let Some(entry) = matched {
        let entry_nodes_m = parse_opt_u64(entry, &["nodes_m", "observer_count"])?.or(top_nodes_m);
        let seen_n = parse_opt_u64(entry, &["seen_n", "nodes_seen", "seen"])?;
        let fee_rate = parse_opt_u64(entry, &["fee_rate"])?;
        let age_s = parse_opt_u64(entry, &["age_s", "age_seconds", "age"])?;
        let valid_through = parse_opt_u64(entry, &["valid_through", "valid_until"])?;
        let contract_kind = parse_opt_string(entry, &["contract_kind", "contract", "kind"])?;
        Ok(MempoolDiagReport {
            authoritative: false,
            advisory: MEMPOOL_DIAG_ADVISORY.to_string(),
            txid: clean_target,
            found: true,
            tip_height,
            nodes_m: entry_nodes_m,
            seen_n,
            fee_rate,
            age_s,
            valid_through,
            contract_kind,
        })
    } else {
        Ok(MempoolDiagReport {
            authoritative: false,
            advisory: MEMPOOL_DIAG_ADVISORY.to_string(),
            txid: clean_target,
            found: false,
            tip_height,
            nodes_m: top_nodes_m,
            seen_n: None,
            fee_rate: None,
            age_s: None,
            valid_through: None,
            contract_kind: None,
        })
    }
}

/// Fetch `url` via `curl` (strict HTTPS, no redirects, 512 KiB body cap, host-isolated optional
/// `NOIDIUM_API_KEY`) and parse the response for `target_txid`.
pub fn fetch_noidium_contract_mempool(
    url: &str,
    target_txid: &str,
    api_key: Option<&str>,
    curl_path: Option<&str>,
    timeout: Duration,
) -> Result<MempoolDiagReport, MempoolDiagError> {
    let _ = normalize_fixed_hex("txid", target_txid, 32)
        .map_err(MempoolDiagError::InvalidInput)?;
    let plan = build_curl_request_plan(url, api_key, timeout)?;
    let program = curl_path
        .map(str::to_string)
        .unwrap_or_else(default_program);

    const MAX_STDERR_BYTES: usize = 16 * 1024;
    let mut command = Command::new(&program);
    // Clear environment and apply strict allowlist: never leaks NOIDIUM_API_KEY or SWAP_PASSPHRASE.
    crate::child_env::apply(&mut command);
    command
        .args(&plan.args)
        .stdin(if plan.stdin_config.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = spawn_with_retry(&mut command).map_err(|e| {
        MempoolDiagError::Transport(format!("cannot start {:?}: {e}", program))
    })?;

    let writer = if let (Some(mut stdin), Some(cfg)) = (child.stdin.take(), plan.stdin_config) {
        Some(std::thread::spawn(move || {
            let _ = stdin.write_all(cfg.as_bytes());
        }))
    } else {
        None
    };

    let stdout = child.stdout.take().expect("piped");
    let stderr = child.stderr.take().expect("piped");
    let (tx_out, rx_out) = mpsc::channel();
    let (tx_err, rx_err) = mpsc::channel();

    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout
            .take((MAX_MEMPOOL_DIAG_BODY_BYTES + 1) as u64)
            .read_to_end(&mut buf);
        let _ = tx_out.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.take(MAX_STDERR_BYTES as u64).read_to_end(&mut buf);
        let _ = tx_err.send(buf);
    });

    let deadline = Instant::now() + timeout + Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(MempoolDiagError::Transport(format!(
                    "{} timed out fetching {}; killed",
                    program,
                    redact_url(url)
                )));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(e) => {
                return Err(MempoolDiagError::Transport(format!(
                    "waiting for {}: {e}",
                    program
                )));
            }
        }
    };

    if let Some(w) = writer {
        let _ = w.join();
    }
    let out = rx_out
        .recv_timeout(Duration::from_secs(5))
        .unwrap_or_default();
    let err = rx_err
        .recv_timeout(Duration::from_secs(5))
        .unwrap_or_default();

    if out.len() > MAX_MEMPOOL_DIAG_BODY_BYTES {
        return Err(MempoolDiagError::ResponseTooLarge {
            bytes: out.len(),
            max_bytes: MAX_MEMPOOL_DIAG_BODY_BYTES,
        });
    }

    if !status.success() {
        let err_text = String::from_utf8_lossy(&err).trim().to_string();
        return Err(MempoolDiagError::Transport(format!(
            "{} failed fetching {} ({}){}",
            program,
            redact_url(url),
            status
                .code()
                .map_or("signal".to_string(), |c| format!("exit code {c}")),
            if err_text.is_empty() {
                String::new()
            } else {
                format!(": {err_text}")
            }
        )));
    }

    parse_noidium_contract_mempool(&out, target_txid)
}

fn spawn_with_retry(command: &mut Command) -> std::io::Result<std::process::Child> {
    let mut attempt = 0;
    loop {
        match command.spawn() {
            Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && attempt < 10 => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(10));
            }
            other => return other,
        }
    }
}
