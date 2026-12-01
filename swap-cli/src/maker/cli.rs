//! CLI subcommand dispatch for the headless automated market maker daemon (`swap-cli maker`).
//!
//! Subcommands:
//! - `swap-cli maker init`
//! - `swap-cli maker check`
//! - `swap-cli maker tick`
//! - `swap-cli maker run`
//! - `swap-cli maker status`

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use htlc_harness::mm_vault::{build_mm_vault, MIN_CONTINUING_PAYMENT_FEE_BASE};
use serde::Serialize;
use serde_json::json;

use crate::parano1d_ext::preflight::{evaluate_preflight, NodeStatusInfo, PreflightOptions};
use crate::parano1d_ext::{
    normalize_fixed_hex, read_regular_file_bounded, redact_url, system_now_unix,
};
use crate::swapfile::SwapLock;
use crate::watch::exec::ExecJsonRpc;
use crate::watch::http::{is_loopback_http, normalize_endpoint, HttpJsonRpc, HttpUrl};
use crate::watch::{FixtureRpc, JsonRpc};

use super::config::{MakerAsset, MakerChain, MakerConfig, MakerMode};
use super::daemon::{
    ChainHealth, LiveAuthorization, MakerEngine, MakerTickInputs, MakerTickReport,
};
use super::pricing::{FixturePriceFeed, HttpPriceFeed, PriceFeed};
use super::state::MakerState;
use super::{MAX_NOID_DUAL_TIP_DIFF, MIN_NOID_DUST_MICRO};

type Res<T> = Result<T, String>;

const MAX_RPC_TIMEOUT_SECS: u64 = 600;
const MAX_LOCK_TIMEOUT_SECS: u64 = 60;
const DEFAULT_LOCK_TIMEOUT_SECS: u64 = 10;
const MAX_CHAIN_HEALTH_FIXTURE_BYTES: usize = 256 * 1024;
const MAX_RETAINED_RUN_REPORTS: usize = 16;
const DEFAULT_START_HEIGHT: u64 = 300_000;
const DEFAULT_PERIOD_BLOCKS: u64 = 2_880;
const DEFAULT_BUDGET_MICRONOID: u64 = 100_000_000;
const DEFAULT_MIN_RETAINED_MICRONOID: u64 = 1_000_000;
const DEFAULT_RECOVER_PERIODS: u64 = 30;
const DEFAULT_RUN_INTERVAL_SECS: u64 = 30;

const MAKER_USAGE: &str = "usage:
  swap-cli maker init --out CONFIG --state STATE --spending-key HEX --recovery-key HEX
                      [--payout-recipient HEX] [--chain eth-sepolia|eth-rehearsal|eth-mainnet|sol-devnet|sol-rehearsal|sol-mainnet]
                      [--asset eth|usdt|usdc|sol] [--start-height N] [--period-blocks N]
                      [--budget-micronoid N] [--max-payout-micronoid N] [--max-fee-micronoid N]
                      [--min-retained-micronoid N] [--recover-at N] [--expected-claim-fee-micronoid N]
                      [--vault-balance-micronoid N] [--kill-switch-file FILE] [--require-dual-rpc] [--force]
  swap-cli maker check --config FILE
  swap-cli maker tick --config FILE --state STATE
                      (--price-fixture FILE | --price-url URL)
                      (--noid-fixture FILE [--noid-fixture-2 FILE] | --noid-rpc URL [--noid-rpc-2 URL])
                      [--preflight-fixture FILE (fixtures only)] [--chain-health-fixture FILE (fixtures only)]
                      [--t21-share-bps N] [--t21-marker-tripped] [--proof-pool-ready N]
                      [--now UNIX (fixtures only)] [--write] [--lock-timeout-secs 1..=60]
                      [--live --i-understand-live-maker (live RPC/price feeds only)]
                      [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                      [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
  swap-cli maker run  --config FILE --state STATE [same flags as tick]
                      [--interval-secs N] [--max-ticks K]
  swap-cli maker status --state STATE [--config FILE]";

/// Entry point called by `swap-cli/src/main.rs` when the first command is `maker`.
pub fn run_maker_cmd(args: &[String]) -> Res<()> {
    let Some(sub) = args.first() else {
        return Err(MAKER_USAGE.to_string());
    };
    if sub == "-h" || sub == "--help" {
        return Err(MAKER_USAGE.to_string());
    }
    match sub.as_str() {
        "init" => cmd_init(&args[1..]),
        "check" => cmd_check(&args[1..]),
        "tick" => cmd_tick(&args[1..]),
        "run" => cmd_run(&args[1..]),
        "status" => cmd_status(&args[1..]),
        other => Err(format!("unknown maker subcommand {other:?}\n{MAKER_USAGE}")),
    }
}

// ---------------------------------------------------------------- flag parsing

fn is_forbidden_secret_flag(name: &str) -> bool {
    matches!(
        name,
        "secret"
            | "secret-hex"
            | "passphrase"
            | "passphrase-hex"
            | "password"
            | "api-key"
            | "spending-secret"
            | "recovery-secret"
            | "private-key"
    )
}

fn parse_flags(
    args: &[String],
    value_flags: &[&str],
    bool_flags: &[&str],
) -> Res<HashMap<String, String>> {
    let mut flags = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-h" || arg == "--help" {
            return Err(MAKER_USAGE.to_string());
        }
        let Some(raw_key) = arg.strip_prefix("--") else {
            return Err(format!(
                "unexpected positional argument {arg:?}\n{MAKER_USAGE}"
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
            if value_flags.contains(&name) || bool_flags.contains(&name) {
                return Err(format!(
                    "flag --{name}: pass value as a separate argument (never --flag=value)"
                ));
            }
            return Err(format!("unknown flag --{name}\n{MAKER_USAGE}"));
        }
        if bool_flags.contains(&name) {
            if flags.contains_key(name) {
                return Err(format!("duplicate flag --{name}"));
            }
            flags.insert(name.to_string(), "true".to_string());
            i += 1;
        } else if value_flags.contains(&name) {
            if flags.contains_key(name) {
                return Err(format!("duplicate flag --{name}"));
            }
            let Some(val) = args.get(i + 1) else {
                return Err(format!("flag --{name} requires a value"));
            };
            if val.is_empty() || val.starts_with('-') {
                return Err(format!("flag --{name} requires a non-empty value"));
            }
            flags.insert(name.to_string(), val.clone());
            i += 2;
        } else {
            return Err(format!("unknown flag --{name}\n{MAKER_USAGE}"));
        }
    }
    Ok(flags)
}

fn req_flag<'a>(flags: &'a HashMap<String, String>, key: &str) -> Res<&'a str> {
    flags
        .get(key)
        .map(String::as_str)
        .ok_or_else(|| format!("missing required flag --{key}"))
}

