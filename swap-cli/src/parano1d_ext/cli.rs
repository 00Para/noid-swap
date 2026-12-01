//! CLI subcommand dispatch for `parano1d_ext`:
//! - `swap-cli noid-preflight`
//! - `swap-cli noid-receipt <watch|export|verify|import|list>`
//! - `swap-cli proof-pool <status|add|pop-check|prune>`
//! - `swap-cli noid-mempool-diag`
//!
//! Kept self-contained so `swap-cli/src/main.rs` needs only a minimal dispatch hook.

use std::collections::HashMap;
use std::io::{IsTerminal as _, Read as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use noid_poseidon2b::primitives::Address;
use zeroize::Zeroizing;

use crate::secret::Variant;
use crate::watch::exec::ExecJsonRpc;
use crate::watch::http::{is_loopback_http, HttpJsonRpc};
use crate::watch::{FixtureRpc, JsonRpc};

use super::mempool_diag::{
    fetch_noidium_contract_mempool, DEFAULT_DIAG_TIMEOUT, DEFAULT_NOIDIUM_MEMPOOL_URL,
    NOIDIUM_API_KEY_ENV,
};
use super::preflight::{
    evaluate_preflight, PreflightOptions, DEFAULT_MIN_PEERS, EXPECTED_CONTRACT_ABI,
};
use super::proof_pool::{
    insert_entry, peek_check, pool_status, pop_next, prune_consumed, PoolInsertInput,
    MAX_EQUIV_RECEIPT_BYTES,
};
use super::receipts::{
    export_object_receipt, import_object_receipt, list_object_receipts, validate_opening_hex,
    verify_object_receipt, watch_object, PortableContractReceipt,
};
use super::{read_file_bounded, redact_url, system_now_unix};

type Res<T> = Result<T, String>;

const PREFLIGHT_USAGE: &str = "usage:
  swap-cli noid-preflight (--noid-rpc URL | --noid-fixture FILE)
                          [--allow-zero-peers] [--min-peers N] [--expected-abi N] [--json]
                          [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]";

const RECEIPT_USAGE: &str = "usage:
  swap-cli noid-receipt watch (--opening-hex HEX | --swap-file FILE) (--noid-rpc URL | --noid-fixture FILE) [NET...]
  swap-cli noid-receipt list (--opening-hex HEX | --swap-file FILE) [--after-cursor CURSOR] [--limit 1..=64] (--noid-rpc URL | --noid-fixture FILE) [NET...]
  swap-cli noid-receipt export (--opening-hex HEX | --swap-file FILE) --txid 64-HEX --out FILE (--noid-rpc URL | --noid-fixture FILE) [NET...]
  swap-cli noid-receipt verify (--file FILE | --receipt-hex HEX) (--noid-rpc URL | --noid-fixture FILE) [NET...]
  swap-cli noid-receipt import (--file FILE | --receipt-hex HEX) (--expected-opening-hex HEX | --swap-file FILE) (--noid-rpc URL | --noid-fixture FILE) [NET...]
  [NET...]: [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]";

const PROOF_POOL_USAGE: &str = "usage:
  swap-cli proof-pool status --pool-dir DIR
  swap-cli proof-pool add --pool-dir DIR --variant raw|stock --sha256 64-HEX --addr HEX_OR_O1
                          (--receipt-file BINFILE | --receipt-hex-file HEXFILE)
                          (--secret-file FILE | --secret-stdin)
  swap-cli proof-pool pop-check --pool-dir DIR --variant raw|stock [--swap-tag TAG --out-secret-file FILE]
  swap-cli proof-pool prune --pool-dir DIR";

const MEMPOOL_DIAG_USAGE: &str = "usage:
  swap-cli noid-mempool-diag --txid 64-HEX [--url HTTPS_URL] [--curl-path PATH] [--timeout SECS]
  (diagnostic only — never authoritative for swap safety gates; optional NOIDIUM_API_KEY sent only to https://api.noidium.com)";

/// Dispatch one of the `parano1d_ext` subcommands if `cmd` matches; returns `None` otherwise.
pub fn try_run(cmd: &str, args: &[String]) -> Option<Res<()>> {
    match cmd {
        "noid-preflight" => Some(cmd_preflight(args)),
        "noid-receipt" => Some(cmd_receipt(args)),
        "proof-pool" => Some(cmd_proof_pool(args)),
        "noid-mempool-diag" => Some(cmd_mempool_diag(args)),
        _ => None,
    }
}

// ---------------------------------------------------------------- flag parsing

fn parse_subcommand_flags(
    args: &[String],
    value_flags: &[&str],
    bool_flags: &[&str],
    usage: &str,
) -> Res<(Vec<String>, HashMap<String, Vec<String>>)> {
    let mut positional = Vec::new();
    let mut flags: HashMap<String, Vec<String>> = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--help" || arg == "-h" {
            return Err(usage.to_string());
        }
        if let Some(key) = arg.strip_prefix("--") {
            if bool_flags.contains(&key) {
                flags.entry(key.to_string()).or_default().push("true".into());
                i += 1;
            } else if value_flags.contains(&key) {
                let Some(val) = args.get(i + 1).filter(|v| !v.starts_with('-')) else {
                    return Err(format!("flag --{key} requires a value\n{usage}"));
                };
                flags.entry(key.to_string()).or_default().push(val.clone());
                i += 2;
            } else {
                return Err(format!("unknown flag --{key}\n{usage}"));
            }
        } else if arg.len() > 1 && arg.starts_with('-') {
            return Err(format!(
                "unknown option {arg}: flags are written with two dashes\n{usage}"
            ));
        } else {
            positional.push(arg.clone());
            i += 1;
        }
    }
    Ok((positional, flags))
}

