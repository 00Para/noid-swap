//! Command-line handler for `swap-cli btc ...` subcommands.
//!
//! Subcommands:
//! - `btc gates`      : print `(I1)..(I5)` timing gates and caps for a Bitcoin profile
//! - `btc new-alice`  : create Alice's `BtcSwapFile` (sealed secret) and carrier-checked bundle
//! - `btc new-bob`    : verify Alice's bundle + terms (+ optional equiv receipt) and create Bob's `BtcSwapFile`
//! - `btc btckey`     : `new` / `address` / `emit` (pipe-only) for sealed Bitcoin keys
//! - `btc secret`     : Alice-only pipe/stdout emission of the decrypted swap secret
//! - `btc intent`     : `set` / `clear` / `show` for `lock_btc | reveal_btc | refund_btc`
//! - `btc tick`       : dual-node Parano1d + Bitcoin watcher poll, pure `btc_engine::decide`, optional `--write`
//! - `btc claim`      : Bob's `noid_gkr` NOID claim (or Alice's post-deadline NOID recovery close)

use std::collections::HashMap;
use std::io::{IsTerminal as _, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use noid_poseidon2b::primitives::Address;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::btc_engine::{
    apply_decision, choose_noid_close_fee, decide, noid_dual_node_issues,
};
use crate::btc_params::{ensure_profile_enabled, BtcProfileName, BTC_MAINNET_ENABLED};
use crate::btc_swapfile::{
    is_btc_swap_json, open_btc_bundle, BtcBobTerms, BtcPendingIntent, BtcPendingIntentKind,
    BtcSwapBuildArgs, BtcSwapFile, BtcSwapPublic, CheckedBtcBundle,
};
use crate::btckey::{parse_keygen_output, parse_pubkey, BtcKeyFile};
use crate::client::raw::{
    build_claim, submit_claim, submit_intent_hex, surely_not_delivered, verify_intent_bytes,
    ClaimError, ClaimInputs,
};
use crate::client::stock::{CommandRunner as _, Step, StepOutput};
use crate::client::{IntentSubmitter, RpcSubmitter};
use crate::equiv::{parse_verify_output, ProcessRunner};
use crate::params::{self, ClaimHeight, ContractVersion, RotationGuard, EQUIV_IMAGE_ID};
use crate::secret::{sha256, LockKind, Secret, Variant};
use crate::state::Role;
use crate::swapfile::{
    atomic_write_new, detect_contract_version, machine_registry_display, machine_registry_path,
    HashlockRegistry, KdfParams, Passphrase, SwapFileError, SwapLock,
};
use crate::wallet::contract::{build_recovery, RecoveryInputs};
use crate::wallet::key::{WalletFile, WalletKey};
use crate::watch::btc::{
    fetch_common_hash_core_rpc, poll_btc_core_rpc, poll_esplora_http, redact_url, BtcFixture,
    BtcObservation, BtcWatchQuery, EsploraClient,
};
use crate::watch::exec::ExecJsonRpc;
use crate::watch::http::{is_loopback_http, normalize_endpoint, HttpJsonRpc, HttpUrl};
use crate::watch::parano1d::NoidWatcher;
use crate::watch::{FixtureRpc, JsonRpc, NoidInstance, NoidObservation, RpcError};

type Res<T> = Result<T, String>;

const BTC_USAGE: &str = "usage:
  swap-cli btc gates [--profile btc-mainnet|btc-signet|btc-regtest]
  swap-cli btc new-alice --out FILE --bundle BUNDLE --profile btc-mainnet|btc-signet|btc-regtest --sats N
                         --alice-btc-pubkey HEX --bob-btc-pubkey HEX --alice-noid ADDR --bob-noid ADDR
                         --amount-micronoid N --fee-estimate N --h-create N --locktime N
                         [--variant raw|stock] [--contract-version 1|2]
                         [--passphrase-file FILE | --passphrase-env VAR] [--registry FILE]
                         [--wallet FILE] [--payout ADDR] [--btc-key FILE]
  swap-cli btc new-bob --bundle BUNDLE --out FILE --profile btc-mainnet|btc-signet|btc-regtest --sats N
                       --amount-micronoid N --bob-noid ADDR --alice-btc-pubkey HEX
                       --bob-btc-pubkey HEX --locktime N
                       [--receipt FILE --equiv-prove BIN] [--skip-equiv-check-regtest-only]
                       [--variant raw|stock] [--contract-version 1|2] [--registry FILE]
                       [--btc-key FILE] [--passphrase-file FILE | --passphrase-env VAR]
                       [--allow-unchecked-bundle]
  swap-cli btc verify-equiv --swap FILE --receipt FILE --equiv-prove BIN [--registry FILE]
  swap-cli btc btckey new (--out KEYFILE | --swap FILE) [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli btc btckey address (--swap FILE | FILE)
  swap-cli btc btckey emit (--swap FILE | FILE) [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli btc secret --swap FILE [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli btc intent set --swap FILE --kind lock_btc|reveal_btc|refund_btc [--note TEXT]
  swap-cli btc intent clear --swap FILE
  swap-cli btc intent show --swap FILE
  swap-cli btc tick --swap FILE (--noid-fixture FILE [--noid-fixture-2 FILE] | --noid-rpc URL [--noid-rpc-2 URL])
                    (--btc-fixture FILE [--btc-fixture-2 FILE] | --btc-rpc URL [--btc-rpc-2 URL] | --btc-esplora URL [--btc-esplora-2 URL])
                    [--single-node-ok] [--write] [--now UNIX] [--spend-txid HEX]
                    [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]
  swap-cli btc claim --swap FILE (--noid-rpc URL [--noid-rpc-2 URL] | --noid-fixture FILE [--noid-fixture-2 FILE])
                     [--fee N] [--submit | --dry-run] [--intent-out FILE] [--submit-rpc URL]...
                     [--passphrase-file FILE | --passphrase-env VAR] [--wallet FILE] [--to ADDR]
                     [--single-node-ok] [--ignore-rotation-guard]
                     [--now UNIX] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]";

const BTC_BOOL_FLAGS: &[&str] = &[
    "allow-plain-http",
    "allow-unchecked-bundle",
    "dry-run",
    "fast-kdf",
    "ignore-rotation-guard",
    "single-node-ok",
    "skip-equiv-check-regtest-only",
    "submit",
    "write",
];

const BTC_VALUE_FLAGS: &[&str] = &[
    "alice-btc-pubkey",
    "alice-noid",
    "amount-micronoid",
    "bob-btc-pubkey",
    "bob-noid",
    "btc-esplora",
    "btc-esplora-2",
    "btc-fixture",
    "btc-fixture-2",
    "btc-key",
    "btc-rpc",
    "btc-rpc-2",
    "bundle",
    "contract-version",
    "curl-path",
    "equiv-prove",
    "fee",
    "fee-estimate",
    "h-create",
    "intent-out",
    "kind",
    "locktime",
    "noid-fixture",
    "noid-fixture-2",
    "noid-rpc",
    "noid-rpc-2",
    "note",
    "now",
    "out",
    "passphrase-env",
    "passphrase-file",
    "payout",
    "profile",
    "receipt",
    "registry",
    "rpc-timeout",
    "sats",
    "spend-txid",
    "submit-rpc",
    "swap",
    "to",
    "transport",
    "variant",
    "wallet",
];

/// Entry point for `swap-cli btc <subcommand> ...`.
pub fn run(args: &[String]) -> Res<()> {
    let Some(sub) = args.first() else {
        return Err(BTC_USAGE.into());
    };
    let (positional, flags) = parse_btc_flags(&args[1..])?;
    match sub.as_str() {
        "gates" => cmd_gates(&flags),
        "new-alice" => cmd_new_alice(&flags),
        "new-bob" => cmd_new_bob(&flags),
        "verify-equiv" => cmd_verify_equiv(&positional, &flags),
        "btckey" => cmd_btckey(&positional, &flags),
        "secret" => cmd_secret(&positional, &flags),
        "intent" => cmd_intent(&positional, &flags),
        "tick" => cmd_tick(&positional, &flags),
        "claim" => cmd_claim(&positional, &flags),
        _ => Err(BTC_USAGE.into()),
    }
}

fn parse_btc_flags(args: &[String]) -> Res<(Vec<String>, HashMap<String, Vec<String>>)> {
    let mut positional = Vec::new();
    let mut flags: HashMap<String, Vec<String>> = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(key) = arg.strip_prefix("--") {
            if !BTC_BOOL_FLAGS.contains(&key) && !BTC_VALUE_FLAGS.contains(&key) {
                return Err(format!("unknown btc flag --{key}\n{BTC_USAGE}"));
            }
            if BTC_BOOL_FLAGS.contains(&key) {
                flags.entry(key.to_string()).or_default().push("true".into());
                i += 1;
            } else {
                let Some(val) = args.get(i + 1).filter(|v| !v.starts_with('-')) else {
                    return Err(format!("--{key} requires a value"));
                };
                flags.entry(key.to_string()).or_default().push(val.clone());
                i += 2;
            }
        } else if arg.len() > 1 && arg.starts_with('-') {
            return Err(format!(
                "unknown option {arg}: flags are written with two dashes\n{BTC_USAGE}"
            ));
        } else {
            positional.push(arg.clone());
            i += 1;
        }
    }
    Ok((positional, flags))
}

fn flag<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Res<&'a str> {
    flags
        .get(key)
        .and_then(|v| v.first())
        .map(String::as_str)
        .ok_or_else(|| format!("missing --{key}\n{BTC_USAGE}"))
}

fn opt_flag<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Option<&'a str> {
    flags.get(key).and_then(|v| v.first()).map(String::as_str)
}