fn opt_flag<'a>(flags: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    flags.get(key).map(String::as_str)
}

fn parse_u64_flag(flags: &HashMap<String, String>, key: &str) -> Res<Option<u64>> {
    match opt_flag(flags, key) {
        Some(raw) => raw
            .replace('_', "")
            .parse::<u64>()
            .map(Some)
            .map_err(|e| format!("--{key}: invalid u64 {raw:?}: {e}")),
        None => Ok(None),
    }
}

fn parse_u32_flag(flags: &HashMap<String, String>, key: &str) -> Res<Option<u32>> {
    match opt_flag(flags, key) {
        Some(raw) => raw
            .replace('_', "")
            .parse::<u32>()
            .map(Some)
            .map_err(|e| format!("--{key}: invalid u32 {raw:?}: {e}")),
        None => Ok(None),
    }
}

fn parse_usize_flag(flags: &HashMap<String, String>, key: &str) -> Res<Option<usize>> {
    match opt_flag(flags, key) {
        Some(raw) => raw
            .replace('_', "")
            .parse::<usize>()
            .map(Some)
            .map_err(|e| format!("--{key}: invalid usize {raw:?}: {e}")),
        None => Ok(None),
    }
}

fn print_json<T: Serialize>(value: &T) -> Res<()> {
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("json: {e}"))?;
    println!("{text}");
    Ok(())
}

/// Scrub raw URLs (credentials, paths, query strings, and any inline `http(s)://...` tokens)
/// from runtime error strings so secrets/API keys never reach stdout, stderr, or persisted state.
pub fn scrub_sensitive_urls(msg: &str, urls: &[&str]) -> String {
    let mut out = msg.to_string();
    for &raw in urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clean = redact_url(trimmed);
        out = out.replace(raw, &clean);
        if trimmed != raw {
            out = out.replace(trimmed, &clean);
        }
        if let Some((scheme, rest)) = trimmed.split_once("://") {
            let cut = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let (authority, suffix) = rest.split_at(cut);
            let host = authority.rsplit_once('@').map_or(authority, |(creds, host)| {
                if !creds.is_empty() {
                    out = out.replace(&format!("{creds}@"), "");
                }
                host
            });
            if !suffix.is_empty() {
                out = out.replace(&format!("{scheme}://{host}{suffix}"), &clean);
                if suffix != "/" {
                    out = out.replace(&format!("{authority}{suffix}"), host);
                    out = out.replace(&format!("{host}{suffix}"), host);
                    out = out.replace(suffix, "");
                }
                if let Some((_, q)) = suffix.split_once('?') {
                    if !q.is_empty() {
                        out = out.replace(&format!("?{q}"), "");
                        out = out.replace(q, "<redacted>");
                    }
                }
            }
        }
    }
    // Redact any remaining inline http(s)://... token with path/query/credentials.
    let mut scrubbed = String::with_capacity(out.len());
    let mut rest = out.as_str();
    while let Some(pos) = rest.find("https://").or_else(|| rest.find("http://")) {
        scrubbed.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '<' | '>' | ')' | ','))
            .unwrap_or(tail.len());
        let candidate = &tail[..end];
        scrubbed.push_str(&redact_url(candidate));
        rest = &tail[end..];
    }
    scrubbed.push_str(rest);
    scrubbed
}

fn paths_refer_to_same_target(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        return ca == cb;
    }
    let norm = |p: &Path| -> Option<PathBuf> {
        let name = p.file_name()?;
        let parent = match p.parent() {
            Some(par) if !par.as_os_str().is_empty() => par,
            _ => Path::new("."),
        };
        let cparent = std::fs::canonicalize(parent).ok()?;
        Some(cparent.join(name))
    };
    matches!((norm(a), norm(b)), (Some(na), Some(nb)) if na == nb)
}

// ---------------------------------------------------------------- maker init

