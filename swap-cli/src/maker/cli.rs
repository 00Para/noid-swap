//! CLI subcommand dispatch for the headless automated market maker daemon (`swap-cli maker`).
//!
//! Subcommands:
//! - `swap-cli maker init`
//! - `swap-cli maker check`
//! - `swap-cli maker preflight`
//! - `swap-cli maker tick`
//! - `swap-cli maker run`
//! - `swap-cli maker status`
//! - `swap-cli maker halt`
//! - `swap-cli maker reserve | release | ledger` (the reservation ledger, [`super::ledger`])

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use htlc_harness::mm_vault::{build_mm_vault, MIN_CONTINUING_PAYMENT_FEE_BASE};
use serde::Serialize;
use serde_json::json;

use crate::btc_params::BTC_MAINNET_ENABLED;
use crate::parano1d_ext::preflight::{evaluate_preflight, NodeStatusInfo, PreflightOptions};
use crate::parano1d_ext::{
    atomic_write_0600, normalize_fixed_hex, parent_dir, read_regular_file_bounded, redact_url,
    system_now_unix,
};
use crate::sol_params::{is_reserved_program_id, MAINNET_GENESIS_HASH};
use crate::solkey::parse_pubkey_strict;
use crate::swapfile::SwapLock;
use crate::watch::btc::EsploraClient;
use crate::watch::exec::ExecJsonRpc;
use crate::watch::http::{is_loopback_http, normalize_endpoint, HttpJsonRpc, HttpUrl};
use crate::watch::{FixtureRpc, JsonRpc};

use super::config::{
    validate_btc_address, validate_btc_pubkey, MakerAsset, MakerChain, MakerConfig, MakerMode,
};
use super::daemon::{
    format_active_swap_checks, inspect_shard_pool, ChainHealth, LiveAuthorization, MakerEngine,
    MakerTickInputs, MakerTickReport,
};
use super::ledger;
use super::pricing::QuoteSide;
use super::remote::{enforce_remote_on_report, remote_mode};
use super::pricing::{FixturePriceFeed, HttpPriceFeed, PriceFeed, QuoteLevel};
use super::state::MakerState;
use super::watchers::{
    normalize_eth_address, poll_btc_chain_health, poll_eth_chain_health_for_plan,
    poll_sol_chain_health, validate_btc_esplora_url, validate_btc_esplora_url_basic,
    BtcEsploraSource, EthHtlcCheckPlan,
};
use super::{MAX_NOID_DUAL_TIP_DIFF, MIN_NOID_DUST_MICRO};

type Res<T> = Result<T, String>;

const MAX_RPC_TIMEOUT_SECS: u64 = 600;
const MAX_LOCK_TIMEOUT_SECS: u64 = 60;
const DEFAULT_LOCK_TIMEOUT_SECS: u64 = 10;
const MAX_CHAIN_HEALTH_FIXTURE_BYTES: usize = 256 * 1024;
const MAX_RETAINED_RUN_REPORTS: usize = 16;
const QUOTES_FEED_VERSION: u32 = 1;
const MAX_EXPORTED_HALT_REASONS: usize = 64;
const MAX_EXPORTED_HALT_REASON_LEN: usize = 512;
const MAX_EXPORTED_QUOTES: usize = 256;
const MAX_EXPORTED_WITHDRAW_IDS: usize = 256;
const DEFAULT_START_HEIGHT: u64 = 300_000;
const DEFAULT_PERIOD_BLOCKS: u64 = 2_880;
const DEFAULT_BUDGET_MICRONOID: u64 = 100_000_000;
const DEFAULT_MIN_RETAINED_MICRONOID: u64 = 1_000_000;
const DEFAULT_RECOVER_PERIODS: u64 = 30;
const DEFAULT_RUN_INTERVAL_SECS: u64 = 30;

