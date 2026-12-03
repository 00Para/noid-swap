//! equiv-prove: produce / verify the zkVM proof that  sha256(m) = H  and  A = Addr(m) [raw]
//! or A = Addr(Derive(m,0)) [stock wallet].
//!
//!   equiv-prove prove  <raw|stock> --secret-stdin [out.receipt] [--allow-vulnerable-risc0-testnet-only]   (Alice, holds m; m read from stdin)
//!   equiv-prove verify <raw|stock> <64-hex H> <A as 64-hex or o1...> <in.receipt> [--allow-vulnerable-risc0-testnet-only]   (Bob)
//!   equiv-prove image-id                                        (print the guest ImageID)
//!
//! `prove` refuses to run when a remote prover is selected (BONSAI_API_URL / BONSAI_API_KEY set, or
//! RISC0_PROVER other than ipc/local): the secret m must never leave this machine.
//!
//! `prove` and `verify` both refuse to run with `RISC0_DEV_MODE` set, and `verify` rejects a dev-mode (fake)
//! receipt by kind; the binary is built with risc0's `disable-dev-mode` feature (REVIEW-3 G1).
//!
//! Fail-closed `GHSA-g6qg-9j8p-7j87` / `GHSA-qvmf-qrrq-p2w4` / `GHSA-mm6c-35cm-g4x2` runtime guard:
//! `prove` and `verify` refuse by default whenever linked `risc0_zkvm::VERSION` (or `r0vm --version`
//! when proving via IPC) is `< 3.1.0` (or prerelease / unparseable). For explicit testnet/rehearsal
//! workflows ONLY, pass `--allow-vulnerable-risc0-testnet-only` or set
//! `EQUIV_ALLOW_VULNERABLE_RISC0_TESTNET_ONLY=1` (emits a prominent warning on stderr).
//!
//! Bob must compare the printed ImageID with one he obtained from a reproducible build of
//! methods/guest (`cargo risczero build`), NOT with one supplied by Alice.
//!
//! `EQUIV_SEGMENT_PO2=<n>` (optional, prove only): segment size 2^n cycles instead of risc0's
//! default 20; use 18–19 on machines with < 4 GB for the prover.

#[cfg(unix)]
use equiv_methods::EQUIV_GUEST_ELF;
use equiv_methods::EQUIV_GUEST_ID;
use equiv_portable as p;
use risc0_zkvm::{sha::Digest, InnerReceipt, Receipt};

// risc0-zkvm-platform's deprecated `sys_alloc_words` references `extern "C" fn sys_alloc_aligned`
// even on host builds without `export-syscalls`; MSVC's linker requires the symbol to resolve.
#[cfg(target_env = "msvc")]
#[no_mangle]
pub extern "C" fn sys_alloc_aligned(_bytes: usize, _align: usize) -> *mut u8 {
    unreachable!("sys_alloc_aligned called outside of target_os = zkvm")
}

fn die(msg: &str) -> ! {
    eprintln!("error: {msg}");
    std::process::exit(2);
}

fn hex32(s: &str) -> [u8; 32] {
    let v = hex::decode(s.trim().trim_start_matches("0x")).unwrap_or_else(|e| die(&format!("bad hex: {e}")));
    <[u8; 32]>::try_from(v.as_slice()).unwrap_or_else(|_| die("need exactly 32 bytes"))
}