fn cmd_init(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "out",
            "state",
            "spending-key",
            "recovery-key",
            "payout-recipient",
            "chain",
            "asset",
            "start-height",
            "period-blocks",
            "budget-micronoid",
            "max-payout-micronoid",
            "max-fee-micronoid",
            "min-retained-micronoid",
            "recover-at",
            "expected-claim-fee-micronoid",
            "vault-balance-micronoid",
            "kill-switch-file",
        ],
        &["force", "require-dual-rpc"],
    )?;

    let out_path = PathBuf::from(req_flag(&flags, "out")?);
    let state_path = PathBuf::from(req_flag(&flags, "state")?);
    if paths_refer_to_same_target(&out_path, &state_path) {
        return Err(format!(
            "--out ({}) and --state ({}) must point to distinct files",
            out_path.display(),
            state_path.display()
        ));
    }

    let spending_key = req_flag(&flags, "spending-key")?.to_string();
    let recovery_key = req_flag(&flags, "recovery-key")?.to_string();
    let payout_recipient = opt_flag(&flags, "payout-recipient").map(str::to_string);
    let force = flags.contains_key("force");

    let chain = match opt_flag(&flags, "chain") {
        Some(s) => MakerChain::from_str(s)?,
        None => MakerChain::EthSepolia,
    };
    let asset = match opt_flag(&flags, "asset") {
        Some(s) => MakerAsset::from_str(s)?,
        None => chain.default_asset(),
    };

    let start_height = parse_u64_flag(&flags, "start-height")?.unwrap_or(DEFAULT_START_HEIGHT);
    let period_blocks = parse_u64_flag(&flags, "period-blocks")?.unwrap_or(DEFAULT_PERIOD_BLOCKS);
    let budget_micronoid =
        parse_u64_flag(&flags, "budget-micronoid")?.unwrap_or(DEFAULT_BUDGET_MICRONOID);

    let default_fee = if budget_micronoid > MakerConfig::default_max_fee_micronoid() {
        MakerConfig::default_max_fee_micronoid()
    } else {
        MIN_CONTINUING_PAYMENT_FEE_BASE
    };
    let max_fee_micronoid = parse_u64_flag(&flags, "max-fee-micronoid")?.unwrap_or(default_fee);
    let expected_claim_fee_micronoid =
        parse_u64_flag(&flags, "expected-claim-fee-micronoid")?.unwrap_or(max_fee_micronoid);
    let default_retained = DEFAULT_MIN_RETAINED_MICRONOID.max(max_fee_micronoid.saturating_add(1));
    let min_retained_micronoid =
        parse_u64_flag(&flags, "min-retained-micronoid")?.unwrap_or(default_retained);
    let default_max_payout = (budget_micronoid / 2)
        .min(20_000_000)
        .max(MIN_NOID_DUST_MICRO)
        .min(budget_micronoid);
    let max_payout_micronoid =
        parse_u64_flag(&flags, "max-payout-micronoid")?.unwrap_or(default_max_payout);
    let recover_at = match parse_u64_flag(&flags, "recover-at")? {
        Some(h) => h,
        None => start_height
            .checked_add(
                period_blocks
                    .checked_mul(DEFAULT_RECOVER_PERIODS)
                    .ok_or_else(|| "default recover_at overflow".to_string())?,
            )
            .ok_or_else(|| "default recover_at overflow".to_string())?,
    };
    let vault_balance_micronoid = parse_u64_flag(&flags, "vault-balance-micronoid")?
        .unwrap_or_else(|| budget_micronoid.saturating_add(min_retained_micronoid));

    let mut config = MakerConfig::default_single_market(
        chain,
        asset,
        spending_key,
        recovery_key,
        payout_recipient,
        start_height,
        period_blocks,
        budget_micronoid,
        max_payout_micronoid,
        max_fee_micronoid,
        min_retained_micronoid,
        recover_at,
        expected_claim_fee_micronoid,
        vault_balance_micronoid,
    )?;
    if flags.contains_key("require-dual-rpc") {
        config.risk.require_dual_rpc = true;
    }
    if let Some(ks) = opt_flag(&flags, "kill-switch-file") {
        config.risk.kill_switch_file = Some(PathBuf::from(ks));
    }

    let mm_params = config.validate()?;
    let compiled = build_mm_vault(&mm_params)
        .map_err(|e| format!("failed to compile mm_vault opening: {e}"))?;
    let state = MakerState::new(&mm_params, vault_balance_micronoid)?;

    config.save(&out_path, force)?;
    if force {
        state.save(&state_path)?;
    } else {
        state.save_new(&state_path)?;
    }

    print_json(&json!({
        "ok": true,
        "config_path": out_path.display().to_string(),
        "state_path": state_path.display().to_string(),
        "mode": config.mode.as_str(),
        "chain": chain.as_str(),
        "asset": asset.as_str(),
        "require_dual_rpc": config.risk.require_dual_rpc,
        "mm_vault_root_address": compiled.root_address().to_bech32(),
        "vault_balance_micronoid": vault_balance_micronoid,
        "budget_micronoid": budget_micronoid,
        "next_boundary_height": state.vault_state.next_boundary_height,
    }))
}

// ---------------------------------------------------------------- maker check

fn cmd_check(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, &["config"], &[])?;
    let cfg_path = PathBuf::from(req_flag(&flags, "config")?);
    let config = MakerConfig::load(&cfg_path)?;
    let mm_params = config.validate()?;
    let compiled =
        build_mm_vault(&mm_params).map_err(|e| format!("mm_vault compilation failed: {e}"))?;
    let enabled_markets: Vec<String> = config
        .markets
        .iter()
        .filter(|m| m.enabled)
        .map(|m| format!("{}/{}", m.chain, m.asset))
        .collect();

    print_json(&json!({
        "ok": true,
        "config_path": cfg_path.display().to_string(),
        "mode": config.mode.as_str(),
        "require_dual_rpc": config.risk.require_dual_rpc,
        "enabled_markets": enabled_markets,
        "kill_switch_active": config.kill_switch_file_present(),
        "mm_vault_root_address": compiled.root_address().to_bech32(),
        "mm_vault_rpc_definition": compiled.rpc_definition_json(),
    }))
}

// ---------------------------------------------------------------- RPC & source helpers

struct NetOpts {
    use_curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
    allow_plain_http: bool,
}