const MAKER_USAGE: &str = "usage:
  swap-cli maker init --out CONFIG --state STATE --spending-key HEX --recovery-key HEX
                      [--payout-recipient HEX] [--chain eth-sepolia|eth-rehearsal|eth-mainnet|base-mainnet|base-sepolia|arbitrum-mainnet|arbitrum-sepolia|sol-devnet|sol-rehearsal|sol-mainnet|btc-signet|btc-mainnet]
                      [--asset eth|usdt|usdc|sol|btc] [--btc-pubkey HEX] [--btc-address ADDR]
                      [--start-height N] [--period-blocks N]
                      [--budget-micronoid N] [--max-payout-micronoid N] [--max-fee-micronoid N]
                      [--min-retained-micronoid N] [--recover-at N] [--expected-claim-fee-micronoid N]
                      [--vault-balance-micronoid N] [--kill-switch-file FILE] [--require-dual-rpc] [--force]
  swap-cli maker check --config FILE
  swap-cli maker preflight --config FILE
                           [--btc-api URL [--btc-api-2 URL]]
                           [--noid-fixture FILE [--noid-fixture-2 FILE] | --noid-rpc URL [--noid-rpc-2 URL]]
                           [--chain-health-fixture FILE (fixtures only)] [--now UNIX (fixtures only)]
                           [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                           [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
  swap-cli maker tick --config FILE --state STATE
                      (--price-fixture FILE | --price-url URL | --price-builtin)
                      (--noid-fixture FILE [--noid-fixture-2 FILE] | --noid-rpc URL [--noid-rpc-2 URL])
                      [--eth-rpc URL [--eth-rpc-2 URL] [--eth-rpc2-is-remote] [--eth-htlc-addr 0x...] [--eth-erc20-htlc-addr 0x...]]
                      [--sol-rpc URL [--sol-rpc-2 URL] [--sol-rpc2-is-remote] [--sol-program-id BASE58] [--sol-genesis-hash BASE58]]
                      [--btc-api URL [--btc-api-2 URL]]
                      [--preflight-fixture FILE (fixtures only)] [--chain-health-fixture FILE (fixtures only)]
                      [--quotes-out FILE] [--t21-share-bps N] [--t21-marker-tripped] [--proof-pool-ready N]
                      [--now UNIX (fixtures only)] [--write] [--lock-timeout-secs 1..=60]
                      [--live --i-understand-live-maker (live RPC/price feeds only)]
                      [--allow-zero-peers] [--allow-testnet] [--allow-pre-v2-1]
                      [--allow-plain-http] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
  swap-cli maker run  --config FILE --state STATE [same flags as tick]
                      [--interval-secs N] [--max-ticks K]
  swap-cli maker status --state STATE [--config FILE]
  swap-cli maker halt --config FILE [--state STATE] [--quotes-out FILE] [--kill-switch-file FILE]
                      [--reason TEXT] [--now UNIX] [--lock-timeout-secs 1..=60]
  swap-cli maker reserve --config FILE --ledger FILE --id ID --side buy-noid|sell-noid --chain CHAIN --asset ASSET
                      --noid-micro N --quote-units N [--gas-wei N]
                      [--noid-rpc URL [--noid-rpc-2 URL]] [--now UNIX] [--lock-timeout-secs 1..=60]
  swap-cli maker release --ledger FILE --id ID --outcome settled|refunded|aborted [--gas-wei-spent N]
                      [--now UNIX] [--lock-timeout-secs 1..=60]
  swap-cli maker ledger --ledger FILE [--check ID [--noid-micro N] [--quote-units N]]
                      [--noid-rpc URL [--noid-rpc-2 URL]] [--now UNIX] [--lock-timeout-secs 1..=60]
  swap-cli maker take-check --chain eth-mainnet|eth-sepolia|eth-rehearsal|base-mainnet|base-sepolia|arbitrum-mainnet|arbitrum-sepolia|sol-mainnet|sol-devnet|sol-rehearsal --noid-tip HEIGHT [--now UNIX]
                      (deadline slack: prints {\"ok\":true,...} or {\"ok\":false,\"code\":...}; exit 0 either way)";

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
        "preflight" => cmd_preflight(&args[1..]),
        "tick" => cmd_tick(&args[1..]),
        "run" => cmd_run(&args[1..]),
        "status" => cmd_status(&args[1..]),
        "halt" => cmd_halt(&args[1..]),
        "reserve" => cmd_reserve(&args[1..]),
        "release" => cmd_release(&args[1..]),
        "ledger" => cmd_ledger(&args[1..]),
        "take-check" => cmd_take_check(&args[1..]),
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

/// Scrub raw URLs (credentials, paths, opaque path segments, query strings, query values,
/// and any case-insensitive inline `http(s)://...` tokens) from runtime error strings so
/// secrets/API keys never reach stdout, stderr, `--quotes-out`, or persisted state.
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
            let cut = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
            let (authority, suffix) = rest.split_at(cut);
            let host = authority.rsplit_once('@').map_or(authority, |(creds, host)| {
                if !creds.is_empty() {
                    out = out.replace(&format!("{creds}@"), "");
                }
                host
            });
            if clean == "<redacted-url>" {
                if let Some((creds, _)) = rest.rsplit_once('@') {
                    if !creds.is_empty() {
                        out = out.replace(&format!("{creds}@"), "");
                    }
                }
                out = out.replace(rest, "<redacted-url>");
            }
            let safe_host = if clean == "<redacted-url>" {
                "<redacted-url>"
            } else {
                host
            };
            if !suffix.is_empty() {
                out = out.replace(&format!("{scheme}://{host}{suffix}"), &clean);
                if suffix != "/" {
                    out = out.replace(&format!("{authority}{suffix}"), safe_host);
                    out = out.replace(&format!("{host}{suffix}"), safe_host);
                    out = out.replace(suffix, "");
                }
                let (path_only, query_opt) = match suffix.split_once('?') {
                    Some((p, q)) => (p, Some(q.split('#').next().unwrap_or(q))),
                    None => (suffix.split('#').next().unwrap_or(suffix), None),
                };
                if path_only.len() > 1 {
                    out = out.replace(path_only, "");
                }
                for seg in path_only.split('/').filter(|s| s.len() >= 12) {
                    out = out.replace(seg, "<redacted>");
                }
                if let Some(q) = query_opt {
                    if !q.is_empty() {
                        out = out.replace(&format!("?{q}"), "");
                        out = out.replace(q, "<redacted>");
                        for pair in q.split('&') {
                            if let Some((_, v)) = pair.split_once('=') {
                                if v.len() >= 6 {
                                    out = out.replace(v, "<redacted>");
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    // Redact any remaining inline http(s)://... token case-insensitively, picking the earliest
    // match across both schemes (ASCII lowercasing preserves exact UTF-8 byte offsets).
    let mut scrubbed = String::with_capacity(out.len());
    let mut rest = out.as_str();
    loop {
        let lower = rest.to_ascii_lowercase();
        let next_pos = match (lower.find("https://"), lower.find("http://")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some(pos) = next_pos else {
            scrubbed.push_str(rest);
            break;
        };
        scrubbed.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '<' | '>' | ')' | ','))
            .unwrap_or(tail.len());
        let candidate = &tail[..end];
        let trimmed_candidate = candidate.trim_end_matches([':', ';', '.']);
        let trailing_punct = &candidate[trimmed_candidate.len()..];
        scrubbed.push_str(&redact_url(trimmed_candidate));
        scrubbed.push_str(trailing_punct);
        rest = &tail[end..];
    }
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

fn check_quotes_out_target(path: &Path) -> Res<()> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty());
    if name.is_none() {
        return Err(format!(
            "--quotes-out {}: invalid target filename",
            path.display()
        ));
    }
    let parent = parent_dir(path);
    let pmeta = std::fs::symlink_metadata(parent).map_err(|e| {
        format!(
            "--quotes-out {}: parent directory {} stat failed: {e}",
            path.display(),
            parent.display()
        )
    })?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "--quotes-out {}: parent directory {} is not a regular directory (refusing symlink or non-directory)",
            path.display(),
            parent.display()
        ));
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "--quotes-out {}: refusing symlink or non-regular file target",
                    path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("--quotes-out {}: stat failed: {e}", path.display()));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- --quotes-out orderbook feed export

#[derive(Serialize)]
struct ExportedQuoteItem {
    quote_id: String,
    side: &'static str,
    chain: &'static str,
    network: &'static str,
    asset: &'static str,
    noid_micro: String,
    quote_units: String,
    tier_index: usize,
    tier_usd_cents: u64,
    eff_price_e8: String,
    expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    btc_pubkey: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    btc_address: Option<String>,
    /// [v0.8.0 P1-5] gas (wei) set aside for this swap; the in-app executor passes it to `maker reserve --gas-wei`
    #[serde(skip_serializing_if = "Option::is_none")]
    gas_reserved_wei: Option<String>,
}

#[derive(Serialize)]
struct ExportedQuotesSnapshot {
    version: u32,
    mode: &'static str,
    simulated: bool,
    generated_at: u64,
    halted: bool,
    halt_reasons: Vec<String>,
    quotes: Vec<ExportedQuoteItem>,
    withdraw_quote_ids: Vec<String>,
}

/// Safely truncate a halt reason on a UTF-8 char boundary so the result is at most
/// [`MAX_EXPORTED_HALT_REASON_LEN`] UTF-8 bytes, Unicode scalar values, and UTF-16 code units
/// (matching JS `String.prototype.length <= 512`).
fn truncate_reason_512(s: &str) -> String {
    if s.len() <= MAX_EXPORTED_HALT_REASON_LEN {
        return s.to_string();
    }
    let mut byte_end = 0usize;
    let mut utf16_len = 0usize;
    for (idx, ch) in s.char_indices() {
        let next_bytes = idx + ch.len_utf8();
        let next_utf16 = utf16_len + ch.len_utf16();
        if next_bytes > MAX_EXPORTED_HALT_REASON_LEN || next_utf16 > MAX_EXPORTED_HALT_REASON_LEN {
            break;
        }
        byte_end = next_bytes;
        utf16_len = next_utf16;
    }
    s[..byte_end].to_string()
}

fn chain_to_orderbook_network(chain: MakerChain) -> Res<(&'static str, &'static str)> {
    match chain {
        MakerChain::EthMainnet => Ok(("eth", "mainnet")),
        MakerChain::EthSepolia => Ok(("eth", "sepolia")),
        MakerChain::EthRehearsal => Err(
            "--quotes-out refuses eth-rehearsal (eth/localnet is not supported on the public orderbook)"
                .to_string(),
        ),
        MakerChain::BaseMainnet => Ok(("base", "mainnet")),
        MakerChain::BaseSepolia => Ok(("base", "sepolia")),
        MakerChain::ArbitrumMainnet => Ok(("arbitrum", "mainnet")),
        MakerChain::ArbitrumSepolia => Ok(("arbitrum", "sepolia")),
        MakerChain::SolMainnet => Ok(("sol", "mainnet")),
        MakerChain::SolDevnet => Ok(("sol", "devnet")),
        MakerChain::SolRehearsal => Ok(("sol", "localnet")),
        MakerChain::BtcSignet => Ok(("btc", "signet")),
        MakerChain::BtcMainnet => {
            if !BTC_MAINNET_ENABLED {
                return Err(
                    "--quotes-out refuses btc-mainnet: Bitcoin mainnet is switched off in this build (btc_params::BTC_MAINNET_ENABLED)"
                        .to_string(),
                );
            }
            Ok(("btc", "mainnet"))
        }
    }
}

fn quote_to_exported_item(
    q: &QuoteLevel,
    btc_pubkey: Option<&str>,
    btc_address: Option<&str>,
) -> Res<ExportedQuoteItem> {
    let (chain, network) = chain_to_orderbook_network(q.chain)?;
    let (item_btc_pubkey, item_btc_address) = if q.chain.is_btc() {
        (
            btc_pubkey.map(str::to_string),
            btc_address.map(str::to_string),
        )
    } else {
        (None, None)
    };
    Ok(ExportedQuoteItem {
        quote_id: q.quote_id.clone(),
        side: q.side.as_str(),
        chain,
        network,
        asset: q.asset.symbol(),
        noid_micro: q.noid_micro.to_string(),
        quote_units: q.quote_units.to_string(),
        tier_index: q.tier_index,
        tier_usd_cents: q.tier_usd_cents,
        eff_price_e8: q.noid_usd_price_e8.to_string(),
        expires_at: q.expires_at,
        btc_pubkey: item_btc_pubkey,
        btc_address: item_btc_address,
        gas_reserved_wei: q.gas_reserved_wei.clone(),
    })
}

/// Atomically export a schema-validated `MakerTickReport` snapshot to `--quotes-out`
/// matching the UI `orderbook-view.js` schema and caps.
pub fn write_quotes_snapshot(path: &Path, report: &MakerTickReport, generated_at: u64) -> Res<()> {
    write_quotes_snapshot_with_config(path, report, generated_at, None)
}

/// Atomically export a schema-validated `MakerTickReport` snapshot to `--quotes-out`, attaching
/// normalized `btc_pubkey` / `btc_address` metadata to BTC quote entries when configured.
pub fn write_quotes_snapshot_with_config(
    path: &Path,
    report: &MakerTickReport,
    generated_at: u64,
    config: Option<&MakerConfig>,
) -> Res<()> {
    let mode_str = report.mode.as_str();
    let simulated = report.mode != MakerMode::Live;
    let (btc_pubkey, btc_address) = match config {
        Some(cfg) => (cfg.normalized_btc_pubkey()?, cfg.normalized_btc_address()?),
        None => (None, None),
    };
    let mut quotes = if report.halted {
        Vec::new()
    } else {
        report
            .planned_quotes
            .iter()
            .take(MAX_EXPORTED_QUOTES)
            .map(|q| quote_to_exported_item(q, btc_pubkey.as_deref(), btc_address.as_deref()))
            .collect::<Res<Vec<_>>>()?
    };
    if report.halted {
        quotes.clear();
    }
    let halt_reasons: Vec<String> = report
        .halt_reasons
        .iter()
        .take(MAX_EXPORTED_HALT_REASONS)
        .map(|r| truncate_reason_512(r))
        .collect();
    let withdraw_quote_ids: Vec<String> = report
        .withdraw_quote_ids
        .iter()
        .take(MAX_EXPORTED_WITHDRAW_IDS)
        .cloned()
        .collect();
    let snapshot = ExportedQuotesSnapshot {
        version: QUOTES_FEED_VERSION,
        mode: mode_str,
        simulated,
        generated_at,
        halted: report.halted,
        halt_reasons,
        quotes,
        withdraw_quote_ids,
    };
    let mut bytes = serde_json::to_vec_pretty(&snapshot)
        .map_err(|e| format!("serialize --quotes-out snapshot: {e}"))?;
    bytes.push(b'\n');
    atomic_write_0600(path, &bytes)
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
            "btc-pubkey",
            "btc-address",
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
    let btc_pubkey = match opt_flag(&flags, "btc-pubkey") {
        Some(raw) => Some(validate_btc_pubkey("--btc-pubkey", raw)?),
        None => None,
    };
    let btc_address = match opt_flag(&flags, "btc-address") {
        Some(raw) => Some(validate_btc_address("--btc-address", raw)?.1),
        None => None,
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
    config.btc_pubkey = btc_pubkey;
    config.btc_address = btc_address;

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

    let mut out = json!({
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
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(pk) = &config.btc_pubkey {
            obj.insert("btc_pubkey".into(), json!(pk));
        }
        if let Some(addr) = &config.btc_address {
            obj.insert("btc_address".into(), json!(addr));
        }
    }
    print_json(&out)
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

    let shard_pool = if !config.mm_vault_shards.is_empty() {
        let pool = inspect_shard_pool(&config.mm_vault_shards, config.mm_vault.start_height);
        if !pool.is_valid() {
            return Err(format!(
                "mm_vault_shards validation failed: {}",
                pool.errors.join("; ")
            ));
        }
        Some(pool)
    } else {
        None
    };

    let mut out = json!({
        "ok": true,
        "config_path": cfg_path.display().to_string(),
        "mode": config.mode.as_str(),
        "require_dual_rpc": config.risk.require_dual_rpc,
        "enabled_markets": enabled_markets,
        "kill_switch_active": config.kill_switch_file_present(),
        "mm_vault_root_address": compiled.root_address().to_bech32(),
        "mm_vault_rpc_definition": compiled.rpc_definition_json(),
    });
    if let (Some(obj), Some(pool)) = (out.as_object_mut(), shard_pool) {
        obj.insert("mm_vault_shard_pool".into(), json!(pool));
    }
    print_json(&out)
}

// ---------------------------------------------------------------- maker preflight

fn cmd_preflight(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "config",
            "btc-api",
            "btc-api-2",
            "noid-fixture",
            "noid-fixture-2",
            "noid-rpc",
            "noid-rpc-2",
            "chain-health-fixture",
            "now",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &[
            "allow-zero-peers",
            "allow-testnet",
            "allow-pre-v2-1",
            "allow-plain-http",
        ],
    )?;

    let cfg_path = PathBuf::from(req_flag(&flags, "config")?);
    let config = MakerConfig::load(&cfg_path)?;
    let mm_params = config.validate()?;
    let compiled =
        build_mm_vault(&mm_params).map_err(|e| format!("mm_vault compilation failed: {e}"))?;

    let btc_api = opt_flag(&flags, "btc-api").map(str::to_string);
    let btc_api_2 = opt_flag(&flags, "btc-api-2").map(str::to_string);
    let noid_fixture = opt_flag(&flags, "noid-fixture").map(PathBuf::from);
    let noid_fixture_2 = opt_flag(&flags, "noid-fixture-2").map(PathBuf::from);
    let noid_rpc = opt_flag(&flags, "noid-rpc").map(str::to_string);
    let noid_rpc_2 = opt_flag(&flags, "noid-rpc-2").map(str::to_string);
    let chain_health_fixture = opt_flag(&flags, "chain-health-fixture").map(PathBuf::from);
    let now_override = parse_u64_flag(&flags, "now")?;
    let net = parse_net_opts(&flags)?;

    if btc_api_2.is_some() && btc_api.is_none() {
        return Err("--btc-api-2 requires --btc-api".to_string());
    }
    if noid_fixture.is_some() && noid_rpc.is_some() {
        return Err("give at most one of --noid-fixture FILE or --noid-rpc URL".to_string());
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
        check_distinct_rpc_urls("noid", a, b)?;
    }
    if let (Some(a), Some(b)) = (&btc_api, &btc_api_2) {
        check_distinct_btc_api_urls(a, b)?;
    }

    let any_live = btc_api.is_some() || noid_rpc.is_some();
    if now_override.is_some() && any_live {
        return Err(
            "--now is for offline fixtures only: refused together with --btc-api or --noid-rpc"
                .to_string(),
        );
    }
    if chain_health_fixture.is_some() && any_live {
        return Err(
            "--chain-health-fixture is for offline fixtures only: refused together with --btc-api or --noid-rpc"
                .to_string(),
        );
    }

    let mut sensitive_urls: Vec<&str> = Vec::new();
    for opt in [&btc_api, &btc_api_2, &noid_rpc, &noid_rpc_2] {
        if let Some(u) = opt {
            sensitive_urls.push(u.as_str());
        }
    }

    let enabled_chains = config.enabled_chains();
    let enabled_btc_chains: Vec<MakerChain> =
        enabled_chains.iter().copied().filter(|c| c.is_btc()).collect();
    if btc_api.is_some() && enabled_btc_chains.len() > 1 {
        return Err(
            "multiple Bitcoin chains are enabled in config while only one --btc-api endpoint pair is supported"
                .to_string(),
        );
    }

    let now_unix = now_override.unwrap_or_else(system_now_unix);
    let mut preflight_issues: Vec<String> = Vec::new();
    let mut chain_health: Vec<ChainHealth> = Vec::new();

    if let Some(ch_path) = &chain_health_fixture {
        let entries = load_chain_health_fixture(ch_path)?;
        for &chain in &enabled_chains {
            let matching: Vec<&ChainHealth> = entries.iter().filter(|e| e.chain == chain).collect();
            match matching.as_slice() {
                [ch] => {
                    if (config.risk.require_dual_rpc || chain.is_mainnet() || chain.is_btc())
                        && !ch.dual_rpc_ok
                    {
                        preflight_issues.push(format!(
                            "chain health dual_rpc_ok=false for {chain}: {}",
                            ch.issues.join("; ")
                        ));
                    }
                    if (chain.is_mainnet() || chain.is_btc()) && !ch.program_immutable_ok {
                        preflight_issues.push(format!(
                            "chain health program_immutable_ok=false for {chain}: {}",
                            ch.issues.join("; ")
                        ));
                    }
                }
                [] => {
                    if config.risk.require_dual_rpc || chain.is_mainnet() {
                        preflight_issues.push(format!(
                            "missing required chain health attestation for {chain}"
                        ));
                    }
                }
                many => {
                    preflight_issues.push(format!(
                        "duplicate chain_health entries ({}) for {chain}",
                        many.len()
                    ));
                }
            }
        }
        chain_health = entries;
    } else if let Some(u1) = &btc_api {
        let btc_chain = enabled_btc_chains.first().copied().ok_or_else(|| {
            "--btc-api was supplied but config has no enabled Bitcoin market".to_string()
        })?;
        let norm1 = validate_btc_esplora_url(btc_chain, "--btc-api", u1)?;
        let norm2 = match &btc_api_2 {
            Some(u2) => Some(validate_btc_esplora_url(btc_chain, "--btc-api-2", u2)?),
            None => None,
        };
        let raw_btc_urls: Vec<String> = [&btc_api, &btc_api_2]
            .into_iter()
            .filter_map(|o| o.clone())
            .collect();
        let c1 = open_btc_esplora(&net, &norm1, &sensitive_urls)?;
        let c2 = match &norm2 {
            Some(u2) => Some(open_btc_esplora(&net, u2, &sensitive_urls)?),
            None => None,
        };
        let ch = poll_btc_chain_health(
            btc_chain,
            &c1,
            c2.as_ref().map(|c| c as &dyn BtcEsploraSource),
            now_unix,
            config.risk.require_dual_rpc,
            &raw_btc_urls,
        );
        if !ch.dual_rpc_ok || !ch.program_immutable_ok {
            let detail = if ch.issues.is_empty() {
                "BTC Esplora health check failed".to_string()
            } else {
                ch.issues.join("; ")
            };
            preflight_issues.push(format!("btc preflight failed on {btc_chain}: {detail}"));
        }
        chain_health.push(ch);
    }

    // Optional Parano1d preflight evaluation when --noid-fixture or --noid-rpc is provided.
    let preflight_opts = PreflightOptions {
        allow_zero_peers: flags.contains_key("allow-zero-peers"),
        allow_testnet: flags.contains_key("allow-testnet"),
        allow_pre_v2_1: flags.contains_key("allow-pre-v2-1"),
        ..PreflightOptions::default()
    };
    let mut noid_tip_opt: Option<u64> = None;
    if noid_fixture.is_some() || noid_rpc.is_some() {
        let primary_rpc: Box<dyn JsonRpc> = match (&noid_fixture, &noid_rpc) {
            (Some(p), None) => {
                Box::new(FixtureRpc::from_file(p).map_err(|e| format!("--noid-fixture: {e}"))?)
            }
            (None, Some(u)) => open_json_rpc(&net, "Parano1d", u)?,
            _ => unreachable!(),
        };
        let rep = evaluate_preflight(&primary_rpc, &preflight_opts).map_err(|e| {
            scrub_sensitive_urls(&format!("preflight evaluation failed: {e}"), &sensitive_urls)
        })?;
        if !rep.ok {
            for r in &rep.reasons {
                preflight_issues.push(format!("parano1d preflight: {r}"));
            }
        }
        let (tip, hash) = read_noid_chain_tip(
            &primary_rpc,
            Some((rep.chain_info.height, rep.chain_info.best_hash)),
            &sensitive_urls,
        )?;
        noid_tip_opt = Some(tip);
        if let Some(p2) = &noid_fixture_2 {
            let sec_rpc = FixtureRpc::from_file(p2).map_err(|e| format!("--noid-fixture-2: {e}"))?;
            let (dual_ok, dual_issues) = compare_noid_dual(
                &primary_rpc,
                tip,
                &hash,
                &sec_rpc,
                &preflight_opts,
                &sensitive_urls,
            );
            if !dual_ok {
                preflight_issues.extend(dual_issues);
            }
        } else if let Some(u2) = &noid_rpc_2 {
            let sec_rpc = open_json_rpc(&net, "Parano1d", u2)?;
            let (dual_ok, dual_issues) = compare_noid_dual(
                &primary_rpc,
                tip,
                &hash,
                &sec_rpc,
                &preflight_opts,
                &sensitive_urls,
            );
            if !dual_ok {
                preflight_issues.extend(dual_issues);
            }
        } else if config.risk.require_dual_rpc {
            preflight_issues.push(
                "require_dual_rpc=true requires a second independent Parano1d node (--noid-rpc-2 / --noid-fixture-2)"
                    .to_string(),
            );
        }
    }

    let shard_pool = if !config.mm_vault_shards.is_empty() {
        let pool = inspect_shard_pool(
            &config.mm_vault_shards,
            noid_tip_opt.unwrap_or(config.mm_vault.start_height),
        );
        if !pool.is_valid() {
            preflight_issues.extend(pool.errors.clone());
        }
        Some(pool)
    } else {
        None
    };

    if !preflight_issues.is_empty() {
        return Err(scrub_sensitive_urls(
            &format!("maker preflight failed: {}", preflight_issues.join("; ")),
            &sensitive_urls,
        ));
    }

    let enabled_markets: Vec<String> = config
        .markets
        .iter()
        .filter(|m| m.enabled)
        .map(|m| format!("{}/{}", m.chain, m.asset))
        .collect();
    let mut out = json!({
        "ok": true,
        "config_path": cfg_path.display().to_string(),
        "mode": config.mode.as_str(),
        "require_dual_rpc": config.risk.require_dual_rpc,
        "enabled_markets": enabled_markets,
        "btc_mainnet_enabled": BTC_MAINNET_ENABLED,
        "kill_switch_active": config.kill_switch_file_present(),
        "mm_vault_root_address": compiled.root_address().to_bech32(),
        "chain_health": chain_health,
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(tip) = noid_tip_opt {
            obj.insert("noid_tip".into(), json!(tip));
        }
        if let Some(pool) = shard_pool {
            obj.insert("mm_vault_shard_pool".into(), json!(pool));
        }
        if let Some(pk) = &config.btc_pubkey {
            obj.insert("btc_pubkey".into(), json!(pk));
        }
        if let Some(addr) = &config.btc_address {
            obj.insert("btc_address".into(), json!(addr));
        }
    }
    print_json(&out)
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

fn open_json_rpc(net: &NetOpts, kind: &str, url: &str) -> Res<Box<dyn JsonRpc>> {
    let trimmed = url.trim();
    let redacted = redact_url(trimmed);
    HttpUrl::parse_web(trimmed).map_err(|_| format!("{redacted}: invalid {kind} RPC URL"))?;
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
/// validates both URLs via [`HttpUrl::parse_web`] first (rejecting credentials, fragments, and
/// malformed hosts before any host string can be echoed), then refuses identical origins and
/// same non-localhost hosts.
fn check_distinct_rpc_urls(kind: &str, a: &str, b: &str) -> Res<()> {
    HttpUrl::parse_web(a.trim())
        .map_err(|_| format!("{}: invalid --{kind}-rpc URL", redact_url(a)))?;
    HttpUrl::parse_web(b.trim())
        .map_err(|_| format!("{}: invalid --{kind}-rpc-2 URL", redact_url(b)))?;
    let safe_host = |raw: &str, host: &str| -> String {
        if redact_url(raw) == "<redacted-url>" {
            "<redacted-host>".to_string()
        } else {
            host.to_string()
        }
    };
    match (normalize_endpoint(a), normalize_endpoint(b)) {
        (Some(ea), Some(eb)) if ea.origin == eb.origin => Err(format!(
            "--{kind}-rpc-2 must be a distinct endpoint from --{kind}-rpc (both are {})",
            redact_url(a)
        )),
        (Some(ea), Some(eb)) if ea.host == eb.host && ea.host != "localhost" => Err(format!(
            "--{kind}-rpc-2 must be on a different host from --{kind}-rpc (both point to {}; use two independent RPC providers)",
            safe_host(a, &ea.host)
        )),
        (None, _) | (_, None) if a.trim().eq_ignore_ascii_case(b.trim()) => Err(format!(
            "--{kind}-rpc-2 must be a distinct endpoint from --{kind}-rpc (both are {})",
            redact_url(a)
        )),
        _ => Ok(()),
    }
}

/// Enforce distinct independent Bitcoin Esplora explorers (`--btc-api` vs `--btc-api-2`).
/// Validates both URLs via [`validate_btc_esplora_url_basic`] first so credentials, fragments,
/// and malformed hosts are rejected with redacted errors before any host comparison or formatting.
fn check_distinct_btc_api_urls(a: &str, b: &str) -> Res<()> {
    let na = validate_btc_esplora_url_basic("--btc-api", a)?;
    let nb = validate_btc_esplora_url_basic("--btc-api-2", b)?;
    let safe_host = |raw: &str, host: &str| -> String {
        if redact_url(raw) == "<redacted-url>" {
            "<redacted-host>".to_string()
        } else {
            host.to_string()
        }
    };
    match (normalize_endpoint(&na), normalize_endpoint(&nb)) {
        (Some(ea), Some(eb)) if ea.origin == eb.origin => Err(format!(
            "--btc-api-2 must be a distinct explorer endpoint from --btc-api (both are {})",
            redact_url(&na)
        )),
        (Some(ea), Some(eb)) if ea.host == eb.host && ea.host != "localhost" => Err(format!(
            "--btc-api-2 must be on a different host from --btc-api (both point to {}; use two independent BTC explorers)",
            safe_host(&na, &ea.host)
        )),
        (None, _) | (_, None) if na.eq_ignore_ascii_case(&nb) => Err(format!(
            "--btc-api-2 must be a distinct explorer endpoint from --btc-api (both are {})",
            redact_url(&na)
        )),
        _ => Ok(()),
    }
}

fn open_btc_esplora(net: &NetOpts, url: &str, sensitive_urls: &[&str]) -> Res<EsploraClient> {
    EsploraClient::new(url, net.use_curl, net.curl_path.as_deref(), net.timeout, false)
        .map_err(|e| scrub_sensitive_urls(&format!("BTC Esplora client error: {e}"), sensitive_urls))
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
    let obj = val.as_object().ok_or_else(|| {
        format!("{label} paranoid_getBlockHeader({height}) returned null/non-object")
    })?;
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
        return Err(
            "second Parano1d node reports testnet = true (pass --allow-testnet only for testnets)"
                .to_string(),
        );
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
    quotes_out: Option<PathBuf>,
    price_fixture: Option<PathBuf>,
    price_url: Option<String>,
    /// `--price-builtin`: the public sources built in (pricing::BuiltinPriceFeed), no address to give.
    price_builtin: bool,
    noid_fixture: Option<PathBuf>,
    noid_fixture_2: Option<PathBuf>,
    noid_rpc: Option<String>,
    noid_rpc_2: Option<String>,
    eth_rpc: Option<String>,
    eth_rpc_2: Option<String>,
    eth_htlc_addr: Option<String>,
    eth_erc20_htlc_addr: Option<String>,
    sol_rpc: Option<String>,
    sol_rpc_2: Option<String>,
    sol_program_id: Option<String>,
    sol_genesis_hash: Option<String>,
    btc_api: Option<String>,
    btc_api_2: Option<String>,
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
    /// [E3] Remote Parano1d mode: any `--noid-rpc` / `--noid-rpc-2` host that is not loopback.
    fn noid_remote(&self) -> bool {
        remote_mode(&[self.noid_rpc.as_deref(), self.noid_rpc_2.as_deref()])
    }

    fn sensitive_urls(&self) -> Vec<&str> {
        let mut urls = Vec::new();
        for opt in [
            &self.price_url,
            &self.noid_rpc,
            &self.noid_rpc_2,
            &self.eth_rpc,
            &self.eth_rpc_2,
            &self.sol_rpc,
            &self.sol_rpc_2,
            &self.btc_api,
            &self.btc_api_2,
        ] {
            if let Some(u) = opt {
                urls.push(u.as_str());
            }
        }
        urls
    }

    fn raw_eth_urls(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(u) = &self.eth_rpc {
            out.push(u.clone());
        }
        if let Some(u) = &self.eth_rpc_2 {
            out.push(u.clone());
        }
        out
    }

    fn raw_sol_urls(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(u) = &self.sol_rpc {
            out.push(u.clone());
        }
        if let Some(u) = &self.sol_rpc_2 {
            out.push(u.clone());
        }
        out
    }

    fn raw_btc_urls(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(u) = &self.btc_api {
            out.push(u.clone());
        }
        if let Some(u) = &self.btc_api_2 {
            out.push(u.clone());
        }
        out
    }
}

const TICK_VALUE_FLAGS: &[&str] = &[
    "config",
    "state",
    "quotes-out",
    "price-fixture",
    "price-url",
    "noid-fixture",
    "noid-fixture-2",
    "noid-rpc",
    "noid-rpc-2",
    "eth-rpc",
    "eth-rpc-2",
    "eth-htlc-addr",
    "eth-erc20-htlc-addr",
    "sol-rpc",
    "sol-rpc-2",
    "sol-program-id",
    "sol-genesis-hash",
    "btc-api",
    "btc-api-2",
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
    "price-builtin",
    "eth-rpc2-is-remote",
    "sol-rpc2-is-remote",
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
    let quotes_out = opt_flag(flags, "quotes-out").map(PathBuf::from);

    if let Some(qpath) = &quotes_out {
        if paths_refer_to_same_target(qpath, &config_path) {
            return Err(format!(
                "--quotes-out ({}) must not point to --config ({})",
                qpath.display(),
                config_path.display()
            ));
        }
        if paths_refer_to_same_target(qpath, &state_path) {
            return Err(format!(
                "--quotes-out ({}) must not point to --state ({})",
                qpath.display(),
                state_path.display()
            ));
        }
        let mut lock_os = state_path.as_os_str().to_os_string();
        lock_os.push(".lock");
        let state_lock_path = PathBuf::from(lock_os);
        if paths_refer_to_same_target(qpath, &state_lock_path) {
            return Err(format!(
                "--quotes-out ({}) must not point to state lock file ({})",
                qpath.display(),
                state_lock_path.display()
            ));
        }
        check_quotes_out_target(qpath)?;
    }

    let price_fixture = opt_flag(flags, "price-fixture").map(PathBuf::from);
    let price_url = opt_flag(flags, "price-url").map(str::to_string);
    let price_builtin = flags.contains_key("price-builtin");
    if [price_fixture.is_some(), price_url.is_some(), price_builtin].iter().filter(|&&b| b).count() != 1 {
        return Err("give exactly one of --price-fixture FILE, --price-url URL or --price-builtin".to_string());
    }
    if price_builtin && !flags.get("transport").is_some_and(|t| t == "curl") {
        return Err("--price-builtin reads https:// sources: it requires --transport curl".to_string());
    }

    let noid_fixture = opt_flag(flags, "noid-fixture").map(PathBuf::from);
    let noid_fixture_2 = opt_flag(flags, "noid-fixture-2").map(PathBuf::from);
    let noid_rpc = opt_flag(flags, "noid-rpc").map(str::to_string);
    let noid_rpc_2 = opt_flag(flags, "noid-rpc-2").map(str::to_string);
    let eth_rpc = opt_flag(flags, "eth-rpc").map(str::to_string);
    let eth_rpc_2 = opt_flag(flags, "eth-rpc-2").map(str::to_string);
    let eth_htlc_addr = match opt_flag(flags, "eth-htlc-addr") {
        Some(raw) => Some(normalize_eth_address("--eth-htlc-addr", raw)?),
        None => None,
    };
    let eth_erc20_htlc_addr = match opt_flag(flags, "eth-erc20-htlc-addr") {
        Some(raw) => Some(normalize_eth_address("--eth-erc20-htlc-addr", raw)?),
        None => None,
    };
    if let (Some(nat), Some(erc)) = (&eth_htlc_addr, &eth_erc20_htlc_addr) {
        if nat == erc {
            return Err(format!(
                "--eth-htlc-addr and --eth-erc20-htlc-addr must refer to distinct contracts (both set to {nat})"
            ));
        }
    }
    let sol_rpc = opt_flag(flags, "sol-rpc").map(str::to_string);
    let sol_rpc_2 = opt_flag(flags, "sol-rpc-2").map(str::to_string);
    let sol_program_id = match opt_flag(flags, "sol-program-id") {
        Some(raw) => {
            let pk = parse_pubkey_strict(raw)
                .map_err(|e| format!("--sol-program-id: invalid Base58 pubkey: {e}"))?;
            if is_reserved_program_id(&pk) {
                return Err(format!(
                    "--sol-program-id refuses reserved Solana system/token/mint pubkey: {raw}"
                ));
            }
            Some(raw.trim().to_string())
        }
        None => None,
    };
    let sol_genesis_hash = match opt_flag(flags, "sol-genesis-hash") {
        Some(raw) => {
            let trimmed = raw.trim();
            parse_pubkey_strict(trimmed)
                .map_err(|e| format!("--sol-genesis-hash: invalid Base58 genesis hash: {e}"))?;
            if trimmed == MAINNET_GENESIS_HASH {
                return Err(
                    "--sol-genesis-hash cannot be set to MAINNET_GENESIS_HASH (mainnet genesis is strictly pinned and forbidden on non-mainnet chains)"
                        .to_string(),
                );
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let btc_api = opt_flag(flags, "btc-api").map(str::to_string);
    let btc_api_2 = opt_flag(flags, "btc-api-2").map(str::to_string);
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
    if eth_rpc_2.is_some() && eth_rpc.is_none() {
        return Err("--eth-rpc-2 requires --eth-rpc".to_string());
    }
    if flags.contains_key("eth-rpc2-is-remote") && eth_rpc_2.is_none() {
        return Err("--eth-rpc2-is-remote requires --eth-rpc-2".to_string());
    }
    if sol_rpc_2.is_some() && sol_rpc.is_none() {
        return Err("--sol-rpc-2 requires --sol-rpc".to_string());
    }
    if flags.contains_key("sol-rpc2-is-remote") && sol_rpc_2.is_none() {
        return Err("--sol-rpc2-is-remote requires --sol-rpc-2".to_string());
    }
    if sol_genesis_hash.is_some() && sol_rpc.is_none() {
        return Err("--sol-genesis-hash requires --sol-rpc".to_string());
    }
    if btc_api_2.is_some() && btc_api.is_none() {
        return Err("--btc-api-2 requires --btc-api".to_string());
    }

    if let (Some(a), Some(b)) = (&noid_fixture, &noid_fixture_2) {
        check_distinct_fixtures(a, b)?;
    }
    if let (Some(a), Some(b)) = (&noid_rpc, &noid_rpc_2) {
        check_distinct_rpc_urls("noid", a, b)?;
    }
    if let (Some(a), Some(b)) = (&eth_rpc, &eth_rpc_2) {
        check_distinct_rpc_urls("eth", a, b)?;
    }
    if let (Some(a), Some(b)) = (&sol_rpc, &sol_rpc_2) {
        check_distinct_rpc_urls("sol", a, b)?;
    }
    if let (Some(a), Some(b)) = (&btc_api, &btc_api_2) {
        check_distinct_btc_api_urls(a, b)?;
    }

    let any_live_network = price_url.is_some()
        || price_builtin
        || noid_rpc.is_some()
        || eth_rpc.is_some()
        || sol_rpc.is_some()
        || btc_api.is_some();
    let now_override = parse_u64_flag(flags, "now")?;
    if now_override.is_some() && any_live_network {
        return Err(
            "--now is for offline recorded fixtures only: refused together with --price-url, --noid-rpc, --eth-rpc, --sol-rpc, or --btc-api"
                .to_string(),
        );
    }

    if preflight_fixture.is_some() && noid_rpc.is_some() {
        return Err(
            "--preflight-fixture is for offline fixture runs only: refused together with --noid-rpc"
                .to_string(),
        );
    }

    if chain_health_fixture.is_some() && any_live_network {
        return Err(
            "--chain-health-fixture is for offline fixture runs only: refused together with --price-url, --noid-rpc, --eth-rpc, --sol-rpc, or --btc-api"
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

    // Validate all live URLs up front before running any tick (enforces plain-HTTP loopback guard).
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
        let _ = open_json_rpc(&net, "Parano1d", u)?;
    }
    if let Some(u) = &noid_rpc_2 {
        let _ = open_json_rpc(&net, "Parano1d", u)?;
    }
    if let Some(u) = &eth_rpc {
        let _ = open_json_rpc(&net, "Ethereum", u)?;
    }
    if let Some(u) = &eth_rpc_2 {
        let _ = open_json_rpc(&net, "Ethereum", u)?;
    }
    if let Some(u) = &sol_rpc {
        let _ = open_json_rpc(&net, "Solana", u)?;
    }
    if let Some(u) = &sol_rpc_2 {
        let _ = open_json_rpc(&net, "Solana", u)?;
    }
    if let Some(u) = &btc_api {
        let _ = validate_btc_esplora_url_basic("--btc-api", u)?;
    }
    if let Some(u) = &btc_api_2 {
        let _ = validate_btc_esplora_url_basic("--btc-api-2", u)?;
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
        quotes_out,
        price_fixture,
        price_url,
        price_builtin,
        noid_fixture,
        noid_fixture_2,
        noid_rpc,
        noid_rpc_2,
        eth_rpc,
        eth_rpc_2,
        eth_htlc_addr,
        eth_erc20_htlc_addr,
        sol_rpc,
        sol_rpc_2,
        sol_program_id,
        sol_genesis_hash,
        btc_api,
        btc_api_2,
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

/// Enforce config-dependent CLI safety guards before contacting any remote RPC.
fn validate_sources_against_config(src: &TickSources, config: &MakerConfig) -> Res<()> {
    let enabled = config.enabled_chains();

    if let Some(qpath) = &src.quotes_out {
        if enabled.contains(&MakerChain::EthRehearsal) {
            return Err(
                "--quotes-out is not supported when eth-rehearsal is enabled (eth/localnet is not supported on the public orderbook)"
                    .to_string(),
            );
        }
        if let Some(ks_path) = &config.risk.kill_switch_file {
            if paths_refer_to_same_target(qpath, ks_path) {
                return Err(format!(
                    "--quotes-out ({}) must not point to config.risk.kill_switch_file ({})",
                    qpath.display(),
                    ks_path.display()
                ));
            }
        }
    }

    if src.eth_rpc.is_some() && enabled.iter().filter(|c| c.is_eth()).count() > 1 {
        return Err(
            "multiple Ethereum chains are enabled in config while only one --eth-rpc endpoint pair is supported; enable at most one Ethereum chain per daemon"
                .to_string(),
        );
    }
    if src.sol_rpc.is_some() && enabled.iter().filter(|c| c.is_sol()).count() > 1 {
        return Err(
            "multiple Solana chains are enabled in config while only one --sol-rpc endpoint pair is supported; enable at most one Solana chain per daemon"
                .to_string(),
        );
    }
    let enabled_btc_chains: Vec<MakerChain> =
        enabled.iter().copied().filter(|c| c.is_btc()).collect();
    if src.btc_api.is_some() && enabled_btc_chains.len() > 1 {
        return Err(
            "multiple Bitcoin chains are enabled in config while only one --btc-api endpoint pair is supported; enable at most one Bitcoin chain per daemon"
                .to_string(),
        );
    }
    if let Some(btc_url1) = &src.btc_api {
        let btc_chain = enabled_btc_chains.first().copied().ok_or_else(|| {
            "--btc-api was supplied but config has no enabled Bitcoin market".to_string()
        })?;
        let _ = validate_btc_esplora_url(btc_chain, "--btc-api", btc_url1)?;
        if let Some(btc_url2) = &src.btc_api_2 {
            let _ = validate_btc_esplora_url(btc_chain, "--btc-api-2", btc_url2)?;
        }
    }

    if let (Some(cli_prog), Some(cfg_prog)) =
        (&src.sol_program_id, &config.risk.sol_pinned_program_id)
    {
        let cli_pk = parse_pubkey_strict(cli_prog)
            .map_err(|e| format!("--sol-program-id: invalid Base58 pubkey: {e}"))?;
        let cfg_pk = parse_pubkey_strict(cfg_prog)
            .map_err(|e| format!("config.risk.sol_pinned_program_id: invalid Base58 pubkey: {e}"))?;
        if cli_pk != cfg_pk {
            return Err(format!(
                "--sol-program-id ({cli_prog}) conflicts with config.risk.sol_pinned_program_id ({cfg_prog})"
            ));
        }
    }

    if let Some(gen_hash) = &src.sol_genesis_hash {
        if enabled.contains(&MakerChain::SolMainnet) {
            return Err(
                "--sol-genesis-hash is forbidden on sol-mainnet: Mainnet genesis hash is strictly pinned"
                    .to_string(),
            );
        }
        if gen_hash == MAINNET_GENESIS_HASH
            && (enabled.contains(&MakerChain::SolDevnet)
                || enabled.contains(&MakerChain::SolRehearsal))
        {
            return Err(
                "--sol-genesis-hash cannot be set to MAINNET_GENESIS_HASH on non-mainnet Solana chains"
                    .to_string(),
            );
        }
    }

    for &chain in &enabled {
        if let Some(eth_profile) = chain.eth_profile() {
            if chain.is_mainnet() {
                if let (Some(pinned), Some(given)) = (
                    crate::params::pinned_htlc_address_str(eth_profile, crate::params::EthAsset::Eth),
                    &src.eth_htlc_addr,
                ) {
                    let p_norm = normalize_eth_address("pinned_eth_mainnet_htlc_addr", pinned)?;
                    if given != &p_norm {
                        return Err(format!(
                            "--eth-htlc-addr {given} cannot override pinned {chain} HTLC address {p_norm}"
                        ));
                    }
                }
                if let (Some(pinned), Some(given)) = (
                    crate::params::pinned_htlc_address_str(eth_profile, crate::params::EthAsset::Usdc),
                    &src.eth_erc20_htlc_addr,
                ) {
                    let p_norm = normalize_eth_address("pinned_eth_mainnet_erc20_htlc_addr", pinned)?;
                    if given != &p_norm {
                        return Err(format!(
                            "--eth-erc20-htlc-addr {given} cannot override pinned {chain} ERC-20 HTLC address {p_norm}"
                        ));
                    }
                }
            }
        }
    }

    Ok(())
}

fn gather_tick_inputs(
    src: &TickSources,
    config: &MakerConfig,
    state: &MakerState,
) -> Res<MakerTickInputs> {
    let now_unix = src.now_override.unwrap_or_else(system_now_unix);
    let sensitive_urls = src.sensitive_urls();

    // 1. Price feed fetch (scrub any accidental URL echoes).
    let price_result = match (&src.price_fixture, &src.price_url) {
        (None, None) if src.price_builtin => {
            let price_timeout = src.net.timeout.min(Duration::from_secs(60));
            // v0.8.0 audit P2-7: SOL/USD only when a SOL market is enabled (then it is required)
            let with_sol = config.markets.iter().any(|m| m.enabled && m.asset == MakerAsset::Sol);
            crate::maker::pricing::BuiltinPriceFeed::new(src.net.use_curl, src.net.curl_path.clone(), price_timeout, now_unix, with_sol)
                .and_then(|feed| feed.fetch())
                .map_err(|e| scrub_sensitive_urls(&e, &sensitive_urls))
        }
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

    // 2. Counterparty chain health: offline fixture OR live dual-RPC/dual-explorer ETH/SOL/BTC watchers.
    let mut eth_gas: Option<crate::maker::pricing::GasQuote> = None;
    let mut eth_gas_issue: Option<String> = None;
    let chain_health = if let Some(path) = &src.chain_health_fixture {
        load_chain_health_fixture(path)?
    } else {
        let mut health_list = Vec::new();
        let raw_eth_urls = src.raw_eth_urls();
        let raw_sol_urls = src.raw_sol_urls();
        let raw_btc_urls = src.raw_btc_urls();
        let require_dual = config.risk.require_dual_rpc || src.auth.live_flag;

        for chain in config.enabled_chains() {
            if chain.is_eth() {
                if let Some(eth_url1) = &src.eth_rpc {
                    let rpc1 = open_json_rpc(&src.net, "Ethereum", eth_url1)?;
                    let rpc2 = match &src.eth_rpc_2 {
                        Some(u2) => Some(open_json_rpc(&src.net, "Ethereum", u2)?),
                        None => None,
                    };
                    let (check_native, check_erc20) = config.eth_chain_asset_modes(chain);
                    let ch = poll_eth_chain_health_for_plan(
                        chain,
                        rpc1.as_ref(),
                        rpc2.as_deref(),
                        EthHtlcCheckPlan {
                            check_native,
                            native_htlc_addr: src.eth_htlc_addr.as_deref(),
                            check_erc20,
                            erc20_htlc_addr: src.eth_erc20_htlc_addr.as_deref(),
                        },
                        now_unix,
                        require_dual,
                        &raw_eth_urls,
                    );
                    health_list.push(ch);
                    // [v0.8.0 P1-5 / H1] Chain-aware gas + live L2 L1-data fee oracle from the same two nodes
                    let url_refs: Vec<&str> = raw_eth_urls.iter().map(String::as_str).collect();
                    match crate::maker::watchers::poll_eth_gas_price_for_chain(chain, rpc1.as_ref(), rpc2.as_deref(), now_unix, &url_refs) {
                        Ok(g) => eth_gas = Some(g),
                        Err(e) => eth_gas_issue = Some(e),
                    }
                }
            } else if chain.is_sol() {
                if let Some(sol_url1) = &src.sol_rpc {
                    let program_id = src
                        .sol_program_id
                        .as_deref()
                        .or(config.risk.sol_pinned_program_id.as_deref());
                    let Some(prog_b58) = program_id else {
                        health_list.push(ChainHealth {
                            chain,
                            dual_rpc_ok: false,
                            program_immutable_ok: false,
                            issues: vec![format!(
                                "--sol-program-id (or config.risk.sol_pinned_program_id) is required to watch {chain}"
                            )],
                        });
                        continue;
                    };
                    let rpc1 = open_json_rpc(&src.net, "Solana", sol_url1)?;
                    let rpc2 = match &src.sol_rpc_2 {
                        Some(u2) => Some(open_json_rpc(&src.net, "Solana", u2)?),
                        None => None,
                    };
                    let ch = poll_sol_chain_health(
                        chain,
                        rpc1.as_ref(),
                        rpc2.as_deref(),
                        prog_b58,
                        src.sol_genesis_hash.as_deref(),
                        now_unix,
                        require_dual,
                        &raw_sol_urls,
                    );
                    health_list.push(ch);
                }
            } else if chain.is_btc() {
                if let Some(btc_url1) = &src.btc_api {
                    let norm1 = validate_btc_esplora_url(chain, "--btc-api", btc_url1)?;
                    let norm2 = match &src.btc_api_2 {
                        Some(u2) => Some(validate_btc_esplora_url(chain, "--btc-api-2", u2)?),
                        None => None,
                    };
                    let c1 = open_btc_esplora(&src.net, &norm1, &sensitive_urls)?;
                    let c2 = match &norm2 {
                        Some(u2) => Some(open_btc_esplora(&src.net, u2, &sensitive_urls)?),
                        None => None,
                    };
                    let ch = poll_btc_chain_health(
                        chain,
                        &c1,
                        c2.as_ref().map(|c| c as &dyn BtcEsploraSource),
                        now_unix,
                        require_dual,
                        &raw_btc_urls,
                    );
                    health_list.push(ch);
                }
            }
        }
        health_list
    };

    // 3. Primary Parano1d source.
    let primary_rpc: Box<dyn JsonRpc> = match (&src.noid_fixture, &src.noid_rpc) {
        (Some(path), None) => {
            Box::new(FixtureRpc::from_file(path).map_err(|e| format!("--noid-fixture: {e}"))?)
        }
        (None, Some(url)) => open_json_rpc(&src.net, "Parano1d", url)?,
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
        let sec_rpc = open_json_rpc(&src.net, "Parano1d", sec_url)?;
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

    if let Some(issue) = eth_gas_issue {
        // the gas breaker in the ladder then stops the Ethereum quotes (cost terms apply when live)
        eprintln!("maker: gas oracle unavailable: {issue}");
    }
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
        eth_gas,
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

/// Persist `MakerState` (if `--write`) and export `--quotes-out` (if configured).
///
/// Safety invariant (`[M-4]`): whenever `report.halted` is `true`, the halted withdrawal
/// snapshot is ALWAYS attempted on `--quotes-out` before (and regardless of) `state.save`
/// failing, combining errors if both fail so a transient state-file I/O error never leaves
/// stale `halted: false` live quotes on disk.
fn persist_tick_outputs(
    src: &TickSources,
    config: &MakerConfig,
    state: &MakerState,
    report: &MakerTickReport,
    generated_at: u64,
) -> Res<()> {
    if report.halted {
        let quotes_res = match &src.quotes_out {
            Some(qpath) => write_quotes_snapshot_with_config(qpath, report, generated_at, Some(config)),
            None => Ok(()),
        };
        let state_res = if src.write {
            state.save(&src.state_path)
        } else {
            Ok(())
        };
        return match (state_res, quotes_res) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(se), Ok(())) => Err(se),
            (Ok(()), Err(qe)) => Err(qe),
            (Err(se), Err(qe)) => Err(format!(
                "{se}; additionally failed to write halted --quotes-out snapshot: {qe}"
            )),
        };
    }
    if src.write {
        state.save(&src.state_path)?;
    }
    if let Some(qpath) = &src.quotes_out {
        write_quotes_snapshot_with_config(qpath, report, generated_at, Some(config))?;
    }
    Ok(())
}

// ---------------------------------------------------------------- maker tick

fn cmd_tick(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, TICK_VALUE_FLAGS, TICK_BOOL_FLAGS)?;
    let src = parse_tick_sources(&flags)?;
    let sensitive_urls = src.sensitive_urls();
    let config = MakerConfig::load(&src.config_path)?;
    validate_sources_against_config(&src, &config)?;

    let _lock = if src.write {
        Some(
            SwapLock::acquire(&src.state_path, src.lock_timeout)
                .map_err(|e| format!("acquire state lock: {e}"))?,
        )
    } else {
        None
    };

    let mut state = MakerState::load(&src.state_path)?;
    let inputs = match gather_tick_inputs(&src, &config, &state) {
        Ok(inp) => inp,
        Err(e) => {
            let clean = scrub_sensitive_urls(&e, &sensitive_urls);
            if let Some(qpath) = &src.quotes_out {
                let generated_at = src.now_override.unwrap_or_else(system_now_unix);
                let rep = synthetic_error_report(&config, &mut state, clean.clone());
                if let Err(we) =
                    write_quotes_snapshot_with_config(qpath, &rep, generated_at, Some(&config))
                {
                    return Err(format!(
                        "{clean}; additionally failed to write halted --quotes-out snapshot: {we}"
                    ));
                }
            }
            return Err(clean);
        }
    };
    let mut report = MakerEngine::tick(&config, &mut state, &inputs, src.auth);
    // [E3 / I2, I3, I9] Remote Parano1d mode is decided here from the node addresses (no opt-out flag).
    if src.noid_remote() {
        enforce_remote_on_report(&mut report, Some(&inputs), &mut state);
    }
    persist_tick_outputs(&src, &config, &state, &report, inputs.now_unix)?;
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
    let active_swap_checks = format_active_swap_checks(state);
    let mut seen = HashSet::with_capacity(state.active_quotes.len());
    let mut withdraw_quote_ids = Vec::with_capacity(state.active_quotes.len());
    for q in &state.active_quotes {
        if seen.insert(q.quote_id.clone()) {
            withdraw_quote_ids.push(q.quote_id.clone());
        }
    }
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
        active_swap_checks,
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
    validate_sources_against_config(&src, &config)?;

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
        let (report, generated_at, kill_hit) = match gather_tick_inputs(&src, &config, &state) {
            Ok(mut inputs) => {
                let kill_before = config.kill_switch_file_present() || inputs.kill_switch_active;
                inputs.kill_switch_active = kill_before;
                let mut rep = MakerEngine::tick(&config, &mut state, &inputs, src.auth);
                if src.noid_remote() {
                    enforce_remote_on_report(&mut rep, Some(&inputs), &mut state);
                }
                let kill = kill_before || (rep.halted && config.kill_switch_file_present());
                (rep, inputs.now_unix, kill)
            }
            Err(e) => {
                let clean_err = scrub_sensitive_urls(&e, &sensitive_urls);
                let kill = config.kill_switch_file_present();
                let rep = synthetic_error_report(&config, &mut state, clean_err);
                (rep, src.now_override.unwrap_or_else(system_now_unix), kill)
            }
        };
        persist_tick_outputs(&src, &config, &state, &report, generated_at)?;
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
            let rep = synthetic_error_report(
                &config,
                &mut state,
                "kill switch file present on disk: quoting and new locks halted".to_string(),
            );
            let generated_at = src.now_override.unwrap_or_else(system_now_unix);
            persist_tick_outputs(&src, &config, &state, &rep, generated_at)?;
            ticks_executed += 1;
            halted_ticks += 1;
            if recent_reports.len() == MAX_RETAINED_RUN_REPORTS {
                recent_reports.pop_front();
            }
            recent_reports.push_back(rep);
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

// ---------------------------------------------------------------- maker reserve | release | ledger (v0.8.0 E3)

fn ledger_lock_timeout(flags: &HashMap<String, String>) -> Res<Duration> {
    let secs = parse_u64_flag(flags, "lock-timeout-secs")?.unwrap_or(DEFAULT_LOCK_TIMEOUT_SECS);
    if secs == 0 || secs > MAX_LOCK_TIMEOUT_SECS {
        return Err(format!("--lock-timeout-secs must be 1..={MAX_LOCK_TIMEOUT_SECS}"));
    }
    Ok(Duration::from_secs(secs))
}

fn ledger_u128_flag(flags: &HashMap<String, String>, key: &str) -> Res<Option<u128>> {
    opt_flag(flags, key).map(|v| ledger::parse_u128(v, &format!("--{key}"))).transpose()
}

/// [E3] Remote mode from the `--noid-rpc` / `--noid-rpc-2` addresses the caller reads the Parano1d chain through (no opt-out flag).
fn ledger_remote(flags: &HashMap<String, String>) -> bool {
    remote_mode(&[opt_flag(flags, "noid-rpc"), opt_flag(flags, "noid-rpc-2")])
}

fn cmd_reserve(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &["config", "ledger", "id", "side", "chain", "asset", "noid-micro", "quote-units", "gas-wei", "noid-rpc", "noid-rpc-2", "now", "lock-timeout-secs"],
        &[],
    )?;
    let config = MakerConfig::load(Path::new(req_flag(&flags, "config")?))?;
    config.validate()?;
    let side = match req_flag(&flags, "side")? {
        "buy-noid" => QuoteSide::BuyNoid,
        "sell-noid" => QuoteSide::SellNoid,
        other => return Err(format!("--side: unknown side {other:?} (expected buy-noid or sell-noid)")),
    };
    let chain = MakerChain::from_str(req_flag(&flags, "chain")?)?;
    let asset = MakerAsset::from_str(req_flag(&flags, "asset")?)?;
    let market = config
        .markets
        .iter()
        .find(|m| m.chain == chain && m.asset == asset && m.enabled)
        .ok_or_else(|| format!("no enabled market {chain}/{} in the config", asset.as_str()))?;
    let side_on = match side {
        QuoteSide::BuyNoid => market.buy_noid_enabled,
        QuoteSide::SellNoid => market.sell_noid_enabled,
    };
    if !side_on {
        return Err(format!("{} is not enabled for {chain}/{}", side.as_str(), asset.as_str()));
    }
    let req = ledger::ReserveRequest {
        id: req_flag(&flags, "id")?.to_string(),
        side,
        chain,
        asset,
        noid_micro: parse_u64_flag(&flags, "noid-micro")?.ok_or("missing --noid-micro")?,
        quote_units: ledger_u128_flag(&flags, "quote-units")?.ok_or("missing --quote-units")?,
        gas_reserved: ledger_u128_flag(&flags, "gas-wei")?.unwrap_or(0),
        remote: ledger_remote(&flags),
        now: parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix),
    };
    let path = PathBuf::from(req_flag(&flags, "ledger")?);
    let limits = ledger::LedgerLimits::from_config(&config);
    let summary = ledger::with_locked(&path, ledger_lock_timeout(&flags)?, Some(limits), true, |l| {
        l.reserve(&req)?;
        Ok(l.summary(req.now))
    })?;
    print_json(&json!({ "ok": true, "reserved": req.id, "remote": req.remote, "ledger": summary }))
}

fn cmd_release(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, &["ledger", "id", "outcome", "gas-wei-spent", "now", "lock-timeout-secs"], &[])?;
    let id = req_flag(&flags, "id")?.to_string();
    let outcome = ledger::ReservationStatus::parse_outcome(req_flag(&flags, "outcome")?)?;
    let spent = ledger_u128_flag(&flags, "gas-wei-spent")?.unwrap_or(0);
    let now = parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix);
    let path = PathBuf::from(req_flag(&flags, "ledger")?);
    let summary = ledger::with_locked(&path, ledger_lock_timeout(&flags)?, None, true, |l| {
        l.release(&id, outcome, spent, now)?;
        Ok(l.summary(now))
    })?;
    print_json(&json!({ "ok": true, "released": id, "ledger": summary }))
}

fn cmd_ledger(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &["ledger", "check", "noid-micro", "quote-units", "noid-rpc", "noid-rpc-2", "now", "lock-timeout-secs"],
        &[],
    )?;
    let now = parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix);
    let path = PathBuf::from(req_flag(&flags, "ledger")?);
    let check = opt_flag(&flags, "check").map(str::to_string);
    let noid = parse_u64_flag(&flags, "noid-micro")?;
    let quote = ledger_u128_flag(&flags, "quote-units")?;
    if check.is_none() && (noid.is_some() || quote.is_some()) {
        return Err("--noid-micro and --quote-units need --check ID".to_string());
    }
    let remote = ledger_remote(&flags);
    let out = ledger::with_locked(&path, ledger_lock_timeout(&flags)?, None, false, |l| {
        if let Some(id) = &check {
            l.recheck(id, noid, quote, remote, now)?;
        }
        Ok(json!({ "ok": true, "checked": check, "remote": remote, "ledger": l.summary(now), "reservations": l.reservations }))
    })?;
    print_json(&out)
}

/// v0.8.0 P1 deadline slack (`T_slack`): may a take be accepted at this Parano1d tip? A refusal is an answer (exit 0), not an error.
/// The slack is the chain profile's own ([`crate::maker::slack::SlackPolicy::for_profile`]); no flag changes it, and any other flag is
/// a usage error (mainnet included: its 1,800 s / 60 blocks cannot be overridden).
fn cmd_take_check(args: &[String]) -> Res<()> {
    let flags = parse_flags(args, &["chain", "noid-tip", "now"], &[])?;
    let chain: MakerChain = req_flag(&flags, "chain")?.parse()?;
    let tip = parse_u64_flag(&flags, "noid-tip")?.ok_or_else(|| "--noid-tip HEIGHT is required".to_string())?;
    let now = parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix);
    if let Some(profile) = chain.eth_profile() {
        let (policy, answer) = crate::maker::slack::check_take_slack(profile.gates(), tip, now);
        let profile_name = profile.to_string();
        return match answer {
            Ok(w) => print_json(&json!({ "ok": true, "chain": chain.as_str(), "profile": profile_name, "window": w, "policy": policy })),
            Err(r) => print_json(&json!({ "ok": false, "chain": chain.as_str(), "profile": profile_name, "code": r.code, "reason": r.reason, "window": r.window, "policy": policy })),
        };
    }
    if let Some(sol_profile) = chain.sol_profile() {
        let (policy, answer) = crate::maker::slack::check_sol_take_slack(sol_profile.gates(), tip, now);
        let profile_name = sol_profile.to_string();
        return match answer {
            Ok(w) => print_json(&json!({ "ok": true, "chain": chain.as_str(), "profile": profile_name, "window": w, "policy": policy })),
            Err(r) => print_json(&json!({ "ok": false, "chain": chain.as_str(), "profile": profile_name, "code": r.code, "reason": r.reason, "window": r.window, "policy": policy })),
        };
    }
    print_json(&json!({
        "ok": false, "code": "unsupported_chain", "reason": format!("{chain}: only Ethereum/L2 and Solana takes are judged in this release"),
    }))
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
        "last_btc_mid_e8": state.last_btc_mid_e8,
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
            if let Some(pk) = &config.btc_pubkey {
                obj.insert("btc_pubkey".into(), json!(pk));
            }
            if let Some(addr) = &config.btc_address {
                obj.insert("btc_address".into(), json!(addr));
            }
            if !config.mm_vault_shards.is_empty() {
                let pool = inspect_shard_pool(
                    &config.mm_vault_shards,
                    state.vault_state.last_noid_tip,
                );
                obj.insert("mm_vault_shard_pool".into(), json!(pool));
            }
        }
    }

    print_json(&out)
}

// ---------------------------------------------------------------- maker halt

fn check_regular_output_target(flag_label: &str, path: &Path) -> Res<()> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty());
    if name.is_none() {
        return Err(format!("{flag_label} {}: invalid target filename", path.display()));
    }
    let parent = parent_dir(path);
    let pmeta = std::fs::symlink_metadata(parent).map_err(|e| {
        format!(
            "{flag_label} {}: parent directory {} stat failed: {e}",
            path.display(),
            parent.display()
        )
    })?;
    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
        return Err(format!(
            "{flag_label} {}: parent directory {} is not a regular directory",
            path.display(),
            parent.display()
        ));
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "{flag_label} {}: refusing symlink or non-regular file target",
                    path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("{flag_label} {}: stat failed: {e}", path.display()));
        }
    }
    Ok(())
}

fn sanitize_halt_reason(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || c == '\t' {
                ' '
            } else if c.is_control() {
                '?'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "manual operator halt via swap-cli maker halt".to_string()
    } else {
        truncate_reason_512(trimmed)
    }
}

fn cmd_halt(args: &[String]) -> Res<()> {
    let flags = parse_flags(
        args,
        &[
            "config",
            "state",
            "quotes-out",
            "kill-switch-file",
            "reason",
            "now",
            "lock-timeout-secs",
        ],
        &[],
    )?;

    let cfg_path = PathBuf::from(req_flag(&flags, "config")?);
    let config = MakerConfig::load(&cfg_path)?;
    let _ = config.validate()?;

    let state_path = opt_flag(&flags, "state").map(PathBuf::from);
    let quotes_out = opt_flag(&flags, "quotes-out").map(PathBuf::from);
    let ks_path = opt_flag(&flags, "kill-switch-file")
        .map(PathBuf::from)
        .or_else(|| config.risk.kill_switch_file.clone());

    if ks_path.is_none() && state_path.is_none() && quotes_out.is_none() {
        return Err(
            "maker halt requires config.risk.kill_switch_file or at least one of --kill-switch-file, --state, or --quotes-out"
                .to_string(),
        );
    }

    let lock_timeout_secs = match parse_u64_flag(&flags, "lock-timeout-secs")? {
        Some(s) if (1..=MAX_LOCK_TIMEOUT_SECS).contains(&s) => s,
        Some(s) => {
            return Err(format!(
                "--lock-timeout-secs {s} out of range 1..={MAX_LOCK_TIMEOUT_SECS}"
            ));
        }
        None => DEFAULT_LOCK_TIMEOUT_SECS,
    };
    let generated_at = parse_u64_flag(&flags, "now")?.unwrap_or_else(system_now_unix);
    let reason = sanitize_halt_reason(
        opt_flag(&flags, "reason").unwrap_or("manual operator halt via swap-cli maker halt"),
    );

    if let Some(ks) = &ks_path {
        if paths_refer_to_same_target(ks, &cfg_path) {
            return Err("--kill-switch-file must not point to --config".to_string());
        }
        if let Some(sp) = &state_path {
            if paths_refer_to_same_target(ks, sp) {
                return Err("--kill-switch-file must not point to --state".to_string());
            }
        }
        if let Some(qp) = &quotes_out {
            if paths_refer_to_same_target(ks, qp) {
                return Err("--kill-switch-file must not point to --quotes-out".to_string());
            }
        }
        check_regular_output_target("--kill-switch-file", ks)?;
    }

    if let Some(qp) = &quotes_out {
        if paths_refer_to_same_target(qp, &cfg_path) {
            return Err("--quotes-out must not point to --config".to_string());
        }
        if let Some(sp) = &state_path {
            if paths_refer_to_same_target(qp, sp) {
                return Err("--quotes-out must not point to --state".to_string());
            }
            let mut lock_os = sp.as_os_str().to_os_string();
            lock_os.push(".lock");
            if paths_refer_to_same_target(qp, &PathBuf::from(lock_os)) {
                return Err("--quotes-out must not point to state lock file".to_string());
            }
        }
        check_quotes_out_target(qp)?;
    }

    if let Some(ks) = &ks_path {
        let payload = format!("HALTED at {generated_at}: {reason}\n");
        atomic_write_0600(ks, payload.as_bytes())?;
    }

    let mut withdrawn_quote_ids: Vec<String> = Vec::new();
    let mut state_updated = false;
    let mut quotes_out_written = false;

    if let Some(sp) = &state_path {
        let _lock = SwapLock::acquire(sp, Duration::from_secs(lock_timeout_secs))
            .map_err(|e| format!("acquire state lock: {e}"))?;
        let mut state = MakerState::load(sp)?;
        let rep = synthetic_error_report(&config, &mut state, reason.clone());
        withdrawn_quote_ids = rep.withdraw_quote_ids.clone();

        // Write halted --quotes-out withdrawal snapshot BEFORE state.save ([M-4]).
        let quotes_res = match &quotes_out {
            Some(qp) => write_quotes_snapshot_with_config(qp, &rep, generated_at, Some(&config)),
            None => Ok(()),
        };
        if quotes_out.is_some() && quotes_res.is_ok() {
            quotes_out_written = true;
        }
        let state_res = state.save(sp);
        if state_res.is_ok() {
            state_updated = true;
        }
        match (state_res, quotes_res) {
            (Ok(()), Ok(())) => {}
            (Err(se), Ok(())) => return Err(se),
            (Ok(()), Err(qe)) => return Err(qe),
            (Err(se), Err(qe)) => {
                return Err(format!(
                    "{se}; additionally failed to write halted --quotes-out snapshot: {qe}"
                ));
            }
        }
    } else if let Some(qp) = &quotes_out {
        let rep = MakerTickReport {
            mode: MakerMode::DryRun,
            live_authorized: false,
            halted: true,
            halt_reasons: vec![reason.clone()],
            warnings: Vec::new(),
            noid_tip: 0,
            vault_remaining_budget_micronoid: 0,
            vault_balance_micronoid: 0,
            open_swaps_count: 0,
            open_noid_micro: 0,
            planned_quotes: Vec::new(),
            withdraw_quote_ids: Vec::new(),
            active_swap_checks: Vec::new(),
            simulated: true,
        };
        write_quotes_snapshot_with_config(qp, &rep, generated_at, Some(&config))?;
        quotes_out_written = true;
    }

    print_json(&json!({
        "ok": true,
        "halted": true,
        "reason": reason,
        "generated_at": generated_at,
        "kill_switch_file": ks_path.as_ref().map(|p| p.display().to_string()),
        "state_updated": state_updated,
        "quotes_out_written": quotes_out_written,
        "withdrawn_quote_ids": withdrawn_quote_ids,
    }))
}

#[cfg(test)]
mod tests {
    use super::{check_distinct_btc_api_urls, check_distinct_rpc_urls, redact_url};

    #[test]
    fn new_low2_check_distinct_urls_validates_and_never_leaks_credentials_or_oversized_port() {
        // Out-of-range numeric port collapses to <redacted-url>
        assert_eq!(redact_url("https://user:99999999/signet/api"), "<redacted-url>");
        let bad_port_err = check_distinct_btc_api_urls(
            "https://user:99999999/signet/api",
            "https://blockstream.info/signet/api",
        )
        .unwrap_err();
        assert!(!bad_port_err.contains("99999999"), "{bad_port_err}");
        assert!(bad_port_err.starts_with("<redacted-url>:"), "{bad_port_err}");

        // Contrived two-URL credential-in-host pair with `#` / `?` before `@` MUST be rejected
        // BEFORE endpoint comparison so `SECRET_CRED` is NEVER echoed as `both point to secret_cred`!
        let btc_cred_err = check_distinct_btc_api_urls(
            "https://SECRET_CRED:80#x@mempool.space/signet/api",
            "https://SECRET_CRED:81#y@blockstream.info/signet/api",
        )
        .unwrap_err();
        assert!(
            !btc_cred_err.to_ascii_lowercase().contains("secret_cred"),
            "check_distinct_btc_api_urls leaked credential: {btc_cred_err}"
        );
        assert!(btc_cred_err.starts_with("<redacted-url>:"), "{btc_cred_err}");

        let rpc_cred_err = check_distinct_rpc_urls(
            "noid",
            "https://SECRET_CRED:80#x@node1.example/rpc",
            "https://SECRET_CRED:81#y@node2.example/rpc",
        )
        .unwrap_err();
        assert!(
            !rpc_cred_err.to_ascii_lowercase().contains("secret_cred"),
            "check_distinct_rpc_urls leaked credential: {rpc_cred_err}"
        );
        assert!(rpc_cred_err.starts_with("<redacted-url>:"), "{rpc_cred_err}");

        // Valid same-host different-port pair still reports the legitimate distinct-host error.
        let same_host = check_distinct_rpc_urls(
            "eth",
            "https://provider.example.org:8545",
            "https://provider.example.org:8546",
        )
        .unwrap_err();
        assert!(same_host.contains("different host") && same_host.contains("provider.example.org"), "{same_host}");
    }
}