/// Parse the secret from the text read on stdin: exactly one line holding 64 hex characters, with or
/// without a `0x` prefix (either case), optionally followed by a single line terminator (`\n` or `\r\n`).
/// Anything else is rejected. Error messages never include the input.
fn parse_secret_stdin(input: &str) -> Result<[u8; 32], String> {
    let line = input.strip_suffix('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).unwrap_or(input);
    if line.contains('\n') || line.contains('\r') {
        return Err("stdin must contain exactly one line (the 64-hex secret)".into());
    }
    let line = line.trim();
    let hex_part = line.strip_prefix("0x").or_else(|| line.strip_prefix("0X")).unwrap_or(line);
    if hex_part.is_empty() {
        return Err("stdin is empty: expected the 64-hex secret".into());
    }
    if hex_part.len() != 64 {
        return Err(format!("secret must be exactly 64 hex characters, got {}", hex_part.len()));
    }
    let v = hex::decode(hex_part).map_err(|_| "secret contains a non-hex character".to_string())?;
    Ok(<[u8; 32]>::try_from(v.as_slice()).expect("64 hex chars decode to 32 bytes"))
}

fn read_secret_stdin() -> [u8; 32] {
    use std::io::{IsTerminal, Read};
    // A typed secret would be echoed by the terminal (and kept in scrollback): demand a pipe or a file.
    if std::io::stdin().is_terminal() {
        die("refusing: --secret-stdin needs a pipe or a file on stdin, not a terminal (a typed secret would be echoed)");
    }
    let mut buf = String::new();
    // Bounded read: a valid input is at most ~68 bytes; 4 KiB is plenty and caps a runaway pipe.
    if let Err(e) = std::io::stdin().take(4096).read_to_string(&mut buf) {
        wipe(buf.into_bytes());
        die(&format!("reading the secret from stdin: {e}"));
    }
    let parsed = parse_secret_stdin(&buf);
    wipe(buf.into_bytes());
    parsed.unwrap_or_else(|e| die(&e))
}

/// Overwrites a buffer that held the secret (the text read from stdin) before it is freed.
fn wipe(mut bytes: Vec<u8>) {
    bytes.fill(0);
    std::hint::black_box(&bytes);
}

/// True when this binary was built with `RISC0_SKIP_BUILD` (all-zero stub guest ImageID).
fn is_stub_guest() -> bool {
    EQUIV_GUEST_ID.iter().all(|w| *w == 0)
}

/// A build made with `RISC0_SKIP_BUILD` embeds a stub guest whose image id is all zeros: it proves nothing and its receipts verify nothing.
/// Such a build must never be used for a real swap.
fn refuse_stub_guest() {
    if is_stub_guest() {
        die("this build embeds a stub guest (RISC0_SKIP_BUILD: its image id is all zeros): it can neither prove nor verify. Rebuild without RISC0_SKIP_BUILD");
    }
}

// ---------------------------------------------------------------- GHSA-g6qg-9j8p-7j87 runtime guard

/// Minimum patched `risc0-zkvm` / `r0vm` release fixing CRITICAL soundness vulnerabilities
/// `GHSA-g6qg-9j8p-7j87`, `GHSA-qvmf-qrrq-p2w4`, and `GHSA-mm6c-35cm-g4x2` (all receipt formats,
/// including succinct receipts via the recursion circuit `BIT_AND_ELEM` flaw).
const MIN_PATCHED_RISC0_VERSION: (u64, u64, u64) = (3, 1, 0);
const MIN_PATCHED_RISC0_VERSION_STR: &str = "3.1.0";
const RISC0_ADVISORIES: &str = "GHSA-g6qg-9j8p-7j87, GHSA-qvmf-qrrq-p2w4, GHSA-mm6c-35cm-g4x2";

/// Explicit opt-in override for testnet/rehearsal workflows ONLY when running on vulnerable
/// `risc0-zkvm` / `r0vm` (`< 3.1.0`). Never enabled by default; always emits a loud stderr warning.
const ALLOW_VULNERABLE_FLAG: &str = "--allow-vulnerable-risc0-testnet-only";
const ALLOW_VULNERABLE_ENV: &str = "EQUIV_ALLOW_VULNERABLE_RISC0_TESTNET_ONLY";

/// Parse a strict `MAJOR.MINOR.PATCH` release version (ASCII digits only, no `v` prefix, no
/// leading zeros on multi-digit components, no prerelease `-...` or build `+...` suffix).
/// Conservative by design: prereleases such as `3.1.0-rc.1` return `None`.
fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let mut parts = v.split('.');
    let major = parse_semver_component(parts.next()?)?;
    let minor = parse_semver_component(parts.next()?)?;
    let patch = parse_semver_component(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_semver_component(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    s.parse::<u64>().ok()
}

/// True iff `v` parses as a strict release semver `>= 3.1.0`.
/// Any `< 3.1.0`, prerelease (`3.1.0-rc.1`), or malformed version string returns `false` (fail closed).
fn is_patched_risc0_version(v: &str) -> bool {
    parse_semver(v).is_some_and(|parsed| parsed >= MIN_PATCHED_RISC0_VERSION)
}

/// Extract the version token from `r0vm --version` stdout (e.g., `"risc0-r0vm 3.0.6\n"` -> `Some("3.0.6")`).
/// Rejects multi-line, non-r0vm, or extra-token output conservatively so unexpected binaries fail closed.
fn parse_r0vm_version_output(stdout: &str) -> Option<&str> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return None;
    }
    let mut parts = trimmed.split_whitespace();
    let name = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some() || !name.contains("r0vm") {
        return None;
    }
    Some(version)
}