fn flag_one<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Res<&'a str> {
    flags
        .get(key)
        .and_then(|v| v.last())
        .map(String::as_str)
        .ok_or_else(|| format!("missing required flag --{key}"))
}

fn flag_opt<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Option<&'a str> {
    flags.get(key).and_then(|v| v.last()).map(String::as_str)
}

fn print_json<T: serde::Serialize>(v: &T) -> Res<()> {
    let s = serde_json::to_string_pretty(v).map_err(|e| format!("json: {e}"))?;
    println!("{s}");
    Ok(())
}

// ---------------------------------------------------------------- RPC opening

fn open_noid_rpc(flags: &HashMap<String, Vec<String>>) -> Res<Box<dyn JsonRpc>> {
    let rpc_url = flag_opt(flags, "noid-rpc");
    let fixture = flag_opt(flags, "noid-fixture");
    match (rpc_url, fixture) {
        (Some(_), Some(_)) | (None, None) => {
            Err("give exactly one of --noid-rpc URL or --noid-fixture FILE".to_string())
        }
        (None, Some(path)) => {
            let fx = FixtureRpc::from_file(Path::new(path)).map_err(|e| e.to_string())?;
            Ok(Box::new(fx))
        }
        (Some(url), None) => {
            let allow_plain_http = flags.contains_key("allow-plain-http");
            let lower = url.trim().to_ascii_lowercase();
            let use_curl = match flag_opt(flags, "transport") {
                Some("tcp") => false,
                Some("curl") => true,
                Some(other) => {
                    return Err(format!(
                        "--transport: expected tcp or curl, got {other}"
                    ));
                }
                None => lower.starts_with("https://"),
            };
            let timeout_secs = match flag_opt(flags, "rpc-timeout") {
                Some(t) => t
                    .parse::<u64>()
                    .ok()
                    .filter(|s| *s > 0)
                    .ok_or_else(|| format!("--rpc-timeout: expected seconds > 0, got {t}"))?,
                None => 30,
            };
            let timeout = Duration::from_secs(timeout_secs);
            if lower.starts_with("http://") && !allow_plain_http && !is_loopback_http(url) {
                return Err(format!(
                    "{}: plain HTTP to a non-loopback host can be tampered with in transit; use https:// with --transport curl, or --allow-plain-http",
                    redact_url(url)
                ));
            }
            if use_curl {
                if !(lower.starts_with("http://") || lower.starts_with("https://")) {
                    return Err(format!(
                        "{}: url must start with http:// or https://",
                        redact_url(url)
                    ));
                }
                let curl_path = flag_opt(flags, "curl-path");
                Ok(Box::new(
                    ExecJsonRpc::new(url, curl_path).with_timeout(timeout),
                ))
            } else {
                let client = HttpJsonRpc::new(url)
                    .map_err(|e| e.to_string())?
                    .with_timeout(timeout);
                Ok(Box::new(client))
            }
        }
    }
}