fn parse_net_opts(flags: &HashMap<String, String>) -> Res<NetOpts> {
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

fn open_noid_rpc(net: &NetOpts, url: &str) -> Res<Box<dyn JsonRpc>> {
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

fn check_distinct_fixtures(a: &Path, b: &Path) -> Res<()> {
    if paths_refer_to_same_target(a, b) {
        return Err(format!(
            "--noid-fixture-2 must be a distinct file from --noid-fixture (both point to {})",
            a.display()
        ));
    }
    Ok(())
}

/// Enforce distinct independent RPC endpoints (matching `sol_check_distinct_endpoints` in `main.rs`):
/// refuses identical origins AND refuses two different ports on the same non-localhost host.
fn check_distinct_rpc_urls(a: &str, b: &str) -> Res<()> {
    match (normalize_endpoint(a), normalize_endpoint(b)) {
        (Some(ea), Some(eb)) if ea.origin == eb.origin => Err(format!(
            "--noid-rpc-2 must be a distinct endpoint from --noid-rpc (both are {})",
            redact_url(a)
        )),
        (Some(ea), Some(eb)) if ea.host == eb.host && ea.host != "localhost" => Err(format!(
            "--noid-rpc-2 must be on a different host from --noid-rpc (both point to {}; use two independent RPC providers)",
            ea.host
        )),
        (None, _) | (_, None) if a.trim().eq_ignore_ascii_case(b.trim()) => Err(format!(
            "--noid-rpc-2 must be a distinct endpoint from --noid-rpc (both are {})",
            redact_url(a)
        )),
        _ => Ok(()),
    }
}

/// Strictly read `(chain_info.height, canonical_64_hex_best_hash)` from `paranoid_getChainInfo`,
/// optionally cross-checking `paranoid_blockCount` (`|diff| <= 1`) without ever mismatching
/// `height` and `best_hash`.
fn read_noid_chain_tip(
    rpc: &dyn JsonRpc,
    preflight_hint: Option<(u64, String)>,
    sensitive_urls: &[&str],
) -> Result<(u64, String), String> {
    let (height, raw_hash) = match preflight_hint {
        Some((h, hash)) => (h, hash),
        None => {
            let ci = rpc
                .call("paranoid_getChainInfo", json!([]))
                .map_err(|e| {
                    scrub_sensitive_urls(
                        &format!("paranoid_getChainInfo failed: {e}"),
                        sensitive_urls,
                    )
                })?;
            let h = ci
                .get("height")
                .and_then(serde_json::Value::as_u64)
                .ok_or_else(|| "paranoid_getChainInfo missing u64 `height`".to_string())?;
            let hash = ci
                .get("best_hash")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| "paranoid_getChainInfo missing string `best_hash`".to_string())?
                .to_string();
            (h, hash)
        }
    };
    let norm_hash = normalize_fixed_hex("paranoid_getChainInfo.best_hash", &raw_hash, 32)?;

    if let Ok(bc_val) = rpc.call("paranoid_blockCount", json!([])) {
        if let Some(bc) = bc_val.as_u64() {
            if bc.abs_diff(height) > 1 {
                return Err(format!(
                    "inconsistent node tip: paranoid_blockCount={bc} vs paranoid_getChainInfo.height={height}"
                ));
            }
        }
    }
    Ok((height, norm_hash))
}

/// Query `paranoid_getBlockHeader [height]` and strictly verify returned `height` and 64-hex `hash`.
fn read_noid_header_hash(
    rpc: &dyn JsonRpc,
    height: u64,
    label: &str,
    sensitive_urls: &[&str],
) -> Result<String, String> {
    let val = rpc
        .call("paranoid_getBlockHeader", json!([height]))
        .map_err(|e| {
            scrub_sensitive_urls(
                &format!("{label} paranoid_getBlockHeader({height}) failed: {e}"),
                sensitive_urls,
            )
        })?;
    let obj = val
        .as_object()
        .ok_or_else(|| format!("{label} paranoid_getBlockHeader({height}) returned null/non-object"))?;
    let got_h = obj
        .get("height")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| format!("{label} paranoid_getBlockHeader({height}) missing u64 `height`"))?;
    if got_h != height {
        return Err(format!(
            "{label} paranoid_getBlockHeader({height}) returned mismatched height {got_h}"
        ));
    }
    let raw_hash = obj
        .get("hash")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("{label} paranoid_getBlockHeader({height}) missing string `hash`"))?;
    normalize_fixed_hex(&format!("{label}.header.hash"), raw_hash, 32)
}

fn check_secondary_node_status(
    sec_rpc: &dyn JsonRpc,
    opts: &PreflightOptions,
    sensitive_urls: &[&str],
) -> Result<(), String> {
    let status_val = sec_rpc
        .call("paranoid_getNodeStatus", json!([]))
        .map_err(|e| {
            scrub_sensitive_urls(
                &format!("second Parano1d node paranoid_getNodeStatus failed: {e}"),
                sensitive_urls,
            )
        })?;
    let st: NodeStatusInfo = serde_json::from_value(status_val)
        .map_err(|e| format!("second Parano1d node paranoid_getNodeStatus decode failed: {e}"))?;
    if !st.synced {
        return Err("second Parano1d node is not synced (synced = false)".to_string());
    }
    if st.isolated_mining == Some(true) {
        return Err("second Parano1d node reports isolated_mining = true".to_string());
    }
    if !opts.allow_testnet && st.testnet == Some(true) {
        return Err("second Parano1d node reports testnet = true (pass --allow-testnet only for testnets)".to_string());
    }
    Ok(())
}

fn load_chain_health_fixture(path: &Path) -> Res<Vec<ChainHealth>> {
    let raw = read_regular_file_bounded(path, MAX_CHAIN_HEALTH_FIXTURE_BYTES)?;
    serde_json::from_slice(&raw)
        .map_err(|e| format!("{}: invalid chain-health fixture JSON: {e}", path.display()))
}

struct TickSources {
    config_path: PathBuf,
    state_path: PathBuf,
    price_fixture: Option<PathBuf>,
    price_url: Option<String>,
    noid_fixture: Option<PathBuf>,
    noid_fixture_2: Option<PathBuf>,
    noid_rpc: Option<String>,
    noid_rpc_2: Option<String>,
    preflight_fixture: Option<PathBuf>,
    chain_health_fixture: Option<PathBuf>,
    t21_share_bps: Option<u32>,
    t21_marker_tripped: bool,
    proof_pool_ready_count: Option<usize>,
    now_override: Option<u64>,
    write: bool,
    lock_timeout: Duration,
    auth: LiveAuthorization,
    preflight_opts: PreflightOptions,
    net: NetOpts,
}

impl TickSources {
    fn sensitive_urls(&self) -> Vec<&str> {
        let mut urls = Vec::new();
        if let Some(u) = &self.price_url {
            urls.push(u.as_str());
        }
        if let Some(u) = &self.noid_rpc {
            urls.push(u.as_str());
        }
        if let Some(u) = &self.noid_rpc_2 {
            urls.push(u.as_str());
        }
        urls
    }
}