/// True when `default_prover()` will spawn an external `r0vm` process over IPC rather than proving in-process.
fn uses_ipc_prover(get: &dyn Fn(&str) -> Option<String>) -> bool {
    match get("RISC0_PROVER").map(|v| v.trim().to_ascii_lowercase()) {
        Some(v) if !v.is_empty() => v == "ipc",
        _ => !cfg!(feature = "prove"),
    }
}

/// Resolve the `r0vm` executable path to probe for `--version` (`RISC0_SERVER_PATH` verbatim if set
/// and non-empty, else `r0vm` on `PATH`), matching `risc0-zkvm`'s `ExternalProver` path handling
/// without trimming whitespace or lossily converting non-UTF-8 OS paths.
fn resolve_r0vm_path(get_os: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> std::path::PathBuf {
    match get_os("RISC0_SERVER_PATH") {
        Some(p) if !p.is_empty() => std::path::PathBuf::from(p),
        _ => std::path::PathBuf::from(std::ffi::OsString::from("r0vm")),
    }
}

/// Strict opt-in check: only the exact CLI flag `--allow-vulnerable-risc0-testnet-only` OR the exact
/// environment value `EQUIV_ALLOW_VULNERABLE_RISC0_TESTNET_ONLY=1` permits running on `< 3.1.0`.
fn allow_vulnerable_override(cli_flag: bool, get: &dyn Fn(&str) -> Option<String>) -> bool {
    cli_flag || matches!(get(ALLOW_VULNERABLE_ENV).as_deref(), Some("1"))
}

#[derive(Debug, PartialEq, Eq)]
enum Risc0GuardOutcome {
    /// Linked/prover version is `>= 3.1.0`: safe to proceed silently.
    Ok,
    /// Version is vulnerable (`< 3.1.0`, prerelease, or malformed) and caller explicitly enabled
    /// the testnet-only override. Caller MUST emit this warning to stderr.
    WarnTestnetOnly(String),
    /// Version is vulnerable and no testnet-only override was provided: caller MUST exit non-zero.
    Refuse(String),
}

fn evaluate_risc0_version(
    component: &str,
    detected_version: &str,
    op: &str,
    cli_flag: bool,
    get: &dyn Fn(&str) -> Option<String>,
) -> Risc0GuardOutcome {
    if is_patched_risc0_version(detected_version) {
        return Risc0GuardOutcome::Ok;
    }
    let detail = format!(
        "{component} version '{detected_version}' is vulnerable to CRITICAL soundness flaws \
         ({RISC0_ADVISORIES}; required patched minimum: >= {MIN_PATCHED_RISC0_VERSION_STR})"
    );
    if allow_vulnerable_override(cli_flag, get) {
        Risc0GuardOutcome::WarnTestnetOnly(format!(
            "WARNING [GHSA-g6qg-9j8p-7j87]: proceeding with '{op}' despite {detail}. \
             TESTNET/REHEARSAL ONLY — NEVER USE FOR MAINNET!"
        ))
    } else {
        Risc0GuardOutcome::Refuse(format!(
            "refusing to {op}: {detail}. \
             Upgrade risc0-zkvm and r0vm to >= {MIN_PATCHED_RISC0_VERSION_STR} and regenerate all receipts \
             (see equiv/zkvm/UPGRADE-GHSA-g6qg-9j8p-7j87.md). \
             For explicit testnet/rehearsal workflows ONLY, pass {ALLOW_VULNERABLE_FLAG} \
             or set {ALLOW_VULNERABLE_ENV}=1."
        ))
    }
}

/// Bounded stdout/stderr cap and wall-clock timeout for `r0vm --version` probing so a noisy or
/// hanging binary can never hang or OOM `equiv-prove`.
const R0VM_VERSION_MAX_BYTES: u64 = 4096;
const R0VM_VERSION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const R0VM_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(10);

fn probe_r0vm_version(r0vm_path: &std::path::Path) -> Result<String, String> {
    probe_r0vm_version_with_timeout(r0vm_path, R0VM_VERSION_TIMEOUT)
}

fn probe_r0vm_version_with_timeout(
    r0vm_path: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<String, String> {
    use std::io::Read as _;
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::Instant;

    let mut child = std::process::Command::new(r0vm_path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!(
                "refusing to prove via IPC: failed to run '{}' --version to verify patched r0vm \
                 (>= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES}): {e}",
                r0vm_path.display()
            )
        })?;

    // Drain piped stdout and stderr in bounded reader threads concurrently with `try_wait` so a
    // noisy child cannot deadlock on a full pipe buffer or allocate unbounded memory.
    let mut child_stdout = child.stdout.take().expect("stdout was piped");
    let mut child_stderr = child.stderr.take().expect("stderr was piped");
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let res = child_stdout.by_ref().take(R0VM_VERSION_MAX_BYTES + 1).read_to_end(&mut buf);
        drop(child_stdout);
        let _ = stdout_tx.send(res.map(|_| buf));
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = child_stderr.by_ref().take(R0VM_VERSION_MAX_BYTES).read_to_end(&mut buf);
        drop(child_stderr);
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(format!(
                        "refusing to prove via IPC: '{}' --version timed out after {:.2?} \
                         (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES})",
                        r0vm_path.display(),
                        timeout
                    ));
                }
                std::thread::sleep(R0VM_POLL_INTERVAL.min(deadline - now));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!(
                    "refusing to prove via IPC: waiting for '{}' --version failed \
                     (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES}): {e}",
                    r0vm_path.display()
                ));
            }
        }
    };

    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout_bytes = match stdout_rx.recv_timeout(remaining) {
        Ok(Ok(bytes)) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            bytes
        }
        Ok(Err(e)) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(format!(
                "refusing to prove via IPC: reading '{}' --version stdout failed \
                 (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES}): {e}",
                r0vm_path.display()
            ));
        }
        Err(_) => {
            return Err(format!(
                "refusing to prove via IPC: '{}' --version stdout did not close within {:.2?} \
                 (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES})",
                r0vm_path.display(),
                timeout
            ));
        }
    };

    if (stdout_bytes.len() as u64) > R0VM_VERSION_MAX_BYTES {
        return Err(format!(
            "refusing to prove via IPC: '{}' --version output exceeded {R0VM_VERSION_MAX_BYTES} bytes \
             (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES})",
            r0vm_path.display()
        ));
    }
    if !status.success() {
        return Err(format!(
            "refusing to prove via IPC: '{}' --version exited with {} \
             (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES})",
            r0vm_path.display(),
            status
        ));
    }
    let stdout = String::from_utf8(stdout_bytes).map_err(|_| {
        format!(
            "refusing to prove via IPC: '{}' --version produced non-UTF-8 output \
             (cannot verify patched r0vm >= {MIN_PATCHED_RISC0_VERSION_STR} for {RISC0_ADVISORIES})",
            r0vm_path.display()
        )
    })?;
    let ver = parse_r0vm_version_output(&stdout).ok_or_else(|| {
        format!(
            "refusing to prove via IPC: could not parse version from '{}' --version output {:?} \
             (expected e.g. 'risc0-r0vm {MIN_PATCHED_RISC0_VERSION_STR}'; required for {RISC0_ADVISORIES})",
            r0vm_path.display(),
            stdout.trim()
        )
    })?;
    Ok(ver.to_string())
}