fn read_opening_from_flags(
    flags: &HashMap<String, Vec<String>>,
    hex_flag: &str,
) -> Res<String> {
    match (flag_opt(flags, hex_flag), flag_opt(flags, "swap-file")) {
        (Some(_), Some(_)) | (None, None) => Err(format!(
            "give exactly one of --{hex_flag} HEX or --swap-file FILE"
        )),
        (Some(hex), None) => validate_opening_hex(hex).map_err(|e| e.to_string()),
        (None, Some(path)) => {
            const MAX_SWAP_JSON_BYTES: usize = 2 * 1024 * 1024;
            let bytes = read_file_bounded(Path::new(path), MAX_SWAP_JSON_BYTES)?;
            let val: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|e| format!("{path}: invalid JSON: {e}"))?;
            let opening = val
                .get("public")
                .and_then(|p| p.get("opening_hex"))
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| format!("{path}: missing public.opening_hex"))?;
            validate_opening_hex(opening).map_err(|e| format!("{path}: {e}"))
        }
    }
}

// ---------------------------------------------------------------- noid-preflight

fn cmd_preflight(args: &[String]) -> Res<()> {
    let (pos, flags) = parse_subcommand_flags(
        args,
        &[
            "noid-rpc",
            "noid-fixture",
            "min-peers",
            "expected-abi",
            "transport",
            "curl-path",
            "rpc-timeout",
        ],
        &["allow-zero-peers", "json", "allow-plain-http"],
        PREFLIGHT_USAGE,
    )?;
    if !pos.is_empty() {
        return Err(format!("unexpected positional argument {:?}\n{PREFLIGHT_USAGE}", pos[0]));
    }
    let min_peers = match flag_opt(&flags, "min-peers") {
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| format!("--min-peers: expected non-negative integer, got {v}"))?,
        None => DEFAULT_MIN_PEERS,
    };
    let expected_abi = match flag_opt(&flags, "expected-abi") {
        Some(v) => v
            .parse::<u32>()
            .map_err(|_| format!("--expected-abi: expected integer, got {v}"))?,
        None => EXPECTED_CONTRACT_ABI,
    };
    let opts = PreflightOptions {
        expected_abi,
        min_peers,
        allow_zero_peers: flags.contains_key("allow-zero-peers"),
    };
    let rpc = open_noid_rpc(&flags)?;
    let report = evaluate_preflight(&*rpc, &opts).map_err(|e| format!("preflight rpc: {e}"))?;

    if flags.contains_key("json") {
        print_json(&report)?;
    } else {
        println!(
            "noid-preflight: {}",
            if report.ok { "PASS" } else { "FAIL" }
        );
        println!(
            "  tip_height={} abi_version={} active_at_next_block={} runtime_available={} peers={}",
            report.protocol.tip_height,
            report.protocol.abi_version,
            report.protocol.active_at_next_block,
            report.protocol.runtime_available,
            report.peer_count
        );
        if let Some(st) = &report.node_status {
            println!(
                "  node_status: synced={} sync_stage={}",
                st.synced,
                st.sync_stage.as_deref().unwrap_or("unknown")
            );
        }
        for r in &report.reasons {
            println!("  FAIL: {r}");
        }
    }

    if report.ok {
        Ok(())
    } else {
        Err(format!(
            "Parano1d preflight failed: {}",
            report.reasons.join("; ")
        ))
    }
}

