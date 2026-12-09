//! `ExecJsonRpc`: a JSON-RPC client that spawns a program (normally `curl`) per call.
//!
//! Plain words. Inside WSL the Windows host's loopback (where the node listens) is
//! not reachable over TCP, and the built-in `HttpJsonRpc` has no TLS. But WSL can run
//! Windows programs, and `/mnt/c/Windows/System32/curl.exe` runs in the Windows
//! network: it reaches `http://127.0.0.1:9601` and any `https://` endpoint. This
//! transport hands the JSON-RPC request to such a program on its standard input and
//! reads the reply from its standard output. It adds no dependency and speaks to no
//! socket itself.
//!
//! The program is run as
//! `PROGRAM -q -s -S --fail-with-body --proto =http,https --proto-redir =http,https --globoff -m <secs> -X POST -H "content-type: application/json" -K -`
//! with both `url = "..."` and `data-raw = "..."` passed via standard input (`-K -`), so RPC URLs
//! (including any API-key path segments or credentials) never appear in `argv` / `/proc/<pid>/cmdline`.
//! A non-zero exit, empty output, output that is
//! not JSON, and a JSON-RPC `error` object all become an `RpcError`; the program's
//! stderr text (with the RPC URL scrubbed) is included in the message. A hard watchdog (timeout + 5 s) kills a
//! program that hangs.
//!
//! Error mapping: exit codes 6 (cannot resolve) and 7 (cannot connect) mean the request was
//! never sent and read `transport: connect ...`; every other failure after the program
//! started is `RpcError::Transport` (outcome unknown for a write call); a JSON-RPC
//! `error` is `Remote`, also when `--fail-with-body` made curl exit 22 on a 4xx/5xx
//! carrying one; unparsable output is `Decode`.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{parse_rpc_batch_response, parse_rpc_response, rpc_batch_request, rpc_request, snippet, JsonRpc, RpcError};

/// The Windows `curl.exe` as seen from WSL, preferred when it exists.
pub const WSL_WINDOWS_CURL: &str = "/mnt/c/Windows/System32/curl.exe";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// `WSL_WINDOWS_CURL` when that file exists, else plain `curl` from `PATH`.
pub fn default_program() -> String {
    if Path::new(WSL_WINDOWS_CURL).exists() {
        WSL_WINDOWS_CURL.to_string()
    } else {
        "curl".to_string()
    }
}

pub struct ExecJsonRpc {
    program: String,
    url: String,
    timeout: Duration,
    next_id: AtomicU64,
}