/// Zero-sized capability witness proving the `GHSA-g6qg-9j8p-7j87` runtime guard passed before
/// entering `prove` or `verify`.
struct Risc0SecurityCheck(());

fn enforce_risc0_security_guard(op: &str, cli_flag: bool, check_r0vm: bool) -> Risc0SecurityCheck {
    let get = |k: &str| std::env::var_os(k).map(|v| v.to_string_lossy().into_owned());
    match evaluate_risc0_version("risc0-zkvm", risc0_zkvm::VERSION, op, cli_flag, &get) {
        Risc0GuardOutcome::Ok => {}
        Risc0GuardOutcome::WarnTestnetOnly(w) => eprintln!("{w}"),
        Risc0GuardOutcome::Refuse(e) => die(&e),
    }
    if check_r0vm && uses_ipc_prover(&get) {
        let r0vm_path = resolve_r0vm_path(&|k| std::env::var_os(k));
        let r0vm_ver = probe_r0vm_version(&r0vm_path).unwrap_or_else(|e| die(&e));
        let label = format!("r0vm ({})", r0vm_path.display());
        match evaluate_risc0_version(&label, &r0vm_ver, op, cli_flag, &get) {
            Risc0GuardOutcome::Ok => {}
            Risc0GuardOutcome::WarnTestnetOnly(w) => eprintln!("{w}"),
            Risc0GuardOutcome::Refuse(e) => die(&e),
        }
    }
    Risc0SecurityCheck(())
}