// ---------------------------------------------------------------- noid-receipt

fn cmd_receipt(args: &[String]) -> Res<()> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err(RECEIPT_USAGE.to_string());
    };
    if sub == "--help" || sub == "-h" {
        return Err(RECEIPT_USAGE.to_string());
    }
    let rest = &args[1..];
    match sub {
        "watch" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "opening-hex",
                    "swap-file",
                    "noid-rpc",
                    "noid-fixture",
                    "transport",
                    "curl-path",
                    "rpc-timeout",
                ],
                &["allow-plain-http"],
                RECEIPT_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let opening = read_opening_from_flags(&flags, "opening-hex")?;
            let rpc = open_noid_rpc(&flags)?;
            let info = watch_object(&*rpc, &opening).map_err(|e| e.to_string())?;
            print_json(&info)
        }
        "list" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "opening-hex",
                    "swap-file",
                    "after-cursor",
                    "limit",
                    "noid-rpc",
                    "noid-fixture",
                    "transport",
                    "curl-path",
                    "rpc-timeout",
                ],
                &["allow-plain-http"],
                RECEIPT_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let opening = read_opening_from_flags(&flags, "opening-hex")?;
            let limit = match flag_opt(&flags, "limit") {
                Some(v) => v
                    .parse::<u32>()
                    .map_err(|_| format!("--limit: expected integer 1..=64, got {v}"))?,
                None => 32,
            };
            let after_cursor = flag_opt(&flags, "after-cursor");
            let rpc = open_noid_rpc(&flags)?;
            let page =
                list_object_receipts(&*rpc, &opening, after_cursor, limit).map_err(|e| e.to_string())?;
            print_json(&page)
        }
        "export" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "opening-hex",
                    "swap-file",
                    "txid",
                    "out",
                    "noid-rpc",
                    "noid-fixture",
                    "transport",
                    "curl-path",
                    "rpc-timeout",
                ],
                &["allow-plain-http"],
                RECEIPT_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let opening = read_opening_from_flags(&flags, "opening-hex")?;
            let txid = flag_one(&flags, "txid")?;
            let out_path = PathBuf::from(flag_one(&flags, "out")?);
            let rpc = open_noid_rpc(&flags)?;
            let receipt_hex =
                export_object_receipt(&*rpc, &opening, txid).map_err(|e| e.to_string())?;
            let ver = verify_object_receipt(&*rpc, &receipt_hex).map_err(|e| e.to_string())?;
            let archive = PortableContractReceipt::from_verified(
                &opening,
                &receipt_hex,
                &ver,
                system_now_unix(),
            )
            .map_err(|e| e.to_string())?;
            archive.save(&out_path).map_err(|e| e.to_string())?;
            print_json(&serde_json::json!({
                "schema": archive.schema,
                "out": out_path.display().to_string(),
                "txid": archive.txid,
                "receipt_sha256": archive.receipt_sha256,
                "height": archive.height,
                "terminal": archive.terminal,
                "authority": archive.authority,
                "valid": ver.valid,
                "canonical": ver.canonical,
                "input_micronoid": archive.input_micronoid,
                "fee_micronoid": archive.fee_micronoid,
                "payout_address": archive.payout_address,
                "payout_micronoid": archive.payout_micronoid,
            }))
        }
        "verify" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "file",
                    "receipt-hex",
                    "noid-rpc",
                    "noid-fixture",
                    "transport",
                    "curl-path",
                    "rpc-timeout",
                ],
                &["allow-plain-http"],
                RECEIPT_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let (receipt_hex, archive_meta) =
                match (flag_opt(&flags, "file"), flag_opt(&flags, "receipt-hex")) {
                    (Some(_), Some(_)) | (None, None) => {
                        return Err("give exactly one of --file FILE or --receipt-hex HEX".into());
                    }
                    (Some(path), None) => {
                        let archive =
                            PortableContractReceipt::load(Path::new(path)).map_err(|e| e.to_string())?;
                        let txid = archive.txid.clone();
                        let height = archive.height;
                        (archive.receipt_hex, Some((txid, height)))
                    }
                    (None, Some(h)) => (h.to_string(), None),
                };
            let rpc = open_noid_rpc(&flags)?;
            let ver = verify_object_receipt(&*rpc, &receipt_hex).map_err(|e| e.to_string())?;
            if let Some((expected_txid, expected_height)) = archive_meta {
                if ver.txid != expected_txid || ver.height != expected_height {
                    return Err(format!(
                        "verified receipt metadata (txid={}, height={}) does not match portable archive (txid={}, height={})",
                        ver.txid, ver.height, expected_txid, expected_height
                    ));
                }
            }
            print_json(&serde_json::json!({
                "valid": ver.valid,
                "canonical": ver.canonical,
                "valid_and_canonical": ver.is_valid_and_canonical(),
                "height": ver.height,
                "txid": ver.txid,
                "terminal": ver.terminal,
                "authority": ver.authority,
                "input_micronoid": ver.input_micronoid,
                "fee_micronoid": ver.fee_micronoid,
                "retained_micronoid": ver.retained_micronoid,
                "payout": ver.payout,
                "block_hash": ver.block_hash,
                "original_address": ver.original.address,
                "successor_address": ver.successor.as_ref().map(|s| s.address.as_str()),
            }))?;
            if !ver.valid {
                return Err("contract receipt verification returned valid=false".to_string());
            }
            Ok(())
        }
        "import" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "file",
                    "receipt-hex",
                    "expected-opening-hex",
                    "swap-file",
                    "noid-rpc",
                    "noid-fixture",
                    "transport",
                    "curl-path",
                    "rpc-timeout",
                ],
                &["allow-plain-http"],
                RECEIPT_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let expected_opening = read_opening_from_flags(&flags, "expected-opening-hex")?;
            let receipt_hex = match (flag_opt(&flags, "file"), flag_opt(&flags, "receipt-hex")) {
                (Some(_), Some(_)) | (None, None) => {
                    return Err("give exactly one of --file FILE or --receipt-hex HEX".into());
                }
                (Some(path), None) => {
                    let archive =
                        PortableContractReceipt::load(Path::new(path)).map_err(|e| e.to_string())?;
                    if !archive.opening_hex.eq_ignore_ascii_case(&expected_opening) {
                        return Err(
                            "portable archive opening_hex does not match --expected-opening-hex"
                                .to_string(),
                        );
                    }
                    archive.receipt_hex
                }
                (None, Some(h)) => h.to_string(),
            };
            let rpc = open_noid_rpc(&flags)?;
            let ver = import_object_receipt(&*rpc, &receipt_hex, &expected_opening)
                .map_err(|e| e.to_string())?;
            print_json(&ver)?;
            if !ver.valid {
                return Err("imported contract receipt returned valid=false".to_string());
            }
            Ok(())
        }
        _ => Err(format!("unknown noid-receipt subcommand {sub:?}\n{RECEIPT_USAGE}")),
    }
}