const TICK_VALUE_FLAGS: &[&str] = &[
    "config",
    "state",
    "price-fixture",
    "price-url",
    "noid-fixture",
    "noid-fixture-2",
    "noid-rpc",
    "noid-rpc-2",
    "preflight-fixture",
    "chain-health-fixture",
    "t21-share-bps",
    "proof-pool-ready",
    "now",
    "lock-timeout-secs",
    "transport",
    "curl-path",
    "rpc-timeout",
];

const TICK_BOOL_FLAGS: &[&str] = &[
    "t21-marker-tripped",
    "write",
    "live",
    "i-understand-live-maker",
    "allow-plain-http",
    "allow-zero-peers",
    "allow-testnet",
    "allow-pre-v2-1",
];

fn parse_tick_sources(flags: &HashMap<String, String>) -> Res<TickSources> {
    let config_path = PathBuf::from(req_flag(flags, "config")?);
    let state_path = PathBuf::from(req_flag(flags, "state")?);

    let price_fixture = opt_flag(flags, "price-fixture").map(PathBuf::from);
    let price_url = opt_flag(flags, "price-url").map(str::to_string);
    if price_fixture.is_some() == price_url.is_some() {
        return Err("give exactly one of --price-fixture FILE or --price-url URL".to_string());
    }

    let noid_fixture = opt_flag(flags, "noid-fixture").map(PathBuf::from);
    let noid_fixture_2 = opt_flag(flags, "noid-fixture-2").map(PathBuf::from);
    let noid_rpc = opt_flag(flags, "noid-rpc").map(str::to_string);
    let noid_rpc_2 = opt_flag(flags, "noid-rpc-2").map(str::to_string);
    let preflight_fixture = opt_flag(flags, "preflight-fixture").map(PathBuf::from);
    let chain_health_fixture = opt_flag(flags, "chain-health-fixture").map(PathBuf::from);

    if noid_fixture.is_some() == noid_rpc.is_some() {
        return Err("give exactly one of --noid-fixture FILE or --noid-rpc URL".to_string());
    }
    if noid_fixture_2.is_some() && noid_fixture.is_none() {
        return Err("--noid-fixture-2 requires --noid-fixture".to_string());
    }
    if noid_rpc_2.is_some() && noid_rpc.is_none() {
        return Err("--noid-rpc-2 requires --noid-rpc".to_string());
    }
    if let (Some(a), Some(b)) = (&noid_fixture, &noid_fixture_2) {
        check_distinct_fixtures(a, b)?;
    }
    if let (Some(a), Some(b)) = (&noid_rpc, &noid_rpc_2) {
        check_distinct_rpc_urls(a, b)?;
    }

    let now_override = parse_u64_flag(flags, "now")?;
    if now_override.is_some() && (price_url.is_some() || noid_rpc.is_some()) {
        return Err(
            "--now is for offline recorded fixtures only: refused together with --price-url or --noid-rpc"
                .to_string(),
        );
    }

    // [HIGH-4]: Forbid --preflight-fixture alongside live --noid-rpc.
    if preflight_fixture.is_some() && noid_rpc.is_some() {
        return Err(
            "--preflight-fixture is for offline fixture runs only: refused together with --noid-rpc"
                .to_string(),
        );
    }

    // [HIGH-2 / HIGH-4]: Forbid --chain-health-fixture alongside live RPC/URLs.
    if chain_health_fixture.is_some() && (noid_rpc.is_some() || price_url.is_some()) {
        return Err(
            "--chain-health-fixture is for offline fixture runs only: refused together with --noid-rpc or --price-url"
                .to_string(),
        );
    }

    let live_flag = flags.contains_key("live");
    let understood_flag = flags.contains_key("i-understand-live-maker");
    if live_flag && !understood_flag {
        return Err(
            "--live requires --i-understand-live-maker (refusing live maker authorization)"
                .to_string(),
        );
    }
    if understood_flag && !live_flag {
        return Err("--i-understand-live-maker requires --live".to_string());
    }

    // [HIGH-4]: Forbid --live with ANY offline fixture or --now override!
    if live_flag
        && (now_override.is_some()
            || preflight_fixture.is_some()
            || chain_health_fixture.is_some()
            || price_fixture.is_some()
            || noid_fixture.is_some())
    {
        return Err(
            "--live is refused with offline fixtures (--price-fixture, --noid-fixture, --preflight-fixture, --chain-health-fixture) or --now: live mode requires real live RPC and price feeds"
                .to_string(),
        );
    }

    let t21_share_bps = parse_u32_flag(flags, "t21-share-bps")?;
    if let Some(bps) = t21_share_bps {
        if bps > 10_000 {
            return Err(format!("--t21-share-bps {bps} out of range 0..=10000"));
        }
    }

    let lock_timeout_secs = match parse_u64_flag(flags, "lock-timeout-secs")? {
        Some(s) if (1..=MAX_LOCK_TIMEOUT_SECS).contains(&s) => s,
        Some(s) => {
            return Err(format!(
                "--lock-timeout-secs {s} out of range 1..={MAX_LOCK_TIMEOUT_SECS}"
            ));
        }
        None => DEFAULT_LOCK_TIMEOUT_SECS,
    };

    let net = parse_net_opts(flags)?;

    // Validate live URLs up front before running any tick (enforces plain-HTTP loopback guard).
    if let Some(u) = &price_url {
        let price_timeout = net.timeout.min(Duration::from_secs(60));
        let _ = HttpPriceFeed::new(
            u,
            net.use_curl,
            net.curl_path.clone(),
            price_timeout,
            net.allow_plain_http,
        )?;
    }
    if let Some(u) = &noid_rpc {
        let _ = open_noid_rpc(&net, u)?;
    }
    if let Some(u) = &noid_rpc_2 {
        let _ = open_noid_rpc(&net, u)?;
    }

    let preflight_opts = PreflightOptions {
        allow_zero_peers: flags.contains_key("allow-zero-peers"),
        allow_testnet: flags.contains_key("allow-testnet"),
        allow_pre_v2_1: flags.contains_key("allow-pre-v2-1"),
        ..PreflightOptions::default()
    };

    Ok(TickSources {
        config_path,
        state_path,
        price_fixture,
        price_url,
        noid_fixture,
        noid_fixture_2,
        noid_rpc,
        noid_rpc_2,
        preflight_fixture,
        chain_health_fixture,
        t21_share_bps,
        t21_marker_tripped: flags.contains_key("t21-marker-tripped"),
        proof_pool_ready_count: parse_usize_flag(flags, "proof-pool-ready")?,
        now_override,
        write: flags.contains_key("write"),
        lock_timeout: Duration::from_secs(lock_timeout_secs),
        auth: LiveAuthorization {
            live_flag,
            understood_live_maker_flag: understood_flag,
        },
        preflight_opts,
        net,
    })
}