fn flag_u64(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<u64> {
    flag(flags, key)?
        .replace('_', "")
        .parse::<u64>()
        .map_err(|e| format!("--{key}: {e}"))
}

fn flag_u32(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<u32> {
    flag(flags, key)?
        .replace('_', "")
        .parse::<u32>()
        .map_err(|e| format!("--{key}: {e}"))
}

fn parse_btc_profile(flags: &HashMap<String, Vec<String>>, default: BtcProfileName) -> Res<BtcProfileName> {
    match opt_flag(flags, "profile") {
        None => Ok(default),
        Some(p) => p.parse::<BtcProfileName>().map_err(|e| format!("--profile: {e}")),
    }
}

fn parse_variant(flags: &HashMap<String, Vec<String>>) -> Res<Option<Variant>> {
    match opt_flag(flags, "variant") {
        None => Ok(None),
        Some("raw") => Ok(Some(Variant::Raw)),
        Some("stock") => Ok(Some(Variant::Stock)),
        Some(other) => Err(format!("--variant: unknown variant {other:?} (raw or stock)")),
    }
}

fn parse_contract_version(flags: &HashMap<String, Vec<String>>) -> Res<Option<ContractVersion>> {
    match opt_flag(flags, "contract-version") {
        None => Ok(None),
        Some(v) => v
            .parse::<ContractVersion>()
            .map(Some)
            .map_err(|e| format!("--contract-version: {e}")),
    }
}

fn kdf_params(flags: &HashMap<String, Vec<String>>) -> Res<KdfParams> {
    if flags.contains_key("fast-kdf") {
        #[cfg(any(test, feature = "dev"))]
        return Ok(KdfParams::fast_for_tests());
        #[cfg(not(any(test, feature = "dev")))]
        return Err("--fast-kdf is a test-only option and does not exist in this build".into());
    }
    Ok(KdfParams::default_strong())
}

const MAX_BUNDLE_FILE_BYTES: u64 = 1024 * 1024;
const MAX_RECEIPT_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_PASSPHRASE_FILE_BYTES: u64 = 4096;

/// MEDIUM-4: Read a regular file with symlink refusal (`O_NOFOLLOW` on Unix), regular-file metadata check,
/// optional `0600` permission check (group/world bits == 0), and strict `take(cap + 1)` bound.
fn read_regular_file_bounded(
    path: &Path,
    label: &str,
    cap: u64,
    require_0600: bool,
) -> Res<Vec<u8>> {
    let smeta = std::fs::symlink_metadata(path).map_err(|e| format!("{label} {}: {e}", path.display()))?;
    if smeta.file_type().is_symlink() {
        return Err(format!("{label} {}: refusing symlink", path.display()));
    }
    if !smeta.file_type().is_file() {
        return Err(format!("{label} {}: not a regular file", path.display()));
    }
    if smeta.len() > cap {
        return Err(format!("{label} {}: file exceeds {cap} bytes", path.display()));
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        #[cfg(any(
            target_os = "macos",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        const O_NOFOLLOW_FLAG: i32 = 0x0100;
        #[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86")))]
        const O_NOFOLLOW_FLAG: i32 = 0x20000;
        #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
        const O_NOFOLLOW_FLAG: i32 = 0x10000;
        #[cfg(not(any(
            target_os = "macos",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly",
            all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64", target_arch = "arm"))
        )))]
        const O_NOFOLLOW_FLAG: i32 = 0;
        if O_NOFOLLOW_FLAG != 0 {
            opts.custom_flags(O_NOFOLLOW_FLAG);
        }
    }
    let f = opts
        .open(path)
        .map_err(|e| format!("{label} {}: {e}", path.display()))?;
    let fmeta = f
        .metadata()
        .map_err(|e| format!("{label} {}: {e}", path.display()))?;
    if !fmeta.file_type().is_file() {
        return Err(format!("{label} {}: not a regular file", path.display()));
    }
    #[cfg(unix)]
    if require_0600 {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fmeta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "{label} {}: permissions {:04o} are too open (must not be group/world readable; chmod 0600)",
                path.display(),
                mode
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = require_0600;

    let mut out = Vec::new();
    f.take(cap + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("{label} {}: {e}", path.display()))?;
    if out.len() as u64 > cap {
        return Err(format!("{label} {}: file exceeds {cap} bytes", path.display()));
    }
    Ok(out)
}