/// `prove` always reads the secret from stdin (the old positional `<hex m>` form was removed on
/// 2026-11-04: a secret in argv shows up in process listings and shell history).
#[derive(Debug, PartialEq, Eq)]
struct ProveCmd {
    variant: u8,
    out: Option<String>,
    allow_vulnerable_risc0_testnet_only: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct VerifyCmd {
    variant: u8,
    h: String,
    addr: String,
    path: String,
    allow_vulnerable_risc0_testnet_only: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum CliCmd {
    Prove(ProveCmd),
    Verify(VerifyCmd),
    ImageId,
}

/// True when `s` is 64 hex characters, with or without a `0x`/`0X` prefix: almost certainly a secret
/// pasted into the receipt-path slot.
fn looks_like_secret(s: &str) -> bool {
    let h = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).unwrap_or(s);
    h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Strip exact occurrences of `--allow-vulnerable-risc0-testnet-only` from `args`.
fn extract_allow_vulnerable_flag<'a>(args: &[&'a str]) -> (bool, Vec<&'a str>) {
    let mut allow = false;
    let mut rest = Vec::with_capacity(args.len());
    for &arg in args {
        if arg == ALLOW_VULNERABLE_FLAG {
            allow = true;
        } else {
            rest.push(arg);
        }
    }
    (allow, rest)
}

/// Parse the arguments after `prove`: only `<raw|stock> --secret-stdin [out] [--allow-vulnerable-risc0-testnet-only]`.
/// `Err` is a usage problem. The error text never echoes an argument other than a fixed word, so a
/// secret typed in the wrong place cannot land in a log through it.
fn parse_prove_args(args: &[&str]) -> Result<ProveCmd, String> {
    const MUST_PIPE: &str = "the secret must be piped with --secret-stdin (a secret on the command line is not accepted)";
    let (allow_vulnerable_risc0_testnet_only, filtered) = extract_allow_vulnerable_flag(args);
    let (v, rest) = filtered.split_first().ok_or("missing variant")?;
    let variant = match *v {
        "raw" => p::VARIANT_RAW,
        "stock" => p::VARIANT_STOCK,
        _ => return Err("variant must be 'raw' or 'stock'".into()),
    };
    match rest {
        ["--secret-stdin"] => Ok(ProveCmd { variant, out: None, allow_vulnerable_risc0_testnet_only }),
        ["--secret-stdin", out] if out.starts_with("--") => Err(format!(
            "unrecognized flag (expected [out.receipt] or {ALLOW_VULNERABLE_FLAG})"
        )),
        ["--secret-stdin", out] if looks_like_secret(out) => Err("refusing: the output path looks like a 64-hex secret; the secret must come through stdin, the receipt path is a file name".into()),
        ["--secret-stdin", out] => Ok(ProveCmd {
            variant,
            out: Some((*out).to_string()),
            allow_vulnerable_risc0_testnet_only,
        }),
        _ => Err(format!("expected --secret-stdin [out.receipt]: {MUST_PIPE}")),
    }
}

/// Parse the arguments after `verify`: `<raw|stock> <hex H> <A hex or o1...> <receipt> [--allow-vulnerable-risc0-testnet-only]`.
fn parse_verify_args(args: &[&str]) -> Result<VerifyCmd, String> {
    let (allow_vulnerable_risc0_testnet_only, filtered) = extract_allow_vulnerable_flag(args);
    match filtered.as_slice() {
        [v, h, addr, path] => {
            if [v, h, addr, path].iter().any(|a| a.starts_with("--")) {
                return Err(format!(
                    "unrecognized flag in verify arguments (only {ALLOW_VULNERABLE_FLAG} is supported)"
                ));
            }
            let variant = match *v {
                "raw" => p::VARIANT_RAW,
                "stock" => p::VARIANT_STOCK,
                _ => return Err("variant must be 'raw' or 'stock'".into()),
            };
            Ok(VerifyCmd {
                variant,
                h: (*h).to_string(),
                addr: (*addr).to_string(),
                path: (*path).to_string(),
                allow_vulnerable_risc0_testnet_only,
            })
        }
        _ => Err("verify requires <raw|stock> <hex H> <A hex or o1...> <receipt>".into()),
    }
}