fn gather_tick_inputs(src: &TickSources, state: &MakerState) -> Res<MakerTickInputs> {
    let now_unix = src.now_override.unwrap_or_else(system_now_unix);
    let sensitive_urls = src.sensitive_urls();

    // 1. Price feed fetch (scrub any accidental URL echoes).
    let price_result = match (&src.price_fixture, &src.price_url) {
        (Some(path), None) => FixturePriceFeed::from_file(path).fetch(),
        (None, Some(url)) => {
            let price_timeout = src.net.timeout.min(Duration::from_secs(60));
            match HttpPriceFeed::new(
                url,
                src.net.use_curl,
                src.net.curl_path.clone(),
                price_timeout,
                src.net.allow_plain_http,
            ) {
                Ok(feed) => feed
                    .fetch()
                    .map_err(|e| scrub_sensitive_urls(&e, &sensitive_urls)),
                Err(e) => Err(scrub_sensitive_urls(&e, &sensitive_urls)),
            }
        }
        _ => Err("no price source configured".to_string()),
    };

    // 2. Optional offline counterparty chain_health fixture.
    let chain_health = match &src.chain_health_fixture {
        Some(path) => load_chain_health_fixture(path)?,
        None => Vec::new(),
    };

    // 3. Primary Parano1d source.
    let primary_rpc: Box<dyn JsonRpc> = match (&src.noid_fixture, &src.noid_rpc) {
        (Some(path), None) => {
            Box::new(FixtureRpc::from_file(path).map_err(|e| format!("--noid-fixture: {e}"))?)
        }
        (None, Some(url)) => open_noid_rpc(&src.net, url)?,
        _ => return Err("no Parano1d source configured".to_string()),
    };

    // 4. Preflight evaluation (separate fixture if specified, else primary node).
    let mut primary_chain_hint: Option<(u64, String)> = None;
    let (preflight_ok, mut preflight_issues) = if let Some(pf_path) = &src.preflight_fixture {
        let pf_rpc =
            FixtureRpc::from_file(pf_path).map_err(|e| format!("--preflight-fixture: {e}"))?;
        match evaluate_preflight(&pf_rpc, &src.preflight_opts) {
            Ok(rep) => (rep.ok, rep.reasons),
            Err(e) => (
                false,
                vec![scrub_sensitive_urls(
                    &format!("preflight evaluation failed: {e}"),
                    &sensitive_urls,
                )],
            ),
        }
    } else {
        match evaluate_preflight(&primary_rpc, &src.preflight_opts) {
            Ok(rep) => {
                primary_chain_hint = Some((rep.chain_info.height, rep.chain_info.best_hash));
                (rep.ok, rep.reasons)
            }
            Err(e) => (
                false,
                vec![scrub_sensitive_urls(
                    &format!("preflight evaluation failed: {e}"),
                    &sensitive_urls,
                )],
            ),
        }
    };

    // 5. Primary tip + canonical 64-hex best_hash strictly paired at chain_info.height.
    let (noid_tip, primary_hash, tip_ok) =
        match read_noid_chain_tip(&primary_rpc, primary_chain_hint, &sensitive_urls) {
            Ok((tip, hash)) => (tip, Some(hash), true),
            Err(e) => {
                preflight_issues.push(scrub_sensitive_urls(&e, &sensitive_urls));
                (state.vault_state.last_noid_tip, None, false)
            }
        };

    // 6. Dual-RPC F5 cross-check (node 2 status + chain_info + common-height header hash).
    let (noid_dual_ok, noid_dual_issues) = if !tip_ok {
        (
            false,
            vec!["primary Parano1d tip unavailable; cannot verify dual-RPC agreement".to_string()],
        )
    } else if let Some(sec_path) = &src.noid_fixture_2 {
        let sec_rpc = FixtureRpc::from_file(sec_path)
            .map_err(|e| format!("--noid-fixture-2: {e}"))?;
        compare_noid_dual(
            &primary_rpc,
            noid_tip,
            primary_hash.as_deref().unwrap_or(""),
            &sec_rpc,
            &src.preflight_opts,
            &sensitive_urls,
        )
    } else if let Some(sec_url) = &src.noid_rpc_2 {
        let sec_rpc = open_noid_rpc(&src.net, sec_url)?;
        compare_noid_dual(
            &primary_rpc,
            noid_tip,
            primary_hash.as_deref().unwrap_or(""),
            &sec_rpc,
            &src.preflight_opts,
            &sensitive_urls,
        )
    } else {
        (
            false,
            vec!["no second independent Parano1d node supplied for F5 cross-check".to_string()],
        )
    };

    Ok(MakerTickInputs {
        now_unix,
        noid_tip,
        noid_dual_ok,
        noid_dual_issues,
        preflight_ok: preflight_ok && tip_ok,
        preflight_issues,
        t21_top_producer_share_bps: src.t21_share_bps,
        t21_producer_marker_tripped: src.t21_marker_tripped,
        chain_health,
        price_result,
        kill_switch_active: false,
        proof_pool_ready_count: src.proof_pool_ready_count,
    })
}