impl ExecJsonRpc {
    /// `program = None` selects [`default_program`].
    pub fn new(url: &str, program: Option<&str>) -> Self {
        Self {
            program: program.map(str::to_string).unwrap_or_else(default_program),
            url: url.trim().to_string(),
            timeout: DEFAULT_TIMEOUT,
            next_id: AtomicU64::new(1),
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn program(&self) -> &str {
        &self.program
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// The argument list after the program name.
    ///
    /// Outside audit (2026-11-23) + LOW-4 hardening: `-q` comes first, so curl reads no `.curlrc`
    /// (one could add `-k`, `-L` or a proxy); only `http` and `https` are allowed, for the request
    /// and for any redirect; and `-K -` reads both `url = "..."` and `data-raw = "..."` from stdin
    /// so the RPC URL never appears in `argv` / `/proc/<pid>/cmdline` and can never be parsed as a
    /// command-line option.
    pub fn args(&self) -> Vec<String> {
        let secs = self.timeout.as_secs().max(1);
        [
            "-q",
            "-s",
            "-S",
            "--fail-with-body",
            "--proto",
            "=http,https",
            "--proto-redir",
            "=http,https",
            "--globoff",
            "-m",
            &secs.to_string(),
            "-X",
            "POST",
            "-H",
            "content-type: application/json",
            "-K",
            "-",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    }

    /// Encode the `curl -K -` stdin config containing `url` and `data-raw`.
    /// Rejects control bytes in `url` before spawning `curl` so config injection is impossible.
    fn build_stdin_config(&self, request: &[u8]) -> Result<Vec<u8>, RpcError> {
        if self.url.is_empty() || self.url.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err(RpcError::NotSent(format!(
                "unsupported url {:?}: url is empty or contains whitespace/control bytes",
                super::http::redact_url_for_error(&self.url)
            )));
        }
        let body = std::str::from_utf8(request)
            .map_err(|e| RpcError::NotSent(format!("unsupported request body: {e}")))?;
        let mut cfg = String::with_capacity(self.url.len() + body.len() + 32);
        cfg.push_str("url = \"");
        escape_curl_config_str(&self.url, &mut cfg);
        cfg.push_str("\"\ndata-raw = \"");
        escape_curl_config_str(body, &mut cfg);
        cfg.push_str("\"\n");
        Ok(cfg.into_bytes())
    }

    fn run(&self, request: Vec<u8>) -> Result<(Option<i32>, Vec<u8>, Vec<u8>), RpcError> {
        const MAX_STDOUT_BYTES: usize = 32 * 1024 * 1024;
        const MAX_STDERR_BYTES: usize = 64 * 1024;
        let stdin_config = self.build_stdin_config(&request)?;
        // REVIEW-3 F4: only the allow-listed environment reaches curl (never SWAP_PASSPHRASE or RISC0_DEV_MODE).
        let mut command = Command::new(&self.program);
        crate::child_env::apply(&mut command);
        command.args(self.args()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = spawn_with_etxtbsy_retry(&mut command)
            .map_err(|e| RpcError::NotSent(format!("connect: cannot start {:?}: {e}", self.program)))?;
        let mut stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");
        let stderr = child.stderr.take().expect("piped");
        // Write the `-K -` config (url + JSON body) and drain both outputs on their own threads with strict byte caps.
        let writer = std::thread::spawn(move || {
            let _ = stdin.write_all(&stdin_config); // a program that exits early closes the pipe; its exit code tells why
        });
        let (tx_out, rx_out) = mpsc::channel();
        let (tx_err, rx_err) = mpsc::channel();
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = stdout.take((MAX_STDOUT_BYTES + 1) as u64).read_to_end(&mut b);
            let _ = tx_out.send(b);
        });
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = stderr.take(MAX_STDERR_BYTES as u64).read_to_end(&mut b);
            let _ = tx_err.send(b);
        });
        let deadline = Instant::now() + self.timeout + Duration::from_secs(5);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RpcError::Transport(format!("{} did not finish within {} s; killed", self.program, self.timeout.as_secs() + 5)));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                Err(e) => return Err(RpcError::Transport(format!("waiting for {}: {e}", self.program))),
            }
        };
        let _ = writer.join();
        let out = rx_out.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        if out.len() > MAX_STDOUT_BYTES {
            return Err(RpcError::Transport("reply body exceeds 32 MiB".into()));
        }
        let err = rx_err.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        Ok((status.code(), out, err))
    }
}

fn escape_curl_config_str(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
}