// ---------------------------------------------------------------- proof-pool

fn parse_variant(text: &str) -> Res<Variant> {
    match text.trim().to_ascii_lowercase().as_str() {
        "raw" => Ok(Variant::Raw),
        "stock" => Ok(Variant::Stock),
        other => Err(format!("--variant: expected raw or stock, got {other:?}")),
    }
}

fn parse_addr_hex_or_bech32(text: &str) -> Res<String> {
    let trimmed = text.trim();
    if trimmed.starts_with("o1") || trimmed.starts_with("O1") {
        let addr = Address::parse(trimmed)
            .map_err(|e| format!("--addr: invalid Parano1d bech32 address: {e:?}"))?;
        Ok(hex::encode(addr.0))
    } else {
        super::normalize_fixed_hex("--addr", trimmed, 32)
    }
}

fn read_secret_input(flags: &HashMap<String, Vec<String>>) -> Res<Zeroizing<String>> {
    const MAX_SECRET_INPUT_BYTES: usize = 4096;
    match (flag_opt(flags, "secret-file"), flags.contains_key("secret-stdin")) {
        (Some(_), true) | (None, false) => Err(
            "give exactly one of --secret-file FILE or --secret-stdin (secrets are never accepted on the command line)"
                .to_string(),
        ),
        (Some(path), false) => {
            let raw = Zeroizing::new(read_file_bounded(Path::new(path), MAX_SECRET_INPUT_BYTES)?);
            let text = String::from_utf8(raw.to_vec())
                .map_err(|_| format!("{path}: secret file is not valid UTF-8"))?;
            Ok(Zeroizing::new(text.trim().to_string()))
        }
        (None, true) => {
            if std::io::stdin().is_terminal() {
                return Err(
                    "--secret-stdin requires piped input; refusing interactive terminal"
                        .to_string(),
                );
            }
            let mut buf = Zeroizing::new(String::new());
            std::io::stdin()
                .lock()
                .take((MAX_SECRET_INPUT_BYTES + 1) as u64)
                .read_to_string(&mut buf)
                .map_err(|e| format!("stdin: {e}"))?;
            if buf.len() > MAX_SECRET_INPUT_BYTES {
                return Err("stdin secret exceeds maximum allowed length".to_string());
            }
            Ok(Zeroizing::new(buf.trim().to_string()))
        }
    }
}