fn compare_noid_dual(
    primary_rpc: &dyn JsonRpc,
    tip1: u64,
    hash1: &str,
    sec_rpc: &dyn JsonRpc,
    preflight_opts: &PreflightOptions,
    sensitive_urls: &[&str],
) -> (bool, Vec<String>) {
    let mut issues = Vec::new();

    if let Err(e) = check_secondary_node_status(sec_rpc, preflight_opts, sensitive_urls) {
        issues.push(scrub_sensitive_urls(&e, sensitive_urls));
    }

    let (tip2, hash2) = match read_noid_chain_tip(sec_rpc, None, sensitive_urls) {
        Ok(pair) => pair,
        Err(e) => {
            issues.push(scrub_sensitive_urls(
                &format!("second Parano1d node read failed: {e}"),
                sensitive_urls,
            ));
            return (false, issues);
        }
    };

    let diff = tip1.abs_diff(tip2);
    if diff > MAX_NOID_DUAL_TIP_DIFF {
        issues.push(format!(
            "Parano1d nodes disagree on tip height: node1={tip1}, node2={tip2} (diff {diff} > max {MAX_NOID_DUAL_TIP_DIFF})"
        ));
    } else if tip1 == tip2 {
        if !hash1.eq_ignore_ascii_case(&hash2) {
            issues.push(format!(
                "Parano1d nodes disagree on best_hash at height {tip1}: node1={hash1} vs node2={hash2}"
            ));
        }
    } else {
        // Tips differ by 1..=MAX_NOID_DUAL_TIP_DIFF: verify exact common ancestor block header
        // hash on BOTH nodes fail-closed!
        let common_h = tip1.min(tip2);
        let h1_common = read_noid_header_hash(primary_rpc, common_h, "node1", sensitive_urls);
        let h2_common = read_noid_header_hash(sec_rpc, common_h, "node2", sensitive_urls);
        match (h1_common, h2_common) {
            (Ok(c1), Ok(c2)) => {
                if !c1.eq_ignore_ascii_case(&c2) {
                    issues.push(format!(
                        "Parano1d nodes disagree on block header hash at common height {common_h}: node1={c1} vs node2={c2}"
                    ));
                }
                let expected_short = if tip1 == common_h { hash1 } else { &hash2 };
                if !c1.eq_ignore_ascii_case(expected_short) {
                    issues.push(format!(
                        "Parano1d block header hash at height {common_h} ({c1}) does not match chain_info.best_hash ({expected_short})"
                    ));
                }
            }
            (Err(e1), Err(e2)) => {
                issues.push(format!("cannot verify common height {common_h}: {e1}; {e2}"));
            }
            (Err(e), Ok(_)) | (Ok(_), Err(e)) => {
                issues.push(format!("cannot verify common height {common_h}: {e}"));
            }
        }
    }

    (issues.is_empty(), issues)
}

// ---------------------------------------------------------------- maker tick

fn cmd_tick(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, TICK_VALUE_FLAGS, TICK_BOOL_FLAGS)?;
    let src = parse_tick_sources(&flags)?;
    let sensitive_urls = src.sensitive_urls();
    let config = MakerConfig::load(&src.config_path)?;

    let _lock = if src.write {
        Some(
            SwapLock::acquire(&src.state_path, src.lock_timeout)
                .map_err(|e| format!("acquire state lock: {e}"))?,
        )
    } else {
        None
    };

    let mut state = MakerState::load(&src.state_path)?;
    let inputs = gather_tick_inputs(&src, &state)
        .map_err(|e| scrub_sensitive_urls(&e, &sensitive_urls))?;
    let report = MakerEngine::tick(&config, &mut state, &inputs, src.auth);
    if src.write {
        state.save(&src.state_path)?;
    }
    print_json(&report)
}

// ---------------------------------------------------------------- maker run

#[derive(Serialize)]
struct MakerRunSummary {
    ticks_executed: usize,
    halted_ticks: usize,
    stopped_reason: String,
    mode: MakerMode,
    consecutive_errors: u32,
    final_report: MakerTickReport,
    reports: Vec<MakerTickReport>,
}

fn synthetic_error_report(
    config: &MakerConfig,
    state: &mut MakerState,
    err: String,
) -> MakerTickReport {
    let withdraw_quote_ids: Vec<String> = state
        .active_quotes
        .iter()
        .map(|q| q.quote_id.clone())
        .collect();
    state.active_quotes.clear();
    state.consecutive_errors = state.consecutive_errors.saturating_add(1);
    state.last_halt_reason = Some(err.clone());
    let remaining_budget = config
        .validate()
        .map(|p| state.remaining_vault_budget_at(state.vault_state.last_noid_tip, &p))
        .unwrap_or(0);
    MakerTickReport {
        mode: MakerMode::DryRun,
        live_authorized: false,
        halted: true,
        halt_reasons: vec![err],
        warnings: Vec::new(),
        noid_tip: state.vault_state.last_noid_tip,
        vault_remaining_budget_micronoid: remaining_budget,
        vault_balance_micronoid: state.vault_state.vault_balance_micronoid,
        open_swaps_count: state.open_swaps.len(),
        open_noid_micro: state.open_noid_micro().unwrap_or(u64::MAX),
        planned_quotes: Vec::new(),
        withdraw_quote_ids,
        active_swap_checks: Vec::new(),
        simulated: true,
    }
}

fn sleep_watching_kill_switch(config: &MakerConfig, interval_secs: u64) -> bool {
    let mut remaining = interval_secs;
    while remaining > 0 {
        if config.kill_switch_file_present() {
            return true;
        }
        let step = remaining.min(1);
        std::thread::sleep(Duration::from_secs(step));
        remaining -= step;
    }
    config.kill_switch_file_present()
}