/// `Command::spawn`, retried a few times when the program file is "busy" (`ETXTBSY`, "Text file busy"): the
/// executable is still held open for writing by another process. It happens in this crate's own test suite, where one
/// test thread writes a fake `curl` script while another forks a child that briefly inherits the open descriptor (the
/// `watch::exec` flake noted in REVIEW-3); a real `curl` binary never triggers it. Ten attempts, 10 ms apart; any other
/// error is returned at once, and so is the eleventh `ETXTBSY`.
fn spawn_with_etxtbsy_retry(command: &mut Command) -> std::io::Result<std::process::Child> {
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

impl JsonRpc for ExecJsonRpc {
    fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (code, out, err) = self.run(rpc_request(id, method, &params))?;
        let raw_err_text = String::from_utf8_lossy(&err).trim().to_string();
        let err_text = crate::maker::cli::scrub_sensitive_urls(&raw_err_text, &[&self.url]);
        match code {
            Some(0) => {
                if out.iter().all(u8::is_ascii_whitespace) {
                    return Err(RpcError::Transport(format!(
                        "{} produced no output{}",
                        self.program,
                        if err_text.is_empty() { String::new() } else { format!(": {err_text}") }
                    )));
                }
                parse_rpc_response(&out, id)
            }
            other => {
                // `--fail-with-body` keeps the body of a 4xx/5xx: a JSON-RPC error in it is the node's answer.
                // HTTP 400/413 responses carrying a JSON `"error"` field or plain-text range-limit rejection
                // are also classified as `RpcError::Remote` so `get_logs_chunked` can adaptively split.
                let http_status = if other == Some(22) { http_status_from_curl_stderr(&err_text) } else { None };
                if let Some(remote) = classify_http_remote(http_status, &out, &err_text, id) {
                    return Err(remote);
                }
                // curl exit 6 (cannot resolve) and 7 (cannot connect) are the ONLY exits that prove the request
                // body never left this machine: they become the typed `NotSent`. Everything else (timeout 28,
                // recv/send errors 52/55/56, HTTP failures 22, a signal) may have followed a write: `Transport`.
                let not_sent = matches!(other, Some(6) | Some(7));
                let status = other.map_or("a signal".to_string(), |c| format!("exit code {c}"));
                let msg = format!(
                    "{}{} failed with {status}{}{}",
                    if not_sent { "connect " } else { "" },
                    self.program,
                    if err_text.is_empty() { String::new() } else { format!(": {err_text}") },
                    if out.is_empty() { String::new() } else { format!(" (body: {})", snippet(&out)) },
                );
                Err(if not_sent { RpcError::NotSent(msg) } else { RpcError::Transport(msg) })
            }
        }
    }

    /// One curl run with a JSON array body. Anything but a successful exit with an array of the right length is an `Err`, and the caller
    /// goes back to single calls (a node that refuses batches answers with one error object, or curl exits non-zero on a 4xx/5xx).
    fn call_batch(&self, method: &str, params: &[Value]) -> Result<Vec<Result<Value, RpcError>>, RpcError> {
        if params.is_empty() {
            return Ok(Vec::new());
        }
        let first = self.next_id.fetch_add(params.len() as u64, Ordering::Relaxed);
        let ids: Vec<u64> = (0..params.len() as u64).map(|i| first + i).collect();
        let (code, out, err) = self.run(rpc_batch_request(&ids, method, params))?;
        let raw_err_text = String::from_utf8_lossy(&err).trim().to_string();
        let err_text = crate::maker::cli::scrub_sensitive_urls(&raw_err_text, &[&self.url]);
        match code {
            Some(0) if !out.iter().all(u8::is_ascii_whitespace) => parse_rpc_batch_response(&out, &ids),
            Some(0) => Err(RpcError::Transport(format!("{} produced no output for a batch", self.program))),
            other => Err(RpcError::Transport(format!(
                "{} failed with {} on a batch{}",
                self.program,
                other.map_or("a signal".to_string(), |c| format!("exit code {c}")),
                if err_text.is_empty() { String::new() } else { format!(": {err_text}") },
            ))),
        }
    }
}

/// Parse the 3-digit HTTP status code from curl's exit-22 stderr
/// (e.g. `"curl: (22) The requested URL returned error: 400"` or `"...: 413 Payload Too Large"`).
fn http_status_from_curl_stderr(err_text: &str) -> Option<u16> {
    let lower = err_text.to_ascii_lowercase();
    let rest = lower.split_once("returned error:")?.1.trim_start();
    let digits = rest.split(|c: char| !c.is_ascii_digit()).next()?;
    if digits.len() == 3 {
        digits.parse::<u16>().ok()
    } else {
        None
    }
}

fn is_range_limit_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "ranges over",
        "block range",
        "exceeded",
        "too large",
        "invalid params",
        "range limit",
        "too many",
        "more than",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Classify a non-zero curl response as `RpcError::Remote` when the body is a JSON-RPC error object