fn read_passphrase(flags: &HashMap<String, Vec<String>>) -> Res<Passphrase> {
    if flags.contains_key("passphrase-file") && flags.contains_key("passphrase-env") {
        return Err("give at most one of --passphrase-file or --passphrase-env, not both".into());
    }
    if let Some(path_str) = opt_flag(flags, "passphrase-file") {
        let raw_bytes = Zeroizing::new(read_regular_file_bounded(
            Path::new(path_str),
            "--passphrase-file",
            MAX_PASSPHRASE_FILE_BYTES,
            true,
        )?);
        let mut raw = Zeroizing::new(
            String::from_utf8(raw_bytes.to_vec())
                .map_err(|_| format!("--passphrase-file {path_str}: not valid UTF-8"))?,
        );
        while raw.ends_with('\n') || raw.ends_with('\r') {
            raw.pop();
        }
        if raw.len() < 12 {
            return Err("passphrase must be at least 12 characters".into());
        }
        return Ok(Passphrase::new(raw.as_str()));
    }
    let var = opt_flag(flags, "passphrase-env").unwrap_or("SWAP_PASSPHRASE");
    let text = Zeroizing::new(
        std::env::var(var)
            .map_err(|_| format!("set the passphrase in {var} or pass --passphrase-file FILE"))?,
    );
    if text.len() < 12 {
        return Err("passphrase must be at least 12 characters".into());
    }
    Ok(Passphrase::new(text.as_str()))
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn print_json(v: &Value) -> Res<()> {
    println!(
        "{}",
        serde_json::to_string_pretty(v).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn swap_path_from<'a>(positional: &'a [String], flags: &'a HashMap<String, Vec<String>>) -> Res<&'a str> {
    if let Some(s) = opt_flag(flags, "swap") {
        return Ok(s);
    }
    positional
        .first()
        .map(String::as_str)
        .ok_or_else(|| format!("missing --swap FILE\n{BTC_USAGE}"))
}

fn register_hashlock(
    flags: &HashMap<String, Vec<String>>,
    out: &Path,
    hashlock: &[u8; 32],
    role: &str,
) -> Res<()> {
    if let Some(explicit) = opt_flag(flags, "registry") {
        return HashlockRegistry::new(PathBuf::from(explicit))
            .register(hashlock)
            .map_err(|e| e.to_string());
    }
    let folder = HashlockRegistry::new(out.parent().unwrap_or(Path::new(".")).join("hashlocks.txt"));
    let machine = machine_registry_path().map(|p| HashlockRegistry::for_machine(p, role));
    let shown = machine_registry_display();
    let mut regs: Vec<&HashlockRegistry> = Vec::new();
    if let Some(m) = &machine {
        regs.push(m);
    }
    regs.push(&folder);
    if let Err((idx, err)) = HashlockRegistry::register_all(&regs, hashlock) {
        let reg = regs[idx];
        let name = if reg.is_machine() {
            shown.to_string()
        } else {
            reg.path().display().to_string()
        };
        return Err(match err {
            SwapFileError::HashlockReused => {
                format!("hashlock already used by another swap (T9): found in {name}")
            }
            e => format!("hashlock registry {name} error: {e}"),
        });
    }
    Ok(())
}

struct NetCfg {
    curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
    allow_plain_http: bool,
}

fn parse_net(flags: &HashMap<String, Vec<String>>) -> Res<NetCfg> {
    let curl = match opt_flag(flags, "transport").unwrap_or("tcp") {
        "tcp" => false,
        "curl" => true,
        other => return Err(format!("--transport: expected tcp or curl, got {other}")),
    };
    let secs = match opt_flag(flags, "rpc-timeout") {
        Some(t) => t
            .parse::<u64>()
            .ok()
            .filter(|&s| s > 0)
            .ok_or_else(|| format!("--rpc-timeout: expected seconds > 0, got {t}"))?,
        None => 30,
    };
    Ok(NetCfg {
        curl,
        curl_path: opt_flag(flags, "curl-path").map(str::to_string),
        timeout: Duration::from_secs(secs),
        allow_plain_http: flags.contains_key("allow-plain-http"),
    })
}

fn open_rpc_url(net: &NetCfg, url: &str) -> Res<Box<dyn JsonRpc>> {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("http://") && !net.allow_plain_http && !is_loopback_http(url) {
        return Err(format!(
            "{}: plain HTTP to a non-loopback host is refused; use https:// with --transport curl, or --allow-plain-http",
            redact_url(url)
        ));
    }
    if net.curl || lower.starts_with("https://") {
        // Validate strict authority/host/port/credential/fragment rules before passing URL to `curl`.
        HttpUrl::parse_web(url).map_err(|e| e.to_string())?;
        Ok(Box::new(
            ExecJsonRpc::new(url, net.curl_path.as_deref()).with_timeout(net.timeout),
        ))
    } else {
        Ok(Box::new(
            HttpJsonRpc::new(url)
                .map_err(|e| e.to_string())?
                .with_timeout(net.timeout),
        ))
    }
}

fn collect_pair(
    flags: &HashMap<String, Vec<String>>,
    primary_key: &str,
    second_key: &str,
) -> Res<Vec<String>> {
    let mut vals = flags.get(primary_key).cloned().unwrap_or_default();
    if let Some(sec) = flags.get(second_key) {
        vals.extend(sec.iter().cloned());
    }
    if vals.len() > 2 {
        return Err(format!("--{primary_key} / --{second_key}: at most two sources allowed"));
    }
    Ok(vals)
}

fn ensure_distinct_urls(label: &str, urls: &[String]) -> Res<()> {
    if let [a, b] = urls {
        let same = match (normalize_endpoint(a), normalize_endpoint(b)) {
            (Some(ea), Some(eb)) => ea.origin == eb.origin,
            _ => a.trim().eq_ignore_ascii_case(b.trim()),
        };
        if same {
            return Err(format!(
                "{label}: the second node must be a distinct endpoint (both are {})",
                redact_url(a)
            ));
        }
    }
    Ok(())
}

fn ensure_distinct_files(label: &str, files: &[String]) -> Res<()> {
    if let [a, b] = files {
        let same = match (
            std::fs::canonicalize(a.trim()),
            std::fs::canonicalize(b.trim()),
        ) {
            (Ok(ca), Ok(cb)) => ca == cb,
            _ => a.trim() == b.trim(),
        };
        if same {
            return Err(format!(
                "{label}: the second fixture must be a distinct file (both are {})",
                a.trim()
            ));
        }
    }
    Ok(())
}

fn read_stdin_limited(max: u64) -> Res<Zeroizing<String>> {
    let mut buf = Zeroizing::new(String::new());
    std::io::stdin()
        .lock()
        .take(max + 1)
        .read_to_string(&mut buf)
        .map_err(|e| format!("stdin: {e}"))?;
    if buf.len() as u64 > max {
        return Err(format!("stdin: more than {max} bytes; refusing"));
    }
    Ok(buf)
}

fn write_new(path: &Path, bytes: &[u8]) -> Res<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("{}: refusing symlink", path.display()));
            }
            let existing = read_regular_file_bounded(path, "output", MAX_RECEIPT_FILE_BYTES, false)?;
            if existing == bytes {
                return Ok(());
            }
            return Err(format!(
                "{} already exists with different content; never overwritten",
                path.display()
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    atomic_write_new(path, bytes).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- btc gates

fn cmd_gates(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let profile = parse_btc_profile(flags, BtcProfileName::BtcSignet)?;
    let g = profile.gates();
    g.validate().map_err(|e| e.to_string())?;
    let v = json!({
        "profile": g.name.as_str(),
        "network": g.network.as_str(),
        "genesis_hash": g.network.genesis_hash(),
        "bech32_hrp": g.network.bech32_hrp(),
        "p2wsh_prefix": g.network.p2wsh_prefix(),
        "mainnet_enabled": BTC_MAINNET_ENABLED,
        "profile_enabled": !g.name.is_mainnet() || BTC_MAINNET_ENABLED,
        "tau_fast_s": g.tau_fast_s,
        "tau_nom_s": g.tau_nom_s,
        "btc_block_nom_s": g.btc_block_nom_s,
        "btc_block_slow_s": g.btc_block_slow_s,
        "delta_detect_s": g.delta_detect_s,
        "p_auth_budget_s": g.p_auth_budget_s,
        "d_offset": g.d_offset,
        "t_b_offset_blocks": g.t_b_offset_blocks,
        "k_refund": g.k_refund,
        "alice_cutoff_blocks": g.alice_cutoff_blocks,
        "min_confirmations": g.min_confirmations,
        "max_tip_skew": g.max_tip_skew,
        "max_tip_age_s": g.max_tip_age_s,
        "requires_second_node": g.requires_second_node,
        "min_lock_sats": g.min_lock_sats,
        "max_lock_sats": g.max_lock_sats,
        "max_noid_micro": g.max_noid_micro,
        "b_fund": g.b_fund,
        "b_bob": g.b_bob,
        "b_epoch": g.b_epoch,
        "b_fee": g.b_fee,
        "b_final": g.b_final,
        "b_safety": g.b_safety,
        "b_post": g.b_post(),
        "rhs_i1": g.rhs_i1,
        "d_margin": g.d_margin(),
        "rotation_guard_blocks": g.rotation_guard_blocks(),
    });
    print_json(&v)
}

// ---------------------------------------------------------------- btc new-alice

fn cmd_new_alice(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let profile = parse_btc_profile(flags, BtcProfileName::BtcSignet)?;
    ensure_profile_enabled(profile).map_err(|e| e.to_string())?;

    let out_path = PathBuf::from(flag(flags, "out")?);
    let bundle_path = PathBuf::from(flag(flags, "bundle")?);
    if out_path.exists() {
        return Err(format!(
            "{} already exists; never overwrite a swap file",
            out_path.display()
        ));
    }
    if bundle_path.exists() {
        return Err(format!(
            "{} already exists; never overwrite a bundle file",
            bundle_path.display()
        ));
    }

    let pass = read_passphrase(flags)?;
    let kdf = kdf_params(flags)?;
    let variant = parse_variant(flags)?.unwrap_or(Variant::Raw);
    let contract_version = parse_contract_version(flags)?.unwrap_or(ContractVersion::V1);

    let wallet_key = match opt_flag(flags, "wallet") {
        Some(p) => Some(
            WalletFile::load(Path::new(p))
                .and_then(|w| w.open(&pass))
                .map_err(|e| format!("--wallet: {e}"))?,
        ),
        None => None,
    };
    let payout = match opt_flag(flags, "payout") {
        Some(p) => {
            if wallet_key.is_none() {
                return Err("--payout requires --wallet FILE".into());
            }
            Some(Address::parse(p).map_err(|e| format!("--payout: {e}"))?)
        }
        None => None,
    };
    let alice_noid = match (&wallet_key, opt_flag(flags, "alice-noid")) {
        (Some(w), Some(a)) => {
            let parsed = Address::parse(a).map_err(|e| format!("--alice-noid: {e}"))?;
            if parsed != w.address() {
                return Err("--alice-noid does not match --wallet address".into());
            }
            parsed
        }
        (Some(w), None) => w.address(),
        (None, _) => Address::parse(flag(flags, "alice-noid")?)
            .map_err(|e| format!("--alice-noid: {e}"))?,
    };
    let bob_noid =
        Address::parse(flag(flags, "bob-noid")?).map_err(|e| format!("--bob-noid: {e}"))?;
    let alice_btc_pubkey = parse_pubkey(flag(flags, "alice-btc-pubkey")?)
        .map_err(|e| format!("--alice-btc-pubkey: {e}"))?;
    let bob_btc_pubkey = parse_pubkey(flag(flags, "bob-btc-pubkey")?)
        .map_err(|e| format!("--bob-btc-pubkey: {e}"))?;
    let sats = flag_u64(flags, "sats")?;
    let amount_micronoid = flag_u64(flags, "amount-micronoid")?;
    let fee_estimate = flag_u64(flags, "fee-estimate")?;
    let h_create = flag_u64(flags, "h-create")?;
    let locktime = flag_u32(flags, "locktime")?;

    let btc_key = match opt_flag(flags, "btc-key") {
        Some(p) => {
            let kf = BtcKeyFile::load(Path::new(p))
                .and_then(|f| f.open(&pass))
                .map_err(|e| format!("--btc-key: {e}"))?;
            if kf.pubkey() != alice_btc_pubkey {
                return Err("--btc-key pubkey does not match --alice-btc-pubkey".into());
            }
            Some(kf)
        }
        None => None,
    };

    // LOW-6: Refuse --receipt on `btc new-alice` (Alice generates the secret first, then runs `equiv-prove`).
    if flags.contains_key("receipt") {
        return Err(
            "--receipt is not accepted by `btc new-alice`: generate Alice's secret first, then prove equivalence with `equiv-prove`"
                .into(),
        );
    }

    let secret = Secret::generate().map_err(|e| e.to_string())?;
    let public = BtcSwapPublic::build(BtcSwapBuildArgs {
        secret: &secret,
        profile,
        variant,
        contract_version,
        alice_noid: &alice_noid,
        bob_noid: &bob_noid,
        amount_micronoid,
        fee_estimate_1_1: fee_estimate,
        h_create,
        sats,
        locktime,
        alice_btc_pubkey,
        bob_btc_pubkey,
    })
    .map_err(|e| e.to_string())?;

    let now = now_unix();
    let mut file = BtcSwapFile::new_alice(public, &secret, &pass, &kdf, now)
        .map_err(|e| e.to_string())?;
    if let Some(wk) = &wallet_key {
        file.attach_wallet(wk.master(), payout.as_ref(), &pass, &kdf)
            .map_err(|e| format!("--wallet: {e}"))?;
    }
    if let Some(bk) = &btc_key {
        file.attach_btc_key(bk, &pass, &kdf)
            .map_err(|e| format!("--btc-key: {e}"))?;
    }

    let checked_bundle = CheckedBtcBundle::new(&file.public)?;
    let bundle_json = checked_bundle.to_pretty_json()?;

    register_hashlock(flags, &out_path, &file.public.hashlock, "alice")?;
    file.save_new(&out_path).map_err(|e| e.to_string())?;
    atomic_write_new(&bundle_path, format!("{bundle_json}\n").as_bytes())
        .map_err(|e| format!("bundle write {}: {e}", bundle_path.display()))?;

    print_json(&json!({
        "role": "alice",
        "chain": "btc",
        "profile": file.public.profile.as_str(),
        "network": file.public.network.as_str(),
        "phase": file.phase.as_str(),
        "swap_file": out_path.display().to_string(),
        "bundle_file": bundle_path.display().to_string(),
        "bundle_sha256": checked_bundle.check().sha256,
        "hashlock": format!("0x{}", hex::encode(file.public.hashlock)),
        "noid_claim_authority": file.public.noid_claim_authority,
        "contract_root": file.public.contract_root,
        "p2wsh_address": file.public.p2wsh_address,
        "redeem_script_hex": file.public.redeem_script_hex,
        "sats": file.public.sats,
        "locktime": file.public.locktime,
        "amount_micronoid": file.public.amount_micronoid,
        "deadline_height": file.public.deadline_height,
        "lock_by_height": file.public.lock_by_height,
    }))
}

// ---------------------------------------------------------------- btc new-bob

fn cmd_new_bob(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let profile = parse_btc_profile(flags, BtcProfileName::BtcSignet)?;
    ensure_profile_enabled(profile).map_err(|e| e.to_string())?;

    let out_path = PathBuf::from(flag(flags, "out")?);
    if out_path.exists() {
        return Err(format!(
            "{} already exists; never overwrite a swap file",
            out_path.display()
        ));
    }

    let bundle_path = flag(flags, "bundle")?;
    let bob_noid =
        Address::parse(flag(flags, "bob-noid")?).map_err(|e| format!("--bob-noid: {e}"))?;
    let alice_btc_pubkey = parse_pubkey(flag(flags, "alice-btc-pubkey")?)
        .map_err(|e| format!("--alice-btc-pubkey: {e}"))?;
    let bob_btc_pubkey = parse_pubkey(flag(flags, "bob-btc-pubkey")?)
        .map_err(|e| format!("--bob-btc-pubkey: {e}"))?;
    let sats = flag_u64(flags, "sats")?;
    let amount_micronoid = flag_u64(flags, "amount-micronoid")?;
    let locktime = flag_u32(flags, "locktime")?;
    let variant_opt = parse_variant(flags)?;
    let cv_opt = parse_contract_version(flags)?;

    let bundle_bytes = read_regular_file_bounded(
        Path::new(bundle_path),
        "--bundle",
        MAX_BUNDLE_FILE_BYTES,
        false,
    )?;
    let text = String::from_utf8(bundle_bytes)
        .map_err(|_| format!("--bundle {bundle_path}: not valid UTF-8"))?;
    let (public, _bundle_status) =
        open_btc_bundle(&text, flags.contains_key("allow-unchecked-bundle"))?;
    public.validate().map_err(|e| e.to_string())?;

    let terms = BtcBobTerms {
        profile,
        variant: variant_opt,
        contract_version: cv_opt,
        bob_noid,
        amount_micronoid,
        sats,
        locktime,
        alice_btc_pubkey,
        bob_btc_pubkey,
    };
    public.check_bob_terms(&terms).map_err(|e| e.to_string())?;

    // Equivalence proof verification policy:
    // - --skip-equiv-check-regtest-only is REFUSED on btc-signet and btc-mainnet!
    // - --receipt FILE requires --equiv-prove BIN and verifies against pinned EQUIV_IMAGE_ID!
    // - Without --receipt on btc-signet: records equiv_verified = false (blocking LockBtc) and does NOT
    //   burn the T9 hashlock registry until `btc verify-equiv` succeeds (LOW-4).
    let skip_equiv = flags.contains_key("skip-equiv-check-regtest-only");
    if skip_equiv && profile != BtcProfileName::BtcRegtest {
        return Err(format!(
            "--skip-equiv-check-regtest-only is forbidden on {profile} (regtest only)"
        ));
    }
    let (equiv_receipt_sha256, equiv_image_id, equiv_verified) =
        if let Some(receipt_path) = opt_flag(flags, "receipt") {
            if skip_equiv {
                return Err("do not combine --receipt with --skip-equiv-check-regtest-only".into());
            }
            let bin = opt_flag(flags, "equiv-prove").ok_or_else(|| {
                "--receipt requires --equiv-prove BIN so this tool verifies the RISC Zero receipt against the pinned image id"
                    .to_string()
            })?;
            let (rsha, img_hex) = verify_equiv_receipt(&public, Path::new(receipt_path), Path::new(bin))?;
            (Some(rsha), Some(img_hex), true)
        } else if skip_equiv {
            eprintln!(
                "WARNING: --skip-equiv-check-regtest-only set on btc-regtest; skipping SHA-256<->Poseidon2b receipt check"
            );
            (None, None, true)
        } else {
            eprintln!(
                "WARNING: no --receipt verified; recording equiv_verified=false (run `swap-cli btc verify-equiv` before locking BTC)"
            );
            (None, None, false)
        };

    let now = now_unix();
    let mut file = BtcSwapFile::new_bob(
        public,
        &terms,
        equiv_receipt_sha256,
        equiv_image_id,
        equiv_verified,
        now,
    )
    .map_err(|e| e.to_string())?;

    if let Some(key_path) = opt_flag(flags, "btc-key") {
        let pass = read_passphrase(flags)?;
        let kdf = kdf_params(flags)?;
        let bk = BtcKeyFile::load(Path::new(key_path))
            .and_then(|f| f.open(&pass))
            .map_err(|e| format!("--btc-key: {e}"))?;
        file.attach_btc_key(&bk, &pass, &kdf)
            .map_err(|e| format!("--btc-key: {e}"))?;
    }

    // LOW-4: Only consume the T9 hashlock registry once equivalence is verified (avoids burning T9 on unverified files).
    if file.equiv_verified {
        register_hashlock(flags, &out_path, &file.public.hashlock, "bob")?;
    }
    file.save_new(&out_path).map_err(|e| e.to_string())?;

    print_json(&json!({
        "role": "bob",
        "chain": "btc",
        "profile": file.public.profile.as_str(),
        "network": file.public.network.as_str(),
        "phase": file.phase.as_str(),
        "swap_file": out_path.display().to_string(),
        "hashlock": format!("0x{}", hex::encode(file.public.hashlock)),
        "noid_claim_authority": file.public.noid_claim_authority,
        "contract_root": file.public.contract_root,
        "p2wsh_address": file.public.p2wsh_address,
        "redeem_script_hex": file.public.redeem_script_hex,
        "sats": file.public.sats,
        "locktime": file.public.locktime,
        "amount_micronoid": file.public.amount_micronoid,
        "deadline_height": file.public.deadline_height,
        "lock_by_height": file.public.lock_by_height,
        "equiv_verified": file.equiv_verified,
        "equiv_receipt_sha256": file.equiv_receipt_sha256,
        "equiv_image_id": file.equiv_image_id,
    }))
}

fn verify_equiv_receipt(
    public: &BtcSwapPublic,
    receipt_path: &Path,
    bin_path: &Path,
) -> Res<(String, String)> {
    let rbytes = read_regular_file_bounded(receipt_path, "--receipt", MAX_RECEIPT_FILE_BYTES, false)?;
    let auth_bytes = public.authority().map_err(|e| e.to_string())?.0;
    let step = Step::EquivVerify {
        bin: bin_path.to_path_buf(),
        variant: public.variant,
        h: public.hashlock,
        a: auth_bytes,
        receipt: receipt_path.to_path_buf(),
    };
    let stdout = match ProcessRunner.run(&step) {
        Ok(StepOutput::Verified { stdout }) => stdout,
        Ok(_) => return Err("equivalence verifier returned unexpected output".into()),
        Err(e) => return Err(format!("equivalence verifier failed: {e}")),
    };
    let img = parse_verify_output(&stdout, public.variant, &public.hashlock, &auth_bytes)
        .map_err(|e| e.to_string())?;
    if img != EQUIV_IMAGE_ID {
        return Err(format!(
            "equivalence verifier image id {} does not match pinned {}",
            hex::encode(img),
            hex::encode(EQUIV_IMAGE_ID)
        ));
    }
    Ok((hex::encode(sha256(&rbytes)), hex::encode(img)))
}

fn cmd_verify_equiv(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let swap_str = swap_path_from(positional, flags)?;
    let swap_path = PathBuf::from(swap_str);
    let receipt_path = PathBuf::from(flag(flags, "receipt")?);
    let bin_path = PathBuf::from(flag(flags, "equiv-prove")?);

    let _lock = SwapLock::acquire(&swap_path, Duration::from_secs(5)).map_err(|e| e.to_string())?;
    let mut file = BtcSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    ensure_profile_enabled(file.public.profile).map_err(|e| e.to_string())?;
    if file.role != Role::Bob {
        return Err("`btc verify-equiv` is for Bob's BTC swap file only".into());
    }
    if file.phase.is_terminal() {
        return Err(format!(
            "swap file is in terminal phase {}; refusing verify-equiv",
            file.phase
        ));
    }
    if file.equiv_verified {
        return Err("equivalence proof is already verified on this swap file".into());
    }
    let (rsha, img_hex) = verify_equiv_receipt(&file.public, &receipt_path, &bin_path)?;
    register_hashlock(flags, &swap_path, &file.public.hashlock, "bob")?;
    let now = now_unix();
    file.equiv_receipt_sha256 = Some(rsha);
    file.equiv_image_id = Some(img_hex);
    file.equiv_verified = true;
    file.record_history("equiv_verified", file.phase, file.phase, now);
    file.save(&swap_path).map_err(|e| e.to_string())?;
    print_json(&json!({
        "swap_file": swap_path.display().to_string(),
        "equiv_verified": file.equiv_verified,
        "equiv_receipt_sha256": file.equiv_receipt_sha256,
        "equiv_image_id": file.equiv_image_id,
    }))
}

// ---------------------------------------------------------------- btc btckey

fn cmd_btckey(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(BTC_USAGE)?.as_str();
    match sub {
        "new" => {
            if std::io::stdin().is_terminal() {
                return Err(
                    "`btc btckey new` reads `<pubkey_hex>\\n<privkey_hex>\\n` from a pipe only; stdin is a terminal"
                        .into(),
                );
            }
            let pass = read_passphrase(flags)?;
            let kdf = kdf_params(flags)?;
            let text = read_stdin_limited(4096)?;
            let key = parse_keygen_output(&text).map_err(|e| e.to_string())?;
            if let Some(swap_str) = opt_flag(flags, "swap") {
                if flags.contains_key("out") {
                    return Err("give --swap FILE or --out KEYFILE, not both".into());
                }
                let p = PathBuf::from(swap_str);
                let _lock = SwapLock::acquire(&p, Duration::from_secs(5)).map_err(|e| e.to_string())?;
                let mut file = BtcSwapFile::load(&p).map_err(|e| e.to_string())?;
                file.attach_btc_key(&key, &pass, &kdf).map_err(|e| e.to_string())?;
                file.save(&p).map_err(|e| e.to_string())?;
                print_json(&json!({
                    "pubkey": crate::btckey::pubkey_hex(&key.pubkey()),
                    "swap_file": p.display().to_string(),
                    "role": file.role.to_string(),
                    "sealed": true,
                }))
            } else {
                let out = PathBuf::from(flag(flags, "out")?);
                let kf = BtcKeyFile::create(&key, &pass, &kdf).map_err(|e| e.to_string())?;
                kf.save_new(&out).map_err(|e| e.to_string())?;
                print_json(&json!({
                    "pubkey": kf.pubkey,
                    "btc_key_file": out.display().to_string(),
                }))
            }
        }
        "address" => {
            let path_str = opt_flag(flags, "swap")
                .or_else(|| positional.get(1).map(String::as_str))
                .ok_or(BTC_USAGE)?;
            let bytes = read_regular_file_bounded(
                Path::new(path_str),
                "btckey",
                MAX_BUNDLE_FILE_BYTES,
                false,
            )?;
            let val: Value =
                serde_json::from_slice(&bytes).map_err(|_| format!("{path_str}: not JSON"))?;
            if is_btc_swap_json(&val) {
                let file = BtcSwapFile::load(Path::new(path_str)).map_err(|e| e.to_string())?;
                let own = file.own_btc_pubkey().map_err(|e| e.to_string())?;
                print_json(&json!({
                    "role": file.role.to_string(),
                    "pubkey": crate::btckey::pubkey_hex(&own),
                    "p2wsh_address": file.public.p2wsh_address,
                    "sealed_btc_key": file.sealed_btc_key.is_some(),
                }))
            } else {
                let kf = BtcKeyFile::load(Path::new(path_str)).map_err(|e| e.to_string())?;
                print_json(&json!({ "pubkey": kf.pubkey }))
            }
        }
        "emit" => {
            if std::io::stdout().is_terminal() {
                return Err(
                    "`btc btckey emit` writes a raw private key to a pipe only; stdout is a terminal"
                        .into(),
                );
            }
            let path_str = opt_flag(flags, "swap")
                .or_else(|| positional.get(1).map(String::as_str))
                .ok_or(BTC_USAGE)?;
            let pass = read_passphrase(flags)?;
            let bytes = read_regular_file_bounded(
                Path::new(path_str),
                "btckey",
                MAX_BUNDLE_FILE_BYTES,
                false,
            )?;
            let val: Value =
                serde_json::from_slice(&bytes).map_err(|_| format!("{path_str}: not JSON"))?;
            let key = if is_btc_swap_json(&val) {
                BtcSwapFile::load(Path::new(path_str))
                    .map_err(|e| e.to_string())?
                    .decrypt_btc_key(&pass)
                    .map_err(|e| e.to_string())?
            } else {
                BtcKeyFile::load(Path::new(path_str))
                    .and_then(|f| f.open(&pass))
                    .map_err(|e| e.to_string())?
            };
            let line = Zeroizing::new(format!("{}\n", key.emit_hex().as_str()));
            let mut out = std::io::stdout().lock();
            out.write_all(line.as_bytes())
                .and_then(|()| out.flush())
                .map_err(|e| format!("stdout: {e}"))
        }
        _ => Err(BTC_USAGE.into()),
    }
}

// ---------------------------------------------------------------- btc secret

fn cmd_secret(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let path_str = swap_path_from(positional, flags)?;
    let file = BtcSwapFile::load(Path::new(path_str)).map_err(|e| e.to_string())?;
    let pass = read_passphrase(flags)?;
    let secret = file.decrypt_secret(&pass).map_err(|e| e.to_string())?;
    eprintln!(
        "WARNING: swap secret emitted on stdout. Pipe it directly to equiv-prove or btc/scripts/live.js claim; never log or pass on argv."
    );
    let hex_str = Zeroizing::new(crate::secret::hex32(secret.bytes()));
    let line = Zeroizing::new(format!("{}\n", hex_str.as_str()));
    let mut out = std::io::stdout().lock();
    out.write_all(line.as_bytes())
        .and_then(|()| out.flush())
        .map_err(|e| format!("stdout: {e}"))
}

// ---------------------------------------------------------------- btc intent

fn cmd_intent(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(BTC_USAGE)?.as_str();
    let path_str = opt_flag(flags, "swap")
        .or_else(|| positional.get(1).map(String::as_str))
        .ok_or(BTC_USAGE)?;
    let path = PathBuf::from(path_str);
    match sub {
        "show" => {
            let file = BtcSwapFile::load(&path).map_err(|e| e.to_string())?;
            print_json(&json!({
                "phase": file.phase.as_str(),
                "role": file.role.to_string(),
                "pending_intent": file.pending_intent,
            }))
        }
        "set" => {
            let kind: BtcPendingIntentKind = flag(flags, "kind")?
                .parse()
                .map_err(|e: String| format!("--kind: {e}"))?;
            let note = opt_flag(flags, "note").map(str::to_string);
            let _lock = SwapLock::acquire(&path, Duration::from_secs(5)).map_err(|e| e.to_string())?;
            let mut file = BtcSwapFile::load(&path).map_err(|e| e.to_string())?;
            if let Some(existing) = &file.pending_intent {
                return Err(format!(
                    "pending_intent `{}` is already set; clear it first before setting `{kind}`",
                    existing.kind
                ));
            }
            file.check_intent_allowed(kind).map_err(|e| e.to_string())?;
            let now = now_unix();
            file.pending_intent = Some(BtcPendingIntent {
                kind,
                created_at: now,
                note,
            });
            file.record_history(format!("intent_set:{kind}"), file.phase, file.phase, now);
            file.save(&path).map_err(|e| e.to_string())?;
            print_json(&json!({
                "phase": file.phase.as_str(),
                "pending_intent": file.pending_intent,
            }))
        }
        "clear" => {
            let _lock = SwapLock::acquire(&path, Duration::from_secs(5)).map_err(|e| e.to_string())?;
            let mut file = BtcSwapFile::load(&path).map_err(|e| e.to_string())?;
            let previous = file.pending_intent.take();
            let now = now_unix();
            if let Some(ref prev) = previous {
                file.record_history(
                    format!("intent_cleared:{}", prev.kind),
                    file.phase,
                    file.phase,
                    now,
                );
            }
            file.save(&path).map_err(|e| e.to_string())?;
            print_json(&json!({
                "phase": file.phase.as_str(),
                "cleared": previous,
                "pending_intent": file.pending_intent,
            }))
        }
        _ => Err(BTC_USAGE.into()),
    }
}

// ---------------------------------------------------------------- Parano1d & BTC observation helpers

fn observe_noid_for_btc(
    file: &BtcSwapFile,
    flags: &HashMap<String, Vec<String>>,
    net: &NetCfg,
) -> Res<(NoidObservation, Box<dyn JsonRpc>, Option<Box<dyn JsonRpc>>, bool)> {
    let fixtures = collect_pair(flags, "noid-fixture", "noid-fixture-2")?;
    let rpcs = collect_pair(flags, "noid-rpc", "noid-rpc-2")?;
    if fixtures.is_empty() == rpcs.is_empty() {
        return Err("give exactly one of --noid-fixture FILE or --noid-rpc URL".into());
    }
    let is_live = !rpcs.is_empty();
    let (primary_rpc, second_rpc): (Box<dyn JsonRpc>, Option<Box<dyn JsonRpc>>) = if is_live {
        ensure_distinct_urls("--noid-rpc", &rpcs)?;
        let p = open_rpc_url(net, &rpcs[0])?;
        let s = rpcs.get(1).map(|u| open_rpc_url(net, u)).transpose()?;
        (p, s)
    } else {
        ensure_distinct_files("--noid-fixture", &fixtures)?;
        let p: Box<dyn JsonRpc> =
            Box::new(FixtureRpc::from_file(Path::new(&fixtures[0])).map_err(|e| e.to_string())?);
        let s: Option<Box<dyn JsonRpc>> = match fixtures.get(1) {
            Some(f) => Some(Box::new(
                FixtureRpc::from_file(Path::new(f)).map_err(|e| e.to_string())?,
            )),
            None => None,
        };
        (p, s)
    };

    let poll_one = |rpc: &dyn JsonRpc, skip_mempool: bool| {
        NoidWatcher::new(rpc, file.public.contract_opening_hex.clone())
            .with_agreed_amount(file.public.amount_micronoid)
            .with_tracked_slot(file.noid_funded_slot, file.noid_funded_slot.is_some())
            .with_skip_mempool_scan(skip_mempool)
            .observe(file.submitted_noid_txid.as_deref())
    };

    // P1-9 (`02:M4`): Poll primary and second Parano1d nodes independently so a down primary
    // fails over to the healthy secondary (while recording `second_error` so spends stay fail-closed).
    match poll_one(&*primary_rpc, false) {
        Ok(mut noid) => {
            if let Some(sec_rpc) = &second_rpc {
                match poll_one(&**sec_rpc, true) {
                    Ok(o) => noid.second = Some(Box::new(o)),
                    Err(e) => {
                        noid.second_error = Some(format!("parano1d watcher (second node): {e}"))
                    }
                }
            }
            noid.single_node_ok = flags.contains_key("single-node-ok");
            Ok((noid, primary_rpc, second_rpc, is_live))
        }
        Err(e1) => {
            let Some(sec_rpc) = second_rpc else {
                return Err(format!("parano1d watcher: {e1}"));
            };
            match poll_one(&*sec_rpc, false) {
                Ok(mut noid) => {
                    noid.second = None;
                    noid.second_error = Some(format!("primary Parano1d node failed: {e1}"));
                    noid.single_node_ok = false;
                    Ok((noid, sec_rpc, None, is_live))
                }
                Err(e2) => Err(format!(
                    "both Parano1d nodes failed: primary=({e1}); second=({e2})"
                )),
            }
        }
    }
}

fn observe_btc_for_swap(
    file: &BtcSwapFile,
    flags: &HashMap<String, Vec<String>>,
    net: &NetCfg,
    now_override: Option<u64>,
) -> Res<(BtcObservation, bool)> {
    let fixtures = collect_pair(flags, "btc-fixture", "btc-fixture-2")?;
    let rpcs = collect_pair(flags, "btc-rpc", "btc-rpc-2")?;
    let esploras = collect_pair(flags, "btc-esplora", "btc-esplora-2")?;
    let modes = usize::from(!fixtures.is_empty())
        + usize::from(!rpcs.is_empty())
        + usize::from(!esploras.is_empty());
    if modes != 1 {
        return Err(
            "give exactly one of --btc-fixture FILE, --btc-rpc URL, or --btc-esplora URL".into(),
        );
    }
    let single_node_ok = flags.contains_key("single-node-ok");
    let now = now_override.unwrap_or_else(now_unix);
    let redeem_script = file.public.redeem_script_bytes().map_err(|e| e.to_string())?;
    let query = BtcWatchQuery {
        p2wsh_address: file.public.p2wsh_address.clone(),
        redeem_script,
        hashlock: file.public.hashlock,
        expected_sats: file.public.sats,
        funding_txid: file.observed_funding_txid.clone(),
        funding_vout: file.observed_funding_vout,
        spend_txid: opt_flag(flags, "spend-txid").map(str::to_string),
    };

    if !fixtures.is_empty() {
        ensure_distinct_files("--btc-fixture", &fixtures)?;
        let load_fx = |path_str: &str| {
            BtcFixture::load(Path::new(path_str)).map(|mut s| {
                if let Some(t) = now_override {
                    s.observed_at = t;
                }
                s
            })
        };
        match load_fx(&fixtures[0]) {
            Ok(primary) => {
                let mut second = None;
                let mut second_error = None;
                if let Some(f2) = fixtures.get(1) {
                    match load_fx(f2) {
                        Ok(s) => second = Some(s),
                        Err(e) => second_error = Some(e.to_string()),
                    }
                }
                return Ok((
                    BtcObservation {
                        primary,
                        second,
                        second_error,
                        single_node_ok,
                    },
                    false,
                ));
            }
            Err(e1) => {
                let Some(f2) = fixtures.get(1) else {
                    return Err(format!("btc fixture: {e1}"));
                };
                match load_fx(f2) {
                    Ok(s2) => {
                        return Ok((
                            BtcObservation {
                                primary: s2,
                                second: None,
                                second_error: Some(format!("primary BTC fixture failed: {e1}")),
                                single_node_ok: false,
                            },
                            false,
                        ));
                    }
                    Err(e2) => {
                        return Err(format!(
                            "both BTC fixtures failed: primary=({e1}); second=({e2})"
                        ));
                    }
                }
            }
        }
    }

    if !rpcs.is_empty() {
        ensure_distinct_urls("--btc-rpc", &rpcs)?;
        let rpc1 = open_rpc_url(net, &rpcs[0])?;
        let rpc2 = rpcs.get(1).map(|u2| open_rpc_url(net, u2)).transpose()?;
        // P1-9 (`02:M4`, `01:L-3`): Poll both Bitcoin Core RPCs independently so a failing primary
        // cannot hide Alice's revealed secret on the secondary node!
        match poll_btc_core_rpc(&*rpc1, &query, now) {
            Ok(mut primary) => {
                let mut second = None;
                let mut second_error = None;
                if let Some(r2) = &rpc2 {
                    match poll_btc_core_rpc(&**r2, &query, now) {
                        Ok(mut s2) => {
                            if primary.tip_height != s2.tip_height {
                                let common = primary.tip_height.min(s2.tip_height);
                                if primary.tip_height > common {
                                    if let Ok(h) = fetch_common_hash_core_rpc(&*rpc1, common) {
                                        primary.block_hash_at_common = Some((common, h));
                                    }
                                } else if let Ok(h) = fetch_common_hash_core_rpc(&**r2, common) {
                                    s2.block_hash_at_common = Some((common, h));
                                }
                            }
                            second = Some(s2);
                        }
                        Err(e) => second_error = Some(e.to_string()),
                    }
                }
                return Ok((
                    BtcObservation {
                        primary,
                        second,
                        second_error,
                        single_node_ok,
                    },
                    true,
                ));
            }
            Err(e1) => {
                let Some(r2) = &rpc2 else {
                    return Err(format!("btc core rpc watcher: {e1}"));
                };
                match poll_btc_core_rpc(&**r2, &query, now) {
                    Ok(s2) => {
                        return Ok((
                            BtcObservation {
                                primary: s2,
                                second: None,
                                second_error: Some(format!("primary BTC core rpc failed: {e1}")),
                                single_node_ok: false,
                            },
                            true,
                        ));
                    }
                    Err(e2) => {
                        return Err(format!(
                            "both BTC core RPCs failed: primary=({e1}); second=({e2})"
                        ));
                    }
                }
            }
        }
    }

    ensure_distinct_urls("--btc-esplora", &esploras)?;
    let c1 = EsploraClient::new(
        &esploras[0],
        net.curl,
        net.curl_path.as_deref(),
        net.timeout,
        net.allow_plain_http,
    )
    .map_err(|e| e.to_string())?;
    let c2 = esploras
        .get(1)
        .map(|u2| {
            EsploraClient::new(
                u2,
                net.curl,
                net.curl_path.as_deref(),
                net.timeout,
                net.allow_plain_http,
            )
            .map_err(|e| e.to_string())
        })
        .transpose()?;
    // P1-9 (`02:M4`, `01:L-3`): Poll both Esplora explorers independently so a failing primary
    // cannot hide Alice's revealed secret on explorer 2!
    match poll_esplora_http(&c1, &query, now) {
        Ok(mut primary) => {
            let mut second = None;
            let mut second_error = None;
            if let Some(c2_ref) = &c2 {
                match poll_esplora_http(c2_ref, &query, now) {
                    Ok(mut s2) => {
                        if primary.tip_height != s2.tip_height {
                            let common = primary.tip_height.min(s2.tip_height);
                            if primary.tip_height > common {
                                if let Ok(h) = c1.fetch_block_hash_at(common) {
                                    primary.block_hash_at_common = Some((common, h));
                                }
                            } else if let Ok(h) = c2_ref.fetch_block_hash_at(common) {
                                s2.block_hash_at_common = Some((common, h));
                            }
                        }
                        second = Some(s2);
                    }
                    Err(e) => second_error = Some(e.to_string()),
                }
            }
            Ok((
                BtcObservation {
                    primary,
                    second,
                    second_error,
                    single_node_ok,
                },
                true,
            ))
        }
        Err(e1) => {
            let Some(c2_ref) = &c2 else {
                return Err(format!("btc esplora watcher: {e1}"));
            };
            match poll_esplora_http(c2_ref, &query, now) {
                Ok(s2) => Ok((
                    BtcObservation {
                        primary: s2,
                        second: None,
                        second_error: Some(format!("primary BTC esplora failed: {e1}")),
                        single_node_ok: false,
                    },
                    true,
                )),
                Err(e2) => Err(format!(
                    "both BTC esplora explorers failed: primary=({e1}); second=({e2})"
                )),
            }
        }
    }
}

// ---------------------------------------------------------------- btc tick

fn cmd_tick(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let swap_str = swap_path_from(positional, flags)?;
    let swap_path = PathBuf::from(swap_str);
    let write = flags.contains_key("write");
    let _lock = if write {
        Some(SwapLock::acquire(&swap_path, Duration::from_secs(5)).map_err(|e| e.to_string())?)
    } else {
        None
    };

    let mut file = BtcSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    ensure_profile_enabled(file.public.profile).map_err(|e| e.to_string())?;

    let now_flag = match opt_flag(flags, "now") {
        Some(t) => Some(t.parse::<u64>().map_err(|e| format!("--now: {e}"))?),
        None => None,
    };
    let net = parse_net(flags)?;
    let (mut noid, _noid_rpc, _noid_rpc_2, noid_live) = observe_noid_for_btc(&file, flags, &net)?;
    let (btc, btc_live) = observe_btc_for_swap(&file, flags, &net, now_flag)?;
    if now_flag.is_some() && (noid_live || btc_live) {
        return Err(
            "--now is for recorded fixtures only: refused together with live --noid-rpc / --btc-rpc / --btc-esplora"
                .into(),
        );
    }
    let now = match now_flag {
        Some(t) => {
            noid.observed_at = Some(t);
            if let Some(ref mut sec) = noid.second {
                sec.observed_at = Some(t);
            }
            t
        }
        None => now_unix(),
    };

    let phase_before = file.phase;
    let decision = decide(&file, &noid, &btc, now);
    if write {
        apply_decision(&mut file, &decision, now).map_err(|e| e.to_string())?;
        file.save(&swap_path).map_err(|e| e.to_string())?;
    }

    // Never leak raw secret bytes in tick JSON output; expose only action kind & metadata (or redacted preimage).
    let action_json = match &decision.action {
        crate::btc_engine::BtcAction::ClaimNoid {
            call_height,
            fee_micronoid,
            ..
        } => json!({
            "action": "claim_noid",
            "call_height": call_height,
            "fee_micronoid": fee_micronoid,
            "preimage_verified": true,
        }),
        other => serde_json::to_value(other).map_err(|e| e.to_string())?,
    };

    let i5_load = file.public.check_i5_load_warning();
    let mut notes = decision.notes;
    if let Ok(Some(ref warning)) = i5_load {
        notes.push(warning.clone());
    }
    let i5_json = params::i5_load_status_json(&i5_load);

    print_json(&json!({
        "now": now,
        "role": file.role.to_string(),
        "profile": file.public.profile.as_str(),
        "phase_before": phase_before.as_str(),
        "phase_after": if write { file.phase.as_str() } else { decision.next_phase.as_str() },
        "action": action_json,
        "learned_secret_found": decision.learned_secret.is_some(),
        "observed_funding_txid": decision.observed_funding_txid,
        "observed_funding_vout": decision.observed_funding_vout,
        "noid_tip": noid.tip,
        "noid_funded_final": decision.observed_noid_final,
        "btc_tip": btc.primary.tip_height,
        "btc_confirmations": btc.conservative_confirmations(),
        "pending_intent": file.pending_intent,
        "written": write,
        "notes": notes,
        "i5": i5_json,
    }))
}

// ---------------------------------------------------------------- btc claim

fn fetch_slot_hint(rpc: &dyn JsonRpc, recipient_bytes: &[u8; 32]) -> Res<u32> {
    let mut salt = recipient_bytes.to_vec();
    let mut rnd = [0u8; 16];
    getrandom::getrandom(&mut rnd).map_err(|e| format!("slot hint entropy: {e}"))?;
    salt.extend_from_slice(&rnd);
    let v = match rpc.call("paranoid_getSlotHintsSalted", json!([1, hex::encode(salt)])) {
        Ok(v) => v,
        Err(RpcError::Remote { code: -32601, .. } | RpcError::Fixture(_)) => rpc
            .call("paranoid_getSlotHints", json!([1]))
            .map_err(|e| format!("paranoid_getSlotHints: {e}"))?,
        Err(e) => return Err(format!("paranoid_getSlotHintsSalted: {e}")),
    };
    v.as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_u64)
        .and_then(|s| u32::try_from(s).ok())
        .ok_or_else(|| "getSlotHints: expected [u32]".to_string())
}

fn find_live_instance(file: &BtcSwapFile, noid: &NoidObservation) -> Res<NoidInstance> {
    let matches: Vec<_> = noid
        .all_instances()
        .into_iter()
        .filter(|st| {
            st.instance.amount_micronoid == file.public.amount_micronoid
                && st.matches_opening == Some(true)
        })
        .collect();
    if let (Some(slot), Some(cid)) = (file.noid_funded_slot, file.noid_funded_creation_id) {
        if let Some(found) = matches
            .iter()
            .find(|st| st.instance.slot_index == slot && st.instance.creation_id == cid)
        {
            return Ok(found.instance.clone());
        }
    }
    if matches.len() == 1 {
        return Ok(matches[0].instance.clone());
    }
    if matches.is_empty() {
        return Err("no matching funded Parano1d HTLC instance found on node".into());
    }
    Err(format!(
        "ambiguous Parano1d contract root: {} matching instances found",
        matches.len()
    ))
}

fn cmd_claim(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let swap_str = swap_path_from(positional, flags)?;
    let swap_path = PathBuf::from(swap_str);
    let submit = flags.contains_key("submit");
    if submit && flags.contains_key("dry-run") {
        return Err("--submit and --dry-run conflict; specify at most one".into());
    }
    if submit && !flags.contains_key("noid-rpc") {
        return Err("--submit requires a live --noid-rpc URL (cannot submit to a fixture)".into());
    }

    let _lock = if submit {
        Some(SwapLock::acquire(&swap_path, Duration::from_secs(5)).map_err(|e| e.to_string())?)
    } else {
        None
    };

    let mut file = BtcSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    ensure_profile_enabled(file.public.profile).map_err(|e| e.to_string())?;
    // HIGH-4: Refuse terminal phases immediately before polling or proving!
    if file.phase.is_terminal() {
        return Err(format!(
            "swap file is in terminal phase {}; refusing `btc claim`",
            file.phase
        ));
    }

    let now_flag = match opt_flag(flags, "now") {
        Some(t) => Some(t.parse::<u64>().map_err(|e| format!("--now: {e}"))?),
        None => None,
    };
    let net = parse_net(flags)?;
    let (mut noid, noid_rpc, noid_rpc_2, noid_live) = observe_noid_for_btc(&file, flags, &net)?;
    if now_flag.is_some() && noid_live {
        return Err("--now is for recorded fixtures only".into());
    }
    let now = match now_flag {
        Some(t) => {
            noid.observed_at = Some(t);
            if let Some(ref mut sec) = noid.second {
                sec.observed_at = Some(t);
            }
            t
        }
        None => now_unix(),
    };

    // HIGH-4 & P1-9 (`02:M4`): For Alice, enforce strict dual-node consensus & freshness before refunding.
    // For Bob holding a cryptographically verified secret, downgrade dual-node issues to warnings so
    // a single down, lagging, or hostile node can NEVER block Bob's urgent NOID claim!
    let gates = file.public.profile.gates();
    let mut warnings: Vec<String> = Vec::new();
    let bob_has_verified_secret =
        file.role == Role::Bob && file.revealed_secret_bytes().is_some();
    let noid_issues = noid_dual_node_issues(&file, &noid, gates, now);
    if !noid_issues.is_empty() {
        if bob_has_verified_secret {
            for issue in &noid_issues {
                warnings.push(format!("WARNING (urgent Bob claim): {issue}"));
            }
        } else {
            return Err(format!(
                "refusing `btc claim`: Parano1d watcher issues: {}",
                noid_issues.join("; ")
            ));
        }
    }

    let opening = file.public.opening().map_err(|e| e.to_string())?;
    if detect_contract_version(&opening) != Some(file.public.contract_version) {
        return Err("contract opening does not match file contract_version".into());
    }
    // P1-9: For Bob's urgent claim, if primary lacks epoch_anchor / live instance or reports tip >= D
    // while second node has a valid live claim view (< D), fail over to the second node!
    let use_second_for_bob = bob_has_verified_secret
        && noid.second.as_deref().is_some_and(|sec| {
            let primary_bad = noid.epoch_anchor.is_none()
                || noid.tip.saturating_add(1) >= file.public.deadline_height
                || find_live_instance(&file, &noid).is_err();
            let second_good = sec.epoch_anchor.is_some()
                && sec.tip.saturating_add(1) < file.public.deadline_height
                && find_live_instance(&file, sec).is_ok();
            primary_bad && second_good
        })
        && noid_rpc_2.is_some();
    let (active_noid, active_rpc): (&NoidObservation, &dyn JsonRpc) = if use_second_for_bob {
        warnings.push(
            "WARNING (urgent Bob claim): failing over from primary to second Parano1d node for claim construction"
                .into(),
        );
        (
            noid.second.as_deref().expect("checked"),
            noid_rpc_2.as_deref().expect("checked"),
        )
    } else {
        (&noid, &*noid_rpc)
    };

    let epoch_anchor = active_noid
        .epoch_anchor
        .ok_or_else(|| "parano1d watcher did not return epoch_anchor".to_string())?;
    let instance = find_live_instance(&file, active_noid)?;
    let call_height = active_noid
        .tip
        .checked_add(1)
        .ok_or_else(|| "Parano1d tip overflows u64".to_string())?;
    // HIGH-4: Enforce T6 epoch rotation guard for Bob when OnTarget (unless --ignore-rotation-guard).
    if file.role == Role::Bob
        && params::classify_claim_height(call_height, file.public.deadline_height)
            == ClaimHeight::OnTarget
        && !flags.contains_key("ignore-rotation-guard")
    {
        if let RotationGuard::WaitForBoundary { blocks } = gates.rotation_guard(call_height) {
            return Err(format!(
                "T6 epoch rotation guard: {blocks} block(s) until Parano1d anchor rotates at child height {call_height}; wait for rotation or pass --ignore-rotation-guard"
            ));
        }
        if let RotationGuard::WaitForBoundary { blocks } = gates.auth_boundary_guard(call_height) {
            return Err(format!(
                "H-guard: {blocks} block(s) until Parano1d owner-authorization version boundary at child height {call_height}; wait for activation or pass --ignore-rotation-guard"
            ));
        }
    }
    let fee = match opt_flag(flags, "fee") {
        Some(f) => f.replace('_', "").parse::<u64>().map_err(|e| format!("--fee: {e}"))?,
        None => choose_noid_close_fee(&file, active_noid),
    };

    let to_override = match opt_flag(flags, "to") {
        Some(a) => Some(Address::parse(a).map_err(|e| format!("--to: {e}"))?),
        None => None,
    };

    let (branch, txid_hex, intent_hex, intent_bytes_len, amount_out, recipient, auth_version, plan_for_submit) =
        match file.role {
            Role::Bob => {
                if let Some(to) = to_override {
                    if to != opening.claim_recipient {
                        return Err(format!(
                            "--to {} disagrees with committed claim_recipient {}",
                            to.to_bech32(),
                            opening.claim_recipient.to_bech32()
                        ));
                    }
                }
                let secret_bytes = file.revealed_secret_bytes().ok_or_else(|| {
                    "Bob's BTC swap file has no verified revealed_secret_hex yet (run `swap-cli btc tick --write` after Alice reveals on Bitcoin)"
                        .to_string()
                })?;
                let secret = Secret::from_bytes(secret_bytes);
                let output_slot = match fetch_slot_hint(active_rpc, &opening.claim_recipient.0) {
                    Ok(s) => s,
                    Err(e1) => {
                        let fallback = if use_second_for_bob {
                            Some(&*noid_rpc)
                        } else {
                            noid_rpc_2.as_deref()
                        };
                        match fallback {
                            Some(fb) => {
                                warnings.push(format!(
                                    "WARNING: primary slot hint failed ({e1}); using fallback Parano1d node"
                                ));
                                fetch_slot_hint(fb, &opening.claim_recipient.0)?
                            }
                            None => return Err(e1),
                        }
                    }
                };
                let plan = build_claim(ClaimInputs {
                    opening: &opening,
                    instance: &instance,
                    output_slot,
                    fee_micronoid: fee,
                    epoch_anchor,
                    call_height,
                    hashlock: file.public.hashlock,
                    lock_kind: LockKind::Sha256,
                    variant: file.public.variant,
                    secret: &secret,
                })
                .map_err(|e| format!("build_claim: {e}"))?;
                // Extra node-style self-verification of encoded intent bytes
                let (decoded, decoded_txid) = verify_intent_bytes(&plan.intent_bytes, call_height)
                    .map_err(|e| format!("verify_intent_bytes: {e}"))?;
                if decoded_txid != plan.txid || decoded.opening != opening {
                    return Err("re-decoded claim intent mismatch".into());
                }
                let txid_hex = plan.txid_hex();
                let intent_hex = plan.intent_hex();
                let len = plan.intent_bytes.len();
                let out_amt = plan.amount_out;
                let recip = plan.recipient.to_bech32();
                let ver = format!("{:?}", plan.version);
                ("claim", txid_hex, intent_hex, len, out_amt, recip, ver, Some(plan))
            }
            Role::Alice => {
                if let Some(to) = to_override {
                    if to != opening.recovery_recipient {
                        return Err(format!(
                            "--to {} disagrees with committed recovery_recipient {}",
                            to.to_bech32(),
                            opening.recovery_recipient.to_bech32()
                        ));
                    }
                }
                let pass = read_passphrase(flags)?;
                let wallet_key = if let Some(wp) = opt_flag(flags, "wallet") {
                    WalletFile::load(Path::new(wp))
                        .and_then(|w| w.open(&pass))
                        .map_err(|e| format!("--wallet: {e}"))?
                } else {
                    WalletKey::from_secret(
                        file.decrypt_wallet(&pass)
                            .map_err(|e| format!("recovery wallet: {e}"))?,
                    )
                };
                let output_slot = fetch_slot_hint(&*noid_rpc, &opening.recovery_recipient.0)?;
                let rec_plan = build_recovery(RecoveryInputs {
                    opening: &opening,
                    instance: &instance,
                    key: &wallet_key,
                    output_slot,
                    fee,
                    epoch_anchor,
                    call_height,
                })
                .map_err(|e| format!("build_recovery: {e}"))?;
                let txid_hex = rec_plan.txid_hex();
                let intent_hex = rec_plan.intent_hex();
                let len = rec_plan.intent_bytes.len();
                let out_amt = rec_plan.amount_out;
                let recip = rec_plan.recipient.to_bech32();
                let ver = format!("{:?}", rec_plan.version);
                ("recovery", txid_hex, intent_hex, len, out_amt, recip, ver, None)
            }
        };

    if let Some(out_file) = opt_flag(flags, "intent-out") {
        write_new(Path::new(out_file), intent_hex.as_bytes())?;
    }

    if !submit {
        return print_json(&json!({
            "mode": "dry_run",
            "submitted": false,
            "role": file.role.to_string(),
            "branch": branch,
            "txid": txid_hex,
            "call_height": call_height,
            "authorization_version": auth_version,
            "fee_micronoid": fee,
            "amount_out_micronoid": amount_out,
            "recipient": recipient,
            "intent_bytes": intent_bytes_len,
            "self_verified": true,
            "warnings": warnings,
        }));
    }

    // P1-9 (`02:M4`, `I-1`): Submit to EVERY configured Parano1d node (`--noid-rpc`, `--noid-rpc-2`,
    // and `--submit-rpc`, deduplicated) so a single down/hostile node never blocks Bob's urgent claim!
    let mut urls = collect_pair(flags, "noid-rpc", "noid-rpc-2")?;
    if let Some(extra) = flags.get("submit-rpc") {
        for u in extra {
            if !urls.iter().any(|existing| existing == u) {
                urls.push(u.clone());
            }
        }
    }
    let mut nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    for u in &urls {
        match open_rpc_url(&net, u) {
            Ok(rpc) => nodes.push((redact_url(u), Box::new(RpcSubmitter(rpc)))),
            Err(e) if bob_has_verified_secret => {
                warnings.push(format!("WARNING: could not open submit RPC {}: {e}", redact_url(u)));
            }
            Err(e) => return Err(e),
        }
    }
    if nodes.is_empty() {
        return Err("no reachable Parano1d RPC URLs available to submit claim".into());
    }
    let refs: Vec<(&str, &dyn IntentSubmitter)> =
        nodes.iter().map(|(n, s)| (n.as_str(), s.as_ref())).collect();

    let submit_res = if let Some(plan) = &plan_for_submit {
        submit_claim(plan, &refs)
    } else {
        submit_intent_hex(&txid_hex, &intent_hex, &refs)
    };
    let submit_res = match submit_res {
        Ok(rep) => Ok((rep.accepted, rep.already_pending, rep.rejected)),
        Err(ClaimError::AllNodesRejected(rej)) => Err(rej),
        Err(e) => Err(vec![("submit".into(), e.to_string())]),
    };

    let now_save = now_unix();
    let (accepted, already_pending, rejected) = match submit_res {
        Ok(triple) => triple,
        Err(rej) => {
            // HIGH-4: Check surely_not_delivered across all rejections; if ANY node failure is
            // ambiguous (timeout/reset/HTTP error after send), persist submitted_noid_txid so future
            // `btc tick` calls track confirmation and never silently drop an in-flight txid!
            let all_not_delivered = !rej.is_empty()
                && rej
                    .iter()
                    .all(|(_, msg)| surely_not_delivered(msg) && !msg.contains("decode:"));
            if all_not_delivered {
                return Err(format!(
                    "all {} node(s) rejected {branch} intent (not delivered): {rej:?}",
                    rej.len()
                ));
            }
            file.submitted_noid_txid = Some(txid_hex.clone());
            file.record_history(
                format!("noid_{branch}_ambiguous:{txid_hex}"),
                file.phase,
                file.phase,
                now_save,
            );
            file.save(&swap_path).map_err(|e| e.to_string())?;
            return Err(format!(
                "ambiguous submit outcome (maybe_sent=true; persisted submitted_noid_txid={txid_hex} in swap file): {rej:?}"
            ));
        }
    };

    // HIGH-2 & HIGH-4: Persist submitted_noid_txid atomically so `NoidWatcher` tracks confirmation!
    file.submitted_noid_txid = Some(txid_hex.clone());
    file.record_history(
        format!("noid_{branch}_submitted:{txid_hex}"),
        file.phase,
        file.phase,
        now_save,
    );
    file.save(&swap_path).map_err(|e| e.to_string())?;

    print_json(&json!({
        "mode": "submit",
        "submitted": true,
        "maybe_sent": false,
        "role": file.role.to_string(),
        "branch": branch,
        "txid": txid_hex,
        "call_height": call_height,
        "authorization_version": auth_version,
        "fee_micronoid": fee,
        "amount_out_micronoid": amount_out,
        "recipient": recipient,
        "intent_bytes": intent_bytes_len,
        "self_verified": true,
        "accepted": accepted,
        "already_pending": already_pending,
        "rejected": rejected,
        "warnings": warnings,
    }))
}