/// Parse full CLI argv (excluding argv[0]), supporting `--allow-vulnerable-risc0-testnet-only`
/// either before or after `prove` / `verify`.
fn parse_cli_args(args: &[&str]) -> Result<CliCmd, String> {
    let mut allow_global = false;
    let mut rest_slice = args;
    while let Some((first, tail)) = rest_slice.split_first() {
        if *first == ALLOW_VULNERABLE_FLAG {
            allow_global = true;
            rest_slice = tail;
        } else {
            break;
        }
    }
    match rest_slice {
        ["prove", rest @ ..] => {
            let mut cmd = parse_prove_args(rest)?;
            cmd.allow_vulnerable_risc0_testnet_only |= allow_global;
            Ok(CliCmd::Prove(cmd))
        }
        ["verify", rest @ ..] => {
            let mut cmd = parse_verify_args(rest)?;
            cmd.allow_vulnerable_risc0_testnet_only |= allow_global;
            Ok(CliCmd::Verify(cmd))
        }
        ["image-id"] if !allow_global => Ok(CliCmd::ImageId),
        ["image-id"] => Err(format!("{ALLOW_VULNERABLE_FLAG} does not apply to image-id")),
        _ => Err(USAGE.to_string()),
    }
}

fn addr_arg(s: &str) -> [u8; 32] {
    if s.starts_with("o1") || s.starts_with("O1") {
        let (hrp, data) = bech32::decode(s).unwrap_or_else(|e| die(&format!("bad o1 address: {e}")));
        if hrp.as_str().to_ascii_lowercase() != "o" || data.len() != 32 {
            die("not a 32-byte o1 address");
        }
        let mut a = [0u8; 32];
        a.copy_from_slice(&data);
        a
    } else {
        hex32(s)
    }
}

fn image_id_hex() -> String {
    // ImageID is [u32; 8]; print as the 32 bytes the receipt/journal tooling shows (LE words).
    let mut out = Vec::new();
    for w in EQUIV_GUEST_ID {
        out.extend_from_slice(&w.to_le_bytes());
    }
    hex::encode(out)
}

/// Why the secret must never leave this machine: `prove` hands `m` to the prover as the guest's
/// private input. A remote prover (Bonsai, a prover network) would receive it in the clear.
///
/// risc0-zkvm 3.0.6 (`src/host/client/prove/mod.rs`, `default_prover()`) selects a remote prover when
///   * `RISC0_PROVER=bonsai` (any `RISC0_PROVER` value other than `ipc` / `local` is not a prover we
///     have audited as local: `actor` spawns an r0vm cluster that may be distributed, others panic), or
///   * `BONSAI_API_URL` and `BONSAI_API_KEY` are both set (and dev mode is off).
/// We refuse if either `BONSAI_API_URL` or `BONSAI_API_KEY` is set at all (even empty, even one of the
/// two: the second may be supplied by a config file or the next shell), and if `RISC0_PROVER` is set to
/// anything but `ipc` / `local`. Variable names are matched exactly; the lookup is injected so the rule
/// is unit-testable without touching the process environment.
const REMOTE_PROVER_VARS: [&str; 2] = ["BONSAI_API_URL", "BONSAI_API_KEY"];

fn remote_prover_violation(get: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    for var in REMOTE_PROVER_VARS {
        if get(var).is_some() {
            return Some(format!(
                "{var} is set: this would send the secret m to a remote prover (Bonsai). Unset BONSAI_API_URL and BONSAI_API_KEY."
            ));
        }
    }
    if let Some(v) = get("RISC0_PROVER") {
        let v = v.trim().to_ascii_lowercase();
        if !v.is_empty() && v != "ipc" && v != "local" {
            return Some(format!(
                "RISC0_PROVER={v} is not a local prover (only 'ipc' or 'local' are allowed here): the secret m must never leave this machine."
            ));
        }
    }
    None
}

fn refuse_remote_proving() {
    let get = |k: &str| std::env::var_os(k).map(|v| v.to_string_lossy().into_owned());
    if let Some(why) = remote_prover_violation(&get) {
        die(&format!("refusing to prove: {why}"));
    }
}