fn cmd_proof_pool(args: &[String]) -> Res<()> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err(PROOF_POOL_USAGE.to_string());
    };
    if sub == "--help" || sub == "-h" {
        return Err(PROOF_POOL_USAGE.to_string());
    }
    let rest = &args[1..];
    match sub {
        "status" => {
            let (pos, flags) =
                parse_subcommand_flags(rest, &["pool-dir"], &[], PROOF_POOL_USAGE)?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let pool_dir = PathBuf::from(flag_one(&flags, "pool-dir")?);
            let status = pool_status(&pool_dir).map_err(|e| e.to_string())?;
            print_json(&status)
        }
        "add" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &[
                    "pool-dir",
                    "variant",
                    "sha256",
                    "addr",
                    "receipt-file",
                    "receipt-hex-file",
                    "secret-file",
                ],
                &["secret-stdin"],
                PROOF_POOL_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let pool_dir = PathBuf::from(flag_one(&flags, "pool-dir")?);
            let variant = parse_variant(flag_one(&flags, "variant")?)?;
            let sha256_hex = flag_one(&flags, "sha256")?;
            let addr_hex = parse_addr_hex_or_bech32(flag_one(&flags, "addr")?)?;
            let secret_hex = read_secret_input(&flags)?;
            let receipt_hex = match (
                flag_opt(&flags, "receipt-file"),
                flag_opt(&flags, "receipt-hex-file"),
            ) {
                (Some(_), Some(_)) | (None, None) => {
                    return Err(
                        "give exactly one of --receipt-file BINFILE or --receipt-hex-file HEXFILE"
                            .to_string(),
                    );
                }
                (Some(path), None) => {
                    let bytes = read_file_bounded(Path::new(path), MAX_EQUIV_RECEIPT_BYTES)?;
                    hex::encode(bytes)
                }
                (None, Some(path)) => {
                    let bytes =
                        read_file_bounded(Path::new(path), MAX_EQUIV_RECEIPT_BYTES * 2 + 64)?;
                    String::from_utf8(bytes)
                        .map_err(|_| format!("{path}: receipt hex file is not valid UTF-8"))?
                }
            };
            let input =
                PoolInsertInput::new(variant, secret_hex.as_str(), sha256_hex, addr_hex, receipt_hex);
            let entry = insert_entry(&pool_dir, &input).map_err(|e| e.to_string())?;
            // Public metadata only; secret is never printed.
            print_json(&entry)
        }
        "pop-check" => {
            let (pos, flags) = parse_subcommand_flags(
                rest,
                &["pool-dir", "variant", "swap-tag", "out-secret-file"],
                &[],
                PROOF_POOL_USAGE,
            )?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let pool_dir = PathBuf::from(flag_one(&flags, "pool-dir")?);
            let variant = parse_variant(flag_one(&flags, "variant")?)?;
            match (
                flag_opt(&flags, "swap-tag"),
                flag_opt(&flags, "out-secret-file"),
            ) {
                (None, None) => {
                    // Read-only consistency check of next available entry; does NOT burn or print secret.
                    let entry = peek_check(&pool_dir, variant).map_err(|e| e.to_string())?;
                    print_json(&serde_json::json!({
                        "mode": "check_only",
                        "verified": true,
                        "entry": entry,
                    }))
                }
                (Some(tag), Some(out_file)) => {
                    let out_path = PathBuf::from(out_file);
                    if out_path.exists() {
                        return Err(format!(
                            "{} already exists; refusing to overwrite or burn pool entry",
                            out_path.display()
                        ));
                    }
                    if let Some(parent) = out_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                        if !parent.is_dir() {
                            return Err(format!(
                                "parent directory {} does not exist; refusing to burn pool entry",
                                parent.display()
                            ));
                        }
                    }
                    let popped = pop_next(&pool_dir, variant, tag).map_err(|e| e.to_string())?;
                    popped
                        .write_to_0600_file(&out_path)
                        .map_err(|e| e.to_string())?;
                    // Print ONLY public summary — never raw secret_hex on stdout!
                    print_json(&serde_json::json!({
                        "mode": "popped",
                        "out_secret_file": out_path.display().to_string(),
                        "summary": popped.public_summary(),
                    }))
                }
                _ => Err(
                    "--swap-tag and --out-secret-file must be supplied together to consume an entry (secrets are never printed to stdout)"
                        .to_string(),
                ),
            }
        }
        "prune" => {
            let (pos, flags) =
                parse_subcommand_flags(rest, &["pool-dir"], &[], PROOF_POOL_USAGE)?;
            if !pos.is_empty() {
                return Err(format!("unexpected positional argument {:?}", pos[0]));
            }
            let pool_dir = PathBuf::from(flag_one(&flags, "pool-dir")?);
            let report = prune_consumed(&pool_dir).map_err(|e| e.to_string())?;
            print_json(&report)
        }
        _ => Err(format!("unknown proof-pool subcommand {sub:?}\n{PROOF_POOL_USAGE}")),
    }
}