/// or an HTTP 400/413 carrying a JSON `"error"` field or plain-text range-limit rejection.
fn classify_http_remote(http_status: Option<u16>, out: &[u8], err_text: &str, id: u64) -> Option<RpcError> {
    if let Ok(v) = serde_json::from_slice::<Value>(out) {
        if let Some(obj) = v.as_object() {
            if let Some(err) = obj.get("error").filter(|e| !e.is_null()) {
                if let Some(err_obj) = err.as_object() {
                    if let Some(msg) = err_obj.get("message").and_then(Value::as_str) {
                        let raw_code = err_obj.get("code").and_then(Value::as_i64);
                        let code = raw_code.unwrap_or_else(|| http_status.map_or(0, i64::from));
                        let message = match (raw_code, http_status) {
                            (None, Some(st @ (400 | 413))) => format!("HTTP {st}: {msg}"),
                            _ => msg.to_string(),
                        };
                        return Some(RpcError::Remote { code, message });
                    }
                }
                if let Some(st @ (400 | 413)) = http_status {
                    let detail = err.as_str().map(str::to_string).unwrap_or_else(|| snippet(out));
                    return Some(RpcError::Remote {
                        code: i64::from(st),
                        message: format!("HTTP {st}: {detail}"),
                    });
                }
            }
        } else if let Some(st @ (400 | 413)) = http_status {
            if let Some(arr) = v.as_array() {
                if let Some(err) = arr.iter().find_map(|item| item.get("error").filter(|e| !e.is_null())) {
                    let code = err.get("code").and_then(Value::as_i64).unwrap_or(i64::from(st));
                    let detail = err
                        .get("message")
                        .and_then(Value::as_str)
                        .or_else(|| err.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| snippet(out));
                    return Some(RpcError::Remote {
                        code,
                        message: format!("HTTP {st}: {detail}"),
                    });
                }
            }
        }
    }
    if let Err(e @ RpcError::Remote { .. }) = parse_rpc_response(out, id) {
        return Some(e);
    }
    if let Some(st @ (400 | 413)) = http_status {
        let probe = String::from_utf8_lossy(&out[..out.len().min(4096)]);
        if !probe.trim().is_empty() && is_range_limit_text(&probe) {
            return Some(RpcError::Remote {
                code: i64::from(st),
                message: format!("HTTP {st}: {}", snippet(out)),
            });
        }
        if st == 413 && probe.trim().is_empty() && is_range_limit_text(err_text) {
            return Some(RpcError::Remote {
                code: 413,
                message: format!("HTTP 413: {err_text}"),
            });
        }
    }
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    /// A fake "curl": a shell script in `dir` that records its arguments and stdin, then runs `body`.
    fn fake(dir: &Path, name: &str, body: &str) -> String {
        let path = dir.join(name);
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{d}/{name}.args\"\ncat > \"{d}/{name}.stdin\"\n{body}\n",
            d = dir.display()
        );
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn parse_config_stdin(raw: &str) -> (String, Value) {
        let mut url = None;
        let mut body = None;
        for line in raw.lines() {
            if let Some(rest) = line.strip_prefix("url = \"") {
                let inner = rest.strip_suffix('"').expect("closing quote on url");
                url = Some(serde_json::from_str::<String>(&format!("\"{inner}\"")).unwrap());
            } else if let Some(rest) = line.strip_prefix("data-raw = \"") {
                let inner = rest.strip_suffix('"').expect("closing quote on data-raw");
                let decoded = serde_json::from_str::<String>(&format!("\"{inner}\"")).unwrap();
                body = Some(serde_json::from_str::<Value>(&decoded).unwrap());
            }
        }
        (url.expect("url line in curl config"), body.expect("data-raw line in curl config"))
    }

    #[test]
    fn echoes_a_canned_result_and_passes_the_documented_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let prog = fake(dir.path(), "ok", r#"echo '{"jsonrpc":"2.0","id":1,"result":280476}'"#);
        let secret_url = "https://rpc.example.com/v2/SUPER_SECRET_API_KEY_999";
        let rpc = ExecJsonRpc::new(secret_url, Some(&prog)).with_timeout(Duration::from_secs(12));
        assert_eq!(rpc.call("paranoid_blockCount", json!([])).unwrap(), json!(280476));
        let args = std::fs::read_to_string(dir.path().join("ok.args")).unwrap();
        let args_lines: Vec<&str> = args.lines().collect();
        assert_eq!(
            args_lines,
            [
                "-q",
                "-s",
                "-S",
                "--fail-with-body",
                "--proto",
                "=http,https",
                "--proto-redir",
                "=http,https",
                "--globoff",
                "-m",
                "12",
                "-X",
                "POST",
                "-H",
                "content-type: application/json",
                "-K",
                "-",
            ]
        );
        // LOW-4: URL and API keys must NEVER appear in argv (/proc/<pid>/cmdline).
        assert!(!args.contains("SUPER_SECRET_API_KEY_999"), "{args}");
        assert!(!args.contains("rpc.example.com"), "{args}");
        let (cfg_url, stdin) = parse_config_stdin(&std::fs::read_to_string(dir.path().join("ok.stdin")).unwrap());
        assert_eq!(cfg_url, secret_url);
        assert_eq!(stdin, json!({"jsonrpc": "2.0", "id": 1, "method": "paranoid_blockCount", "params": []}));
    }

    #[test]
    fn curl_stderr_urls_are_scrubbed_and_control_byte_urls_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let secret_url = "https://user:TOPSECRET@rpc.example.com/v1/MY_SECRET_TOKEN?api_key=LEAK99";
        let prog = fake(
            dir.path(),
            "leak",
            &format!("echo 'curl: (22) failed on {secret_url}' >&2; exit 22"),
        );
        let err = ExecJsonRpc::new(secret_url, Some(&prog)).call("m", json!([])).unwrap_err().to_string();
        assert!(!err.contains("TOPSECRET"), "{err}");
        assert!(!err.contains("MY_SECRET_TOKEN"), "{err}");
        assert!(!err.contains("LEAK99"), "{err}");

        // Batch errors must also scrub sensitive URLs from stderr.
        let batch_err = ExecJsonRpc::new(secret_url, Some(&prog))
            .call_batch("m", &[json!([1]), json!([2])])
            .unwrap_err()
            .to_string();
        assert!(!batch_err.contains("TOPSECRET"), "{batch_err}");
        assert!(!batch_err.contains("MY_SECRET_TOKEN"), "{batch_err}");
        assert!(!batch_err.contains("LEAK99"), "{batch_err}");

        // Newline / control-byte injection into `-K -` config MUST be rejected before spawning curl.
        let bad_url = "https://rpc.example.com/\nproxy = http://evil.example";
        let inj_err = ExecJsonRpc::new(bad_url, Some(&prog)).call("m", json!([])).unwrap_err().to_string();
        assert!(inj_err.contains("unsupported url"), "{inj_err}");
        assert!(!inj_err.contains("evil.example"), "{inj_err}");
    }

    #[test]
    fn the_child_never_sees_the_passphrase_or_dev_mode_but_keeps_path() {
        // REVIEW-3 F4. Unique values, set and removed inside this test; asserts only on this test's own child.
        let dir = tempfile::tempdir().unwrap();
        let seen = dir.path().join("seen.txt");
        let body = format!(
            "printf 'pass=%s\ndev=%s\npath=%s\n' \"${{SWAP_PASSPHRASE:-unset}}\" \"${{RISC0_DEV_MODE:-unset}}\" \"${{PATH:+set}}\" > '{}'\necho '{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":1}}'",
            seen.display()
        );
        let prog = fake(dir.path(), "env", &body);
        std::env::set_var("SWAP_PASSPHRASE", "f4-exec-test-passphrase-b1d3");
        std::env::set_var("RISC0_DEV_MODE", "f4-exec-test-1");
        let result = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([]));
        std::env::remove_var("SWAP_PASSPHRASE");
        std::env::remove_var("RISC0_DEV_MODE");
        assert_eq!(result.unwrap(), json!(1));
        let text = std::fs::read_to_string(&seen).unwrap();
        assert_eq!(text, "pass=unset\ndev=unset\npath=set\n", "{text}");
    }

    #[test]
    fn a_large_request_and_reply_do_not_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        // Reply is ~300 KB, request is ~400 KB: both exceed a pipe buffer.
        let prog = fake(dir.path(), "big", r#"printf '{"jsonrpc":"2.0","id":1,"result":"'; head -c 300000 /dev/zero | tr '\0' 'a'; printf '"}'"#);
        let rpc = ExecJsonRpc::new("http://x", Some(&prog));
        let intent = "ab".repeat(200_000);
        let v = rpc.call("paranoid_submitTxIntent", json!([intent])).unwrap();
        assert_eq!(v.as_str().unwrap().len(), 300_000);
    }

    #[test]
    fn jsonrpc_error_object_maps_to_remote_also_after_a_curl_failure() {
        let dir = tempfile::tempdir().unwrap();
        let body = r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}"#;
        let prog = fake(dir.path(), "err", &format!("echo '{body}'"));
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("nope", json!([])).unwrap_err();
        assert_eq!(e, RpcError::Remote { code: -32601, message: "Method not found".into() });
        // curl --fail-with-body: HTTP 400 gives exit 22 and still prints the body.
        let prog = fake(dir.path(), "err22", &format!("echo '{body}'; echo 'curl: (22) The requested URL returned error: 400' >&2; exit 22"));
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("nope", json!([])).unwrap_err();
        assert!(matches!(e, RpcError::Remote { code: -32601, .. }), "{e:?}");
    }

    #[test]
    fn nonzero_exit_includes_stderr_and_connect_failures_are_marked() {
        let dir = tempfile::tempdir().unwrap();
        let prog = fake(dir.path(), "fail", "echo 'curl: (22) The requested URL returned error: 500' >&2; echo 'upstream down'; exit 22");
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err().to_string();
        assert!(e.starts_with("transport: ") && !e.starts_with("transport: connect"), "{e}");
        assert!(e.contains("exit code 22") && e.contains("returned error: 500") && e.contains("upstream down"), "{e}");
        let prog = fake(dir.path(), "refused", "echo 'curl: (7) Failed to connect to 127.0.0.1 port 9601' >&2; exit 7");
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err().to_string();
        assert!(e.starts_with("transport: connect ") && e.contains("Failed to connect"), "{e}");
        // The program cannot even be started.
        let e = ExecJsonRpc::new("http://x", Some("/nonexistent/curl")).call("m", json!([])).unwrap_err().to_string();
        assert!(e.starts_with("transport: connect: cannot start"), "{e}");
    }

    /// N-1: only curl exit 6/7 and a program that cannot start are the typed `NotSent`; every later failure is `Transport`.
    #[test]
    fn only_curl_exit_6_and_7_and_a_failed_spawn_are_the_typed_not_sent() {
        let dir = tempfile::tempdir().unwrap();
        for (name, code) in [("c6", 6), ("c7", 7)] {
            let prog = fake(dir.path(), name, &format!("echo 'curl: ({code}) cannot connect' >&2; exit {code}"));
            let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
            assert!(matches!(e, RpcError::NotSent(_)), "exit {code}: {e:?}");
        }
        // timeout (28), send error (55), recv error (56), empty reply (52), http failure (22): the body may have left.
        for (name, code) in [("c28", 28), ("c52", 52), ("c55", 55), ("c56", 56), ("c22", 22)] {
            let prog = fake(dir.path(), name, &format!("echo 'curl: ({code}) later failure' >&2; exit {code}"));
            let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
            assert!(matches!(e, RpcError::Transport(_)), "exit {code}: {e:?}");
        }
        let e = ExecJsonRpc::new("http://x", Some("/nonexistent/curl")).call("m", json!([])).unwrap_err();
        assert!(matches!(e, RpcError::NotSent(_)), "{e:?}");
        // a program that was started, read the body and then exited 0 with no output is NOT provably unsent.
        let prog = fake(dir.path(), "empty", "exit 0");
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
        assert!(matches!(e, RpcError::Transport(_)), "{e:?}");
    }

    #[test]
    fn empty_and_garbage_output_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let prog = fake(dir.path(), "empty", "exit 0");
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
        assert!(matches!(&e, RpcError::Transport(m) if m.contains("no output")), "{e:?}");
        let prog = fake(dir.path(), "junk", "echo '<html>502 Bad Gateway</html>'");
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
        assert!(matches!(&e, RpcError::Decode(m) if m.contains("not JSON") && m.contains("502")), "{e:?}");
        let prog = fake(dir.path(), "wrongid", r#"echo '{"jsonrpc":"2.0","id":77,"result":1}'"#);
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("m", json!([])).unwrap_err();
        assert!(matches!(&e, RpcError::Decode(m) if m.contains("does not match")), "{e:?}");
    }

    #[test]
    fn a_hanging_program_is_killed_by_the_watchdog() {
        let dir = tempfile::tempdir().unwrap();
        let prog = fake(dir.path(), "hang", "sleep 30");
        // timeout 0 s -> curl -m 1, watchdog at ~5 s is too slow for a unit test: shorten via a sub-second timeout.
        let mut rpc = ExecJsonRpc::new("http://x", Some(&prog));
        rpc.timeout = Duration::from_millis(0);
        let start = Instant::now();
        let e = rpc.call("m", json!([])).unwrap_err();
        assert!(matches!(&e, RpcError::Transport(m) if m.contains("killed")), "{e:?}");
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_batch_is_one_curl_run_with_an_array_body_and_a_refusal_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        // The fake curl answers an array in the other order: matched by id.
        let prog = fake(dir.path(), "batch", r#"echo '[{"jsonrpc":"2.0","id":2,"result":"b"},{"jsonrpc":"2.0","id":1,"result":"a"}]'"#);
        let rpc = ExecJsonRpc::new("http://x", Some(&prog));
        let out = rpc.call_batch("paranoid_getBlockHeader", &[json!([5]), json!([6])]).unwrap();
        assert_eq!(out, vec![Ok(json!("a")), Ok(json!("b"))]);
        let (cfg_url, stdin) = parse_config_stdin(&std::fs::read_to_string(dir.path().join("batch.stdin")).unwrap());
        assert_eq!(cfg_url, "http://x");
        assert_eq!(
            stdin,
            json!([{"jsonrpc": "2.0", "id": 1, "method": "paranoid_getBlockHeader", "params": [5]}, {"jsonrpc": "2.0", "id": 2, "method": "paranoid_getBlockHeader", "params": [6]}])
        );
        // A node without batch support answers one error object; a failing curl; no output: all errors, so the caller asks singly.
        let refuse = r#"echo '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"no batches"}}'"#;
        for (name, body) in [("obj", refuse), ("exit", "echo 'curl: (22)' >&2; exit 22"), ("empty", "exit 0")] {
            let prog = fake(dir.path(), name, body);
            let e = ExecJsonRpc::new("http://x", Some(&prog)).call_batch("m", &[json!([1]), json!([2])]);
            assert!(e.is_err(), "{name}: {e:?}");
        }
        // An empty batch needs no program.
        assert_eq!(ExecJsonRpc::new("http://x", Some("/nonexistent/curl")).call_batch("m", &[]).unwrap(), Vec::new());
    }

    #[test]
    fn http_400_and_413_error_or_range_limit_bodies_map_to_remote() {
        let dir = tempfile::tempdir().unwrap();
        // Plain-text HTTP 400 range-limit rejection.
        let prog = fake(
            dir.path(),
            "http400_plain",
            "echo 'eth_getLogs ranges over 100 blocks are not supported'; echo 'curl: (22) The requested URL returned error: 400' >&2; exit 22",
        );
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("eth_getLogs", json!([])).unwrap_err();
        assert!(
            matches!(&e, RpcError::Remote { code: 400, message } if message.contains("HTTP 400") && message.contains("ranges over 100 blocks")),
            "{e:?}"
        );

        // Non-standard JSON body with string `"error"` on HTTP 400.
        let prog = fake(
            dir.path(),
            "http400_json_str",
            r#"echo '{"error":"block range exceeded"}'; echo 'curl: (22) The requested URL returned error: 400 Bad Request' >&2; exit 22"#,
        );
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("eth_getLogs", json!([])).unwrap_err();
        assert!(
            matches!(&e, RpcError::Remote { code: 400, message } if message.contains("HTTP 400") && message.contains("block range exceeded")),
            "{e:?}"
        );

        // Plain-text HTTP 413 Payload Too Large.
        let prog = fake(
            dir.path(),
            "http413_plain",
            "echo 'Payload Too Large'; echo 'curl: (22) The requested URL returned error: 413' >&2; exit 22",
        );
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("eth_getLogs", json!([])).unwrap_err();
        assert!(
            matches!(&e, RpcError::Remote { code: 413, message } if message.contains("HTTP 413") && message.contains("Payload Too Large")),
            "{e:?}"
        );

        // Unrelated HTTP 400 without `"error"` JSON key or range-limit text remains Transport.
        let prog = fake(
            dir.path(),
            "http400_other",
            "echo '<html>Bad Request</html>'; echo 'curl: (22) The requested URL returned error: 400' >&2; exit 22",
        );
        let e = ExecJsonRpc::new("http://x", Some(&prog)).call("eth_getLogs", json!([])).unwrap_err();
        assert!(matches!(&e, RpcError::Transport(m) if m.contains("exit code 22")), "{e:?}");
    }

    #[test]
    fn default_program_prefers_the_wsl_windows_curl_when_present() {
        let p = default_program();
        if Path::new(WSL_WINDOWS_CURL).exists() {
            assert_eq!(p, WSL_WINDOWS_CURL);
        } else {
            assert_eq!(p, "curl");
        }
    }
}