/// REVIEW-3 G1: with `RISC0_DEV_MODE` set (`1`, `true` or `yes`), risc0's `VerifierContext::default()` enters dev
/// mode and a fake receipt (a claim with no seal) passes `Receipt::verify`. The binary is built with risc0's
/// `disable-dev-mode` feature, which turns that path into a panic; this check turns it into a plain refusal, for
/// `prove` and `verify` alike, whatever the variable's value (set is enough).
fn dev_mode_violation(get: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    get("RISC0_DEV_MODE").map(|_| "RISC0_DEV_MODE is set: in dev mode a receipt without a proof would pass. Unset it.".to_string())
}

fn refuse_dev_mode() {
    let get = |k: &str| std::env::var_os(k).map(|v| v.to_string_lossy().into_owned());
    if let Some(why) = dev_mode_violation(&get) {
        die(&why);
    }
}

/// Where a receipt was rejected.
#[derive(Debug, PartialEq, Eq)]
enum Rejection {
    /// Deserialization failed or `Receipt::verify(image_id)` failed (bad/tampered proof, wrong ImageID,
    /// journal not the one the proof commits to).
    Receipt(String),
    /// The proof is genuine, but its journal is not `variant || H || A` for the claimed values.
    Journal,
}

/// Cap receipt file reads and bincode allocations (succinct receipts are ~223 KB).
const MAX_RECEIPT_BYTES: u64 = 1024 * 1024;

/// Bob's check: the receipt verifies against `image_id` AND its journal is exactly `variant || H || A`.
fn check_receipt<I: Into<Digest>>(receipt: &Receipt, image_id: I, variant: u8, h: &[u8; 32], a: &[u8; 32]) -> Result<(), Rejection> {
    // REVIEW-3 G1: a dev-mode receipt is a claim with no seal. Refused by kind, whatever the verifier context says.
    if matches!(receipt.inner, InnerReceipt::Fake(_)) {
        return Err(Rejection::Receipt("dev-mode (fake) receipt: it carries no proof".into()));
    }
    if !matches!(receipt.inner, InnerReceipt::Succinct(_)) {
        return Err(Rejection::Receipt("only succinct receipts are accepted".into()));
    }
    receipt.verify(image_id).map_err(|e| Rejection::Receipt(e.to_string()))?;
    let expected = p::encode_public(variant, h, a);
    if receipt.journal.bytes != expected.to_vec() {
        return Err(Rejection::Journal);
    }
    Ok(())
}