fn cmd_run(args: &[String]) -> Res<()> {
    let mut run_value_flags = TICK_VALUE_FLAGS.to_vec();
    run_value_flags.extend_from_slice(&["interval-secs", "max-ticks"]);
    let flags = parse_flags(args, &run_value_flags, TICK_BOOL_FLAGS)?;
    let src = parse_tick_sources(&flags)?;
    let sensitive_urls = src.sensitive_urls();

    let interval_secs =
        parse_u64_flag(&flags, "interval-secs")?.unwrap_or(DEFAULT_RUN_INTERVAL_SECS);
    let max_ticks = parse_usize_flag(&flags, "max-ticks")?;
    if max_ticks == Some(0) {
        return Err("--max-ticks must be >= 1".to_string());
    }
    if src.auth.live_flag && interval_secs < 1 {
        return Err("--interval-secs must be >= 1 in --live mode".to_string());
    }
    if interval_secs == 0 && max_ticks.is_none() {
        return Err("--interval-secs 0 requires an explicit --max-ticks K bound".to_string());
    }

    let config = MakerConfig::load(&src.config_path)?;
    let _lock = if src.write {
        Some(
            SwapLock::acquire(&src.state_path, src.lock_timeout)
                .map_err(|e| format!("acquire state lock: {e}"))?,
        )
    } else {
        None
    };
    let mut state = MakerState::load(&src.state_path)?;

    let mut ticks_executed: usize = 0;
    let mut halted_ticks: usize = 0;
    let mut recent_reports: VecDeque<MakerTickReport> =
        VecDeque::with_capacity(MAX_RETAINED_RUN_REPORTS);
    let stopped_reason;

    loop {
        let (report, kill_hit) = match gather_tick_inputs(&src, &state) {
            Ok(inputs) => {
                let kill = config.kill_switch_file_present() || inputs.kill_switch_active;
                let rep = MakerEngine::tick(&config, &mut state, &inputs, src.auth);
                (rep, kill)
            }
            Err(e) => {
                let clean_err = scrub_sensitive_urls(&e, &sensitive_urls);
                let kill = config.kill_switch_file_present();
                let rep = synthetic_error_report(&config, &mut state, clean_err);
                (rep, kill)
            }
        };
        if src.write {
            state.save(&src.state_path)?;
        }
        ticks_executed += 1;
        if report.halted {
            halted_ticks += 1;
        }
        if recent_reports.len() == MAX_RETAINED_RUN_REPORTS {
            recent_reports.pop_front();
        }
        recent_reports.push_back(report);

        if kill_hit {
            stopped_reason = "kill_switch".to_string();
            break;
        }
        if state.consecutive_errors >= config.max_consecutive_errors {
            stopped_reason = "max_consecutive_errors".to_string();
            break;
        }
        if max_ticks.is_some_and(|k| ticks_executed >= k) {
            stopped_reason = "max_ticks".to_string();
            break;
        }
        if interval_secs > 0 && sleep_watching_kill_switch(&config, interval_secs) {
            stopped_reason = "kill_switch".to_string();
            break;
        }
    }

    let final_report = recent_reports
        .back()
        .cloned()
        .expect("maker run executes at least one tick");
    let summary = MakerRunSummary {
        ticks_executed,
        halted_ticks,
        stopped_reason,
        mode: final_report.mode,
        consecutive_errors: state.consecutive_errors,
        final_report,
        reports: recent_reports.into_iter().collect(),
    };
    print_json(&summary)
}

// ---------------------------------------------------------------- maker status

fn cmd_status(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, &["state", "config"], &[])?;
    let state_path = PathBuf::from(req_flag(&flags, "state")?);
    let state = MakerState::load(&state_path)?;
    let open_noid_micro = state.open_noid_micro()?;

    let mut out = json!({
        "state_path": state_path.display().to_string(),
        "version": state.version,
        "last_noid_tip": state.vault_state.last_noid_tip,
        "next_boundary_height": state.vault_state.next_boundary_height,
        "spent_in_period_micronoid": state.vault_state.spent_in_period_micronoid,
        "vault_balance_micronoid": state.vault_state.vault_balance_micronoid,
        "open_swaps_count": state.open_swaps.len(),
        "open_noid_micro": open_noid_micro,
        "used_hashlocks_count": state.used_hashlocks.len(),
        "active_quotes_count": state.active_quotes.len(),
        "active_quotes": state.active_quotes,
        "last_noid_mid_e8": state.last_noid_mid_e8,
        "last_eth_mid_e8": state.last_eth_mid_e8,
        "last_sol_mid_e8": state.last_sol_mid_e8,
        "last_price_at": state.last_price_at,
        "consecutive_errors": state.consecutive_errors,
        "last_halt_reason": state.last_halt_reason,
    });

    if let Some(cfg_str) = opt_flag(&flags, "config") {
        let cfg_path = PathBuf::from(cfg_str);
        let config = MakerConfig::load(&cfg_path)?;
        let mm_params = config.validate()?;
        let compiled =
            build_mm_vault(&mm_params).map_err(|e| format!("mm_vault compile failed: {e}"))?;
        let remaining_budget =
            state.remaining_vault_budget_at(state.vault_state.last_noid_tip, &mm_params);
        if let Some(obj) = out.as_object_mut() {
            obj.insert("config_path".into(), json!(cfg_path.display().to_string()));
            obj.insert("mode".into(), json!(config.mode.as_str()));
            obj.insert(
                "mm_vault_root_address".into(),
                json!(compiled.root_address().to_bech32()),
            );
            obj.insert(
                "vault_remaining_budget_micronoid".into(),
                json!(remaining_budget),
            );
            obj.insert(
                "max_open_swaps".into(),
                json!(config.risk.max_open_swaps),
            );
            obj.insert(
                "max_total_open_noid_micro".into(),
                json!(config.risk.max_total_open_noid_micro),
            );
            obj.insert(
                "kill_switch_active".into(),
                json!(config.kill_switch_file_present()),
            );
        }
    }

    print_json(&out)
}