// ---------------------------------------------------------------- noid-mempool-diag

fn cmd_mempool_diag(args: &[String]) -> Res<()> {
    let (pos, flags) = parse_subcommand_flags(
        args,
        &["txid", "url", "curl-path", "timeout"],
        &[],
        MEMPOOL_DIAG_USAGE,
    )?;
    if !pos.is_empty() {
        return Err(format!(
            "unexpected positional argument {:?}\n{MEMPOOL_DIAG_USAGE}",
            pos[0]
        ));
    }
    let txid = flag_one(&flags, "txid")?;
    let url = flag_opt(&flags, "url").unwrap_or(DEFAULT_NOIDIUM_MEMPOOL_URL);
    let curl_path = flag_opt(&flags, "curl-path");
    let timeout = match flag_opt(&flags, "timeout") {
        Some(v) => {
            let secs = v
                .parse::<u64>()
                .ok()
                .filter(|s| (1..=60).contains(s))
                .ok_or_else(|| format!("--timeout: expected 1..=60 seconds, got {v}"))?;
            Duration::from_secs(secs)
        }
        None => DEFAULT_DIAG_TIMEOUT,
    };
    let api_key = std::env::var(NOIDIUM_API_KEY_ENV)
        .ok()
        .map(Zeroizing::new);
    let report = fetch_noidium_contract_mempool(
        url,
        txid,
        api_key.as_deref().map(String::as_str),
        curl_path,
        timeout,
    )
    .map_err(|e| e.to_string())?;
    print_json(&report)
}