fn load_receipt(path: &str) -> Result<Receipt, String> {
    use bincode::Options as _;
    use std::io::Read as _;
    let f = std::fs::File::open(path).map_err(|e| format!("read {path}: {e}"))?;
    let mut bytes = Vec::new();
    f.take(MAX_RECEIPT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read {path}: {e}"))?;
    if (bytes.len() as u64) > MAX_RECEIPT_BYTES {
        return Err(format!("bad receipt: file exceeds {MAX_RECEIPT_BYTES} bytes"));
    }
    bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .with_limit(MAX_RECEIPT_BYTES)
        .reject_trailing_bytes()
        .deserialize(&bytes)
        .map_err(|e| format!("bad receipt: {e}"))
}

#[cfg(not(unix))]
fn prove(_variant: u8, mut m: [u8; 32], _out: Option<&str>, _guard: Risc0SecurityCheck) {
    m.fill(0);
    std::hint::black_box(&m);
    die("proving via r0vm IPC requires Linux/macOS or WSL2; this Windows binary verifies receipts and prints image-id");
}

#[cfg(unix)]
fn prove(variant: u8, mut m: [u8; 32], out: Option<&str>, _guard: Risc0SecurityCheck) {
    use risc0_zkvm::{default_prover, ExecutorEnv, ProverOpts};
    use std::time::Instant;

    refuse_remote_proving();
    refuse_dev_mode();
    // Precompute public statement (H, A) natively so we can wipe the local secret `m`
    // immediately after passing it into `ExecutorEnv::builder()` (before proving starts).
    let (h, a) = p::statement(variant, &m).unwrap_or_else(|| {
        m.fill(0);
        std::hint::black_box(&m);
        die("unknown variant")
    });
    let mut builder = ExecutorEnv::builder();
    let write_err = builder.write(&variant).and_then(|b| b.write(&m)).err();
    // Wipe local secret buffer immediately before proving or handling any write error.
    m.fill(0);
    std::hint::black_box(&m);
    if let Some(e) = write_err {
        die(&format!("preparing executor input: {e}"));
    }
    // Memory knob for small machines: smaller segments need less RAM per segment proof
    // (risc0 default 20 = 1 Mi cycles). Changes neither the ImageID nor the statement.
    if let Some(po2) = std::env::var("EQUIV_SEGMENT_PO2").ok().and_then(|s| s.parse::<u32>().ok()) {
        builder.segment_limit_po2(po2);
    }
    let env = builder.build().unwrap();
    let t = Instant::now();
    // Succinct receipt: constant-size-ish STARK-in-STARK; zero-knowledge is preserved.
    let info = default_prover()
        .prove_with_opts(env, EQUIV_GUEST_ELF, &ProverOpts::succinct())
        .unwrap_or_else(|e| die(&format!("proving failed: {e}")));
    let dt = t.elapsed();
    let receipt = info.receipt;
    receipt.verify(EQUIV_GUEST_ID).unwrap_or_else(|e| die(&format!("self-verify failed: {e}")));

    let expected = p::encode_public(variant, &h, &a);
    assert_eq!(receipt.journal.bytes, expected.to_vec(), "journal != natively computed statement");

    let bytes = bincode::serialize(&receipt).unwrap();
    println!("variant      : {}", if variant == 0 { "raw" } else { "stock" });
    println!("H            : {}", hex::encode(h));
    println!("A            : {}", hex::encode(a));
    println!("image id     : {}", image_id_hex());
    println!("prove time   : {:.2?}", dt);
    println!("cycles       : user {} / total {}", info.stats.user_cycles, info.stats.total_cycles);
    println!("segments     : {}", info.stats.segments);
    println!("receipt size : {} bytes (bincode)", bytes.len());
    if let Some(path) = out {
        std::fs::write(path, &bytes).unwrap_or_else(|e| die(&format!("write {path}: {e}")));
        println!("receipt      : {path}");
    }
}

fn verify(variant: u8, h: [u8; 32], a: [u8; 32], path: &str, _guard: Risc0SecurityCheck) {
    refuse_dev_mode();
    let receipt = load_receipt(path).unwrap_or_else(|e| die(&e));
    match check_receipt(&receipt, EQUIV_GUEST_ID, variant, &h, &a) {
        Ok(()) => {}
        Err(Rejection::Receipt(e)) => die(&format!("INVALID: receipt does not verify against this guest ImageID: {e}")),
        Err(Rejection::Journal) => die("INVALID: journal does not equal variant||H||A for the claimed (H, A)"),
    }
    println!("OK: exists m with sha256(m) = H and {} = A", if variant == 0 { "Addr(m)" } else { "Addr(Derive(m,0))" });
    println!("image id: {}", image_id_hex());
}

const USAGE: &str = "usage: <secret as 64-hex on one line> | equiv-prove prove <raw|stock> --secret-stdin [out.receipt] [--allow-vulnerable-risc0-testnet-only]   (stdin must be a pipe or file, not a terminal)
       equiv-prove verify <raw|stock> <hex H> <A hex or o1...> <receipt> [--allow-vulnerable-risc0-testnet-only]
       equiv-prove image-id";

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let arg_refs: Vec<&str> = a.iter().map(String::as_str).collect();
    let cmd = parse_cli_args(&arg_refs).unwrap_or_else(|e| {
        if e == USAGE {
            die(USAGE)
        } else {
            die(&format!("{e}\n{USAGE}"))
        }
    });
    match cmd {
        CliCmd::Prove(cmd) => {
            // Refuse a remote prover, dev mode, or vulnerable risc0/r0vm BEFORE reading the secret from stdin.
            refuse_remote_proving();
            refuse_dev_mode();
            let guard = enforce_risc0_security_guard("prove", cmd.allow_vulnerable_risc0_testnet_only, true);
            refuse_stub_guest();
            prove(cmd.variant, read_secret_stdin(), cmd.out.as_deref(), guard);
        }
        CliCmd::Verify(cmd) => {
            refuse_dev_mode();
            let guard = enforce_risc0_security_guard("verify", cmd.allow_vulnerable_risc0_testnet_only, false);
            refuse_stub_guest();
            verify(cmd.variant, hex32(&cmd.h), addr_arg(&cmd.addr), &cmd.path, guard);
        }
        CliCmd::ImageId => println!("{}", image_id_hex()),
    }
}

#[cfg(test)]
mod tests;
