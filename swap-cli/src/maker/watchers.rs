//! Live dual-RPC counterparty chain health watchers (`ETH` and `SOL`) for `swap-cli maker`.
//!
//! Both watchers fail closed on:
//! - Wrong chain ID (ETH) or wrong/overridden genesis hash (SOL),
//! - Missing or failing second independent RPC (whenever `require_dual || chain.is_mainnet()` OR
//!   any configured second RPC returns an error),
//! - Block/slot skew exceeding pinned consensus limits (`64` finalized blocks on ETH, `50` finalized slots on SOL),
//! - Fork hash divergence at the common finalized height on ETH (`eth_getBlockByNumber [min(h1, h2)]`),
//! - Stale or future-dated finalized block timestamps (`> eth_finality_s + 600s` lag / `> +60s` future
//!   on ETH, i.e. `1_740s` on PoS Mainnet/Sepolia and `600s` on Rehearsal; `> 300s` lag / `> +60s` future on SOL),
//! - Unpinned, empty, mismatched, or mutable HTLC bytecode/programs (ETH Mainnet strictly pinned to
//!   `PINNED_ETH_MAINNET_HTLC_ADDR` + `HTLC_POSEIDON_V2_CODE_HASH`; ETH Sepolia defaults to
//!   `DEFAULT_ETH_SEPOLIA_HTLC_ADDR` + `HTLC_CODE_HASH`/`HTLC_POSEIDON_V2_CODE_HASH`;
//!   SOL BPF Loader Upgradeable immutability + `SOL_MAINNET.pinned_program_id`).
//!
//! Every emitted issue string is scrubbed against `raw_urls` via [`scrub_sensitive_urls`] so
//! RPC paths, API keys, and query parameters never leak into stdout, stderr, or persisted state.

use serde_json::{json, Value};
use sol_htlc::constants::NATIVE_SOL_MINT;

use crate::engine::{MAX_ETH_FINALIZED_DIFF, MAX_ETH_HEAD_LAG_S};
use crate::params::{HTLC_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH};
use crate::parano1d_ext::normalize_fixed_hex;
use crate::sol_params::{is_reserved_program_id, MAINNET_GENESIS_HASH, SOL_MAINNET};
use crate::solkey::{parse_pubkey_strict, pubkey_b58};
use crate::watch::eth::keccak256;
use crate::watch::sol::{poll_sol_dual_with_now, SolWatchQuery};
use crate::watch::JsonRpc;

use super::cli::scrub_sensitive_urls;
use super::config::MakerChain;
use super::daemon::ChainHealth;
use super::MAX_FUTURE_PRICE_SKEW_SECS;

/// Maximum allowed Solana finalized `blockTime` lag behind local wall clock (seconds).
pub const MAX_SOL_BLOCK_TIME_LAG_S: u64 = 300;

/// Maximum permitted `eth_getCode` response byte length (`256 KiB`).
const MAX_ETH_BYTECODE_BYTES: usize = 256 * 1024;

/// Pinned Ethereum Mainnet `HTLCPoseidonV2` deployment address (`--eth-htlc-addr` cannot override it).
pub const PINNED_ETH_MAINNET_HTLC_ADDR: Option<&str> =
    Some("0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70");

/// Default Ethereum Sepolia HTLC contract address used when `--eth-htlc-addr` is omitted
/// so Sepolia never skips `eth_getCode` verification.
pub const DEFAULT_ETH_SEPOLIA_HTLC_ADDR: &str = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";

/// Normalize and validate an Ethereum 20-byte contract address (`0x` + 40 hex chars, non-zero).
pub fn normalize_eth_address(label: &str, raw: &str) -> Result<String, String> {
    let norm = normalize_fixed_hex(label, raw, 20)?;
    if norm.bytes().all(|b| b == b'0') {
        return Err(format!("{label}: all-zero Ethereum address is refused"));
    }
    Ok(format!("0x{norm}"))
}

/// Returns `true` if `code_hash` equals one of the compiled, audited Ethereum HTLC runtime code hashes.
pub fn is_pinned_eth_htlc_code_hash(code_hash: &[u8; 32]) -> bool {
    *code_hash == HTLC_CODE_HASH || *code_hash == HTLC_POSEIDON_V2_CODE_HASH
}

/// Chain-specific Ethereum HTLC bytecode pin check:
/// - `EthMainnet`: strictly requires [`HTLC_POSEIDON_V2_CODE_HASH`].
/// - `EthSepolia` / `EthRehearsal`: accepts [`HTLC_CODE_HASH`] or [`HTLC_POSEIDON_V2_CODE_HASH`].
pub fn is_pinned_eth_htlc_code_hash_for_chain(chain: MakerChain, code_hash: &[u8; 32]) -> bool {
    match chain {
        MakerChain::EthMainnet => *code_hash == HTLC_POSEIDON_V2_CODE_HASH,
        MakerChain::EthSepolia | MakerChain::EthRehearsal => {
            *code_hash == HTLC_CODE_HASH || *code_hash == HTLC_POSEIDON_V2_CODE_HASH
        }
        _ => false,
    }
}

fn parse_eth_hex_u64(label: &str, val: &Value) -> Result<u64, String> {
    let text = val
        .as_str()
        .ok_or_else(|| format!("{label}: expected 0x-hex string"))?
        .trim();
    let hex_part = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .ok_or_else(|| format!("{label}: missing 0x prefix in {text:?}"))?;
    if hex_part.is_empty() || hex_part.len() > 16 || !hex_part.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(format!("{label}: invalid u64 hex quantity {text:?}"));
    }
    u64::from_str_radix(hex_part, 16)
        .map_err(|e| format!("{label}: hex u64 overflow/parse error: {e}"))
}

fn parse_eth_block(label: &str, val: &Value) -> Result<(u64, String, u64), String> {
    let obj = val
        .as_object()
        .ok_or_else(|| format!("{label}: eth_getBlockByNumber returned null or non-object"))?;
    let number = parse_eth_hex_u64(
        &format!("{label}.number"),
        obj.get("number").unwrap_or(&Value::Null),
    )?;
    let raw_hash = obj
        .get("hash")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{label}.hash: missing 32-byte block hash"))?;
    let hash = normalize_fixed_hex(&format!("{label}.hash"), raw_hash, 32)?;
    let timestamp = parse_eth_hex_u64(
        &format!("{label}.timestamp"),
        obj.get("timestamp").unwrap_or(&Value::Null),
    )?;
    if timestamp == 0 {
        return Err(format!("{label}.timestamp: block timestamp must be > 0"));
    }
    Ok((number, hash, timestamp))
}

fn fetch_eth_code_hash(
    rpc: &dyn JsonRpc,
    addr: &str,
    tag: &str,
    label: &str,
    url_refs: &[&str],
) -> Result<(bool, [u8; 32]), String> {
    let val = rpc
        .call("eth_getCode", json!([addr, tag]))
        .map_err(|e| scrub_sensitive_urls(&format!("{label} eth_getCode failed: {e}"), url_refs))?;
    let text = val
        .as_str()
        .ok_or_else(|| format!("{label} eth_getCode: expected 0x-hex string"))?
        .trim();
    let hex_part = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .ok_or_else(|| format!("{label} eth_getCode: missing 0x prefix"))?;
    if hex_part.len() % 2 != 0 {
        return Err(format!(
            "{label} eth_getCode: odd hex length ({})",
            hex_part.len()
        ));
    }
    if hex_part.len() / 2 > MAX_ETH_BYTECODE_BYTES {
        return Err(format!(
            "{label} eth_getCode: bytecode exceeds maximum {MAX_ETH_BYTECODE_BYTES} bytes"
        ));
    }
    if !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("{label} eth_getCode: non-hex characters"));
    }
    if hex_part.is_empty() {
        return Ok((true, [0u8; 32]));
    }
    let bytes =
        hex::decode(hex_part).map_err(|e| format!("{label} eth_getCode: hex decode failed: {e}"))?;
    Ok((false, keccak256(&bytes)))
}

struct EthNodeHealthSnapshot {
    chain_id: u64,
    block_number: u64,
    block_hash: String,
    block_time: u64,
    code_checked: Option<(bool, [u8; 32])>,
}

fn poll_eth_node(
    rpc: &dyn JsonRpc,
    chain: MakerChain,
    htlc_addr: Option<&str>,
    label: &str,
    url_refs: &[&str],
) -> Result<EthNodeHealthSnapshot, String> {
    let cid_val = rpc
        .call("eth_chainId", json!([]))
        .map_err(|e| scrub_sensitive_urls(&format!("{label} eth_chainId failed: {e}"), url_refs))?;
    let chain_id = parse_eth_hex_u64(&format!("{label}.eth_chainId"), &cid_val)?;

    // Strictly query `"finalized"` on Mainnet and Sepolia; fall back to `"latest"` ONLY on Rehearsal.
    let (used_tag, block_val) = match rpc.call("eth_getBlockByNumber", json!(["finalized", false]))
    {
        Ok(v) if !v.is_null() => ("finalized", v),
        Ok(_) if chain == MakerChain::EthRehearsal => {
            let v = rpc
                .call("eth_getBlockByNumber", json!(["latest", false]))
                .map_err(|e| {
                    scrub_sensitive_urls(
                        &format!("{label} eth_getBlockByNumber(latest) failed: {e}"),
                        url_refs,
                    )
                })?;
            ("latest", v)
        }
        Err(_) if chain == MakerChain::EthRehearsal => {
            let v = rpc
                .call("eth_getBlockByNumber", json!(["latest", false]))
                .map_err(|e| {
                    scrub_sensitive_urls(
                        &format!("{label} eth_getBlockByNumber(latest) failed: {e}"),
                        url_refs,
                    )
                })?;
            ("latest", v)
        }
        Ok(_) => {
            return Err(format!(
                "{label} eth_getBlockByNumber(finalized) returned null (fallback to latest is forbidden on {chain})"
            ));
        }
        Err(e) => {
            return Err(scrub_sensitive_urls(
                &format!("{label} eth_getBlockByNumber(finalized) failed: {e}"),
                url_refs,
            ));
        }
    };

    let (block_number, block_hash, block_time) =
        parse_eth_block(&format!("{label}.{used_tag}"), &block_val)?;

    let code_checked = match htlc_addr {
        Some(addr) => Some(fetch_eth_code_hash(rpc, addr, used_tag, label, url_refs)?),
        None => None,
    };

    Ok(EthNodeHealthSnapshot {
        chain_id,
        block_number,
        block_hash,
        block_time,
        code_checked,
    })
}

fn fetch_eth_block_hash_at(
    rpc: &dyn JsonRpc,
    block_number: u64,
    label: &str,
    url_refs: &[&str],
) -> Result<String, String> {
    let tag = format!("0x{block_number:x}");
    let val = rpc
        .call("eth_getBlockByNumber", json!([tag, false]))
        .map_err(|e| {
            scrub_sensitive_urls(
                &format!("{label} eth_getBlockByNumber({block_number}) failed: {e}"),
                url_refs,
            )
        })?;
    let (got_num, hash, _) = parse_eth_block(&format!("{label}.block({block_number})"), &val)?;
    if got_num != block_number {
        return Err(format!(
            "{label} eth_getBlockByNumber({block_number}) returned mismatched block number {got_num}"
        ));
    }
    Ok(hash)
}

/// Poll primary (and optional independent second) Ethereum JSON-RPC endpoint(s) and produce a
/// fail-closed [`ChainHealth`] attestation.
pub fn poll_eth_chain_health(
    chain: MakerChain,
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    expected_htlc_addr: Option<&str>,
    now_unix: u64,
    require_dual: bool,
    raw_urls: &[String],
) -> ChainHealth {
    let url_refs: Vec<&str> = raw_urls.iter().map(String::as_str).collect();
    let scrub = |msg: String| scrub_sensitive_urls(&msg, &url_refs);

    let Some(eth_profile) = chain.eth_profile() else {
        return ChainHealth {
            chain,
            dual_rpc_ok: false,
            program_immutable_ok: false,
            issues: vec![format!(
                "poll_eth_chain_health called with non-Ethereum chain {chain}"
            )],
        };
    };

    let gates = eth_profile.gates();
    let expected_chain_ids = gates.eth_chain_ids.unwrap_or(&[]);
    let mut dual_issues: Vec<String> = Vec::new();
    let mut immut_issues: Vec<String> = Vec::new();

    // Resolve and validate HTLC contract address:
    // - EthMainnet: strictly pinned to PINNED_ETH_MAINNET_HTLC_ADDR (overrides refused).
    // - EthSepolia: defaults to DEFAULT_ETH_SEPOLIA_HTLC_ADDR when omitted (never skips eth_getCode).
    // - EthRehearsal: uses caller-provided expected_htlc_addr if given.
    let effective_htlc_addr = match (chain, PINNED_ETH_MAINNET_HTLC_ADDR, expected_htlc_addr) {
        (MakerChain::EthMainnet, Some(pinned), Some(given)) => {
            match (
                normalize_eth_address("pinned_eth_mainnet_htlc_addr", pinned),
                normalize_eth_address("eth_htlc_addr", given),
            ) {
                (Ok(p), Ok(g)) if p == g => Some(p),
                (Ok(p), Ok(g)) => {
                    dual_issues.push(format!(
                        "--eth-htlc-addr {g} cannot override pinned eth-mainnet HTLC address {p}"
                    ));
                    None
                }
                (_, Err(e)) | (Err(e), _) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (MakerChain::EthMainnet, Some(pinned), None) => {
            match normalize_eth_address("pinned_eth_mainnet_htlc_addr", pinned) {
                Ok(p) => Some(p),
                Err(e) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (MakerChain::EthMainnet, None, None) => {
            immut_issues.push(
                "eth-mainnet requires an HTLC contract address to verify pinned bytecode hash"
                    .to_string(),
            );
            None
        }
        (MakerChain::EthSepolia, _, None) => {
            match normalize_eth_address("default_eth_sepolia_htlc_addr", DEFAULT_ETH_SEPOLIA_HTLC_ADDR)
            {
                Ok(d) => Some(d),
                Err(e) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (_, _, Some(given)) => match normalize_eth_address("eth_htlc_addr", given) {
            Ok(g) => Some(g),
            Err(e) => {
                dual_issues.push(e);
                None
            }
        },
        (_, _, None) => None,
    };

    let s1 = match poll_eth_node(
        primary,
        chain,
        effective_htlc_addr.as_deref(),
        "eth_primary",
        &url_refs,
    ) {
        Ok(snap) => snap,
        Err(e) => {
            dual_issues.push(scrub(e));
            return ChainHealth {
                chain,
                dual_rpc_ok: false,
                program_immutable_ok: false,
                issues: dual_issues.into_iter().chain(immut_issues).collect(),
            };
        }
    };

    if !expected_chain_ids.contains(&s1.chain_id) {
        dual_issues.push(format!(
            "eth_primary chain_id mismatch for {chain}: got {}, expected {expected_chain_ids:?}",
            s1.chain_id
        ));
    }

    let s2 = match second {
        Some(rpc2) => match poll_eth_node(
            rpc2,
            chain,
            effective_htlc_addr.as_deref(),
            "eth_second",
            &url_refs,
        ) {
            Ok(snap) => {
                if !expected_chain_ids.contains(&snap.chain_id) {
                    dual_issues.push(format!(
                        "eth_second chain_id mismatch for {chain}: got {}, expected {expected_chain_ids:?}",
                        snap.chain_id
                    ));
                }
                if snap.chain_id != s1.chain_id {
                    dual_issues.push(format!(
                        "dual-RPC Ethereum chain_id disagreement: primary={} vs second={}",
                        s1.chain_id, snap.chain_id
                    ));
                }
                Some(snap)
            }
            Err(e) => {
                dual_issues.push(scrub(e));
                None
            }
        },
        None => {
            if require_dual || chain.is_mainnet() {
                dual_issues.push(format!(
                    "{chain} requires a second independent Ethereum RPC for dual-RPC F5 consensus"
                ));
            }
            None
        }
    };

    // Dual-RPC finalized block skew + common-height fork hash verification.
    if let (Some(rpc2), Some(snap2)) = (second, &s2) {
        let diff = s1.block_number.abs_diff(snap2.block_number);
        if diff > MAX_ETH_FINALIZED_DIFF {
            dual_issues.push(format!(
                "dual-RPC Ethereum finalized block skew {diff} exceeds max {MAX_ETH_FINALIZED_DIFF} (primary={}, second={})",
                s1.block_number, snap2.block_number
            ));
        } else if s1.block_number == snap2.block_number {
            if !s1.block_hash.eq_ignore_ascii_case(&snap2.block_hash) {
                dual_issues.push(format!(
                    "dual-RPC Ethereum fork detected at block {}: primary={} vs second={}",
                    s1.block_number, s1.block_hash, snap2.block_hash
                ));
            }
        } else {
            let common_h = s1.block_number.min(snap2.block_number);
            let h1 = fetch_eth_block_hash_at(primary, common_h, "eth_primary", &url_refs);
            let h2 = fetch_eth_block_hash_at(rpc2, common_h, "eth_second", &url_refs);
            match (h1, h2) {
                (Ok(c1), Ok(c2)) => {
                    if !c1.eq_ignore_ascii_case(&c2) {
                        dual_issues.push(format!(
                            "dual-RPC Ethereum fork detected at common block {common_h}: primary={c1} vs second={c2}"
                        ));
                    }
                    let expected_short = if s1.block_number == common_h {
                        &s1.block_hash
                    } else {
                        &snap2.block_hash
                    };
                    if !c1.eq_ignore_ascii_case(expected_short) {
                        dual_issues.push(format!(
                            "Ethereum block hash at common height {common_h} ({c1}) does not match node finalized hash ({expected_short})"
                        ));
                    }
                }
                (Err(e1), Err(e2)) => {
                    dual_issues.push(scrub(format!(
                        "cannot verify Ethereum common block {common_h}: {e1}; {e2}"
                    )));
                }
                (Err(e), Ok(_)) | (Ok(_), Err(e)) => {
                    dual_issues.push(scrub(format!(
                        "cannot verify Ethereum common block {common_h}: {e}"
                    )));
                }
            }
        }
    }

    // Wall-clock freshness bounds accounting for real PoS finality lag (`eth_finality_s + 600s`:
    // 1,740s on Mainnet/Sepolia, 600s on Rehearsal) and future skew (`<= +60s`).
    let max_eth_lag_s = gates.eth_finality_s.saturating_add(MAX_ETH_HEAD_LAG_S);
    let min_ts = match &s2 {
        Some(snap2) => s1.block_time.min(snap2.block_time),
        None => s1.block_time,
    };
    let max_ts = match &s2 {
        Some(snap2) => s1.block_time.max(snap2.block_time),
        None => s1.block_time,
    };
    let lag = now_unix.saturating_sub(min_ts);
    if lag > max_eth_lag_s {
        dual_issues.push(format!(
            "stale Ethereum finalized block timestamp: lag {lag}s exceeds max {max_eth_lag_s}s (block_time={min_ts}, now={now_unix})"
        ));
    }
    if max_ts > now_unix.saturating_add(MAX_FUTURE_PRICE_SKEW_SECS) {
        dual_issues.push(format!(
            "future Ethereum finalized block timestamp: block_time={max_ts} > now={now_unix} + {MAX_FUTURE_PRICE_SKEW_SECS}"
        ));
    }

    // Pinned HTLC bytecode hash check on BOTH nodes.
    let mut program_immutable_ok = false;
    if effective_htlc_addr.is_some() {
        let expected_hash_desc = if chain == MakerChain::EthMainnet {
            format!(
                "pinned HTLC_POSEIDON_V2_CODE_HASH (0x{})",
                hex::encode(HTLC_POSEIDON_V2_CODE_HASH)
            )
        } else {
            format!(
                "pinned HTLC_CODE_HASH (0x{}) or HTLC_POSEIDON_V2_CODE_HASH (0x{})",
                hex::encode(HTLC_CODE_HASH),
                hex::encode(HTLC_POSEIDON_V2_CODE_HASH)
            )
        };
        let mut code_ok = true;
        match s1.code_checked {
            Some((true, _)) => {
                code_ok = false;
                let msg = "eth_primary eth_getCode returned empty bytecode (0x) for HTLC contract"
                    .to_string();
                dual_issues.push(msg.clone());
                immut_issues.push(msg);
            }
            Some((false, h1)) => {
                if !is_pinned_eth_htlc_code_hash_for_chain(chain, &h1) {
                    code_ok = false;
                    let msg = format!(
                        "eth_primary HTLC bytecode keccak256 0x{} does not match {expected_hash_desc}",
                        hex::encode(h1)
                    );
                    dual_issues.push(msg.clone());
                    immut_issues.push(msg);
                }
                if let Some(snap2) = &s2 {
                    match snap2.code_checked {
                        Some((true, _)) => {
                            code_ok = false;
                            let msg = "eth_second eth_getCode returned empty bytecode (0x) for HTLC contract".to_string();
                            dual_issues.push(msg.clone());
                            immut_issues.push(msg);
                        }
                        Some((false, h2)) => {
                            if !is_pinned_eth_htlc_code_hash_for_chain(chain, &h2) {
                                code_ok = false;
                                let msg = format!(
                                    "eth_second HTLC bytecode keccak256 0x{} does not match {expected_hash_desc}",
                                    hex::encode(h2)
                                );
                                dual_issues.push(msg.clone());
                                immut_issues.push(msg);
                            }
                            if h1 != h2 {
                                code_ok = false;
                                let msg = format!(
                                    "dual-RPC Ethereum HTLC bytecode hash disagreement: primary=0x{} vs second=0x{}",
                                    hex::encode(h1),
                                    hex::encode(h2)
                                );
                                dual_issues.push(msg.clone());
                                immut_issues.push(msg);
                            }
                        }
                        None => {
                            code_ok = false;
                            dual_issues.push("eth_second HTLC bytecode check missing".to_string());
                        }
                    }
                } else if require_dual || chain.is_mainnet() || second.is_some() {
                    // Never grant single-node program_immutable_ok if dual is required OR a
                    // configured second RPC failed.
                    code_ok = false;
                }
            }
            None => {
                code_ok = false;
                dual_issues.push("eth_primary HTLC bytecode check missing".to_string());
            }
        }
        program_immutable_ok = code_ok;
    }

    let dual_rpc_ok = dual_issues.is_empty();
    let mut issues: Vec<String> = Vec::with_capacity(dual_issues.len() + immut_issues.len());
    for msg in dual_issues.into_iter().chain(immut_issues) {
        let clean = scrub(msg);
        if !issues.contains(&clean) {
            issues.push(clean);
        }
    }

    ChainHealth {
        chain,
        dual_rpc_ok,
        program_immutable_ok,
        issues,
    }
}

/// Poll primary (and optional independent second) Solana JSON-RPC endpoint(s) using
/// [`crate::watch::sol::poll_sol_dual_with_now`] and [`crate::watch::sol::SolObservation::dual_node_issues_with_genesis`],
/// returning a fail-closed [`ChainHealth`] attestation.
#[allow(clippy::too_many_arguments)]
pub fn poll_sol_chain_health(
    chain: MakerChain,
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    program_id_b58: &str,
    expected_genesis_override: Option<&str>,
    now_unix: u64,
    require_dual: bool,
    raw_urls: &[String],
) -> ChainHealth {
    let url_refs: Vec<&str> = raw_urls.iter().map(String::as_str).collect();
    let scrub = |msg: String| scrub_sensitive_urls(&msg, &url_refs);

    let Some(sol_profile) = chain.sol_profile() else {
        return ChainHealth {
            chain,
            dual_rpc_ok: false,
            program_immutable_ok: false,
            issues: vec![format!(
                "poll_sol_chain_health called with non-Solana chain {chain}"
            )],
        };
    };
    let gates = sol_profile.gates();

    let mut dual_issues: Vec<String> = Vec::new();
    let mut immut_issues: Vec<String> = Vec::new();

    // Strict genesis override checks (forbid on Mainnet; forbid MAINNET_GENESIS_HASH on non-Mainnet).
    if let Some(gen_ov) = expected_genesis_override {
        if chain == MakerChain::SolMainnet {
            dual_issues.push(
                "--sol-genesis-hash is forbidden on sol-mainnet: Mainnet genesis hash is strictly pinned"
                    .to_string(),
            );
        } else if gen_ov == MAINNET_GENESIS_HASH {
            dual_issues.push(
                "--sol-genesis-hash cannot be set to MAINNET_GENESIS_HASH on non-mainnet Solana chains"
                    .to_string(),
            );
        } else if parse_pubkey_strict(gen_ov).is_err() {
            dual_issues.push(format!(
                "--sol-genesis-hash: invalid canonical Base58 genesis hash {gen_ov:?}"
            ));
        }
    }

    // Parse & validate HTLC program ID (refuse reserved system/token/mint IDs; enforce Mainnet pin).
    let program_id = match parse_pubkey_strict(program_id_b58) {
        Ok(pk) => {
            if is_reserved_program_id(&pk) {
                dual_issues.push(format!(
                    "refusing reserved Solana system/token/mint pubkey as HTLC program ID: {program_id_b58}"
                ));
                return ChainHealth {
                    chain,
                    dual_rpc_ok: false,
                    program_immutable_ok: false,
                    issues: dual_issues.into_iter().map(scrub).collect(),
                };
            }
            pk
        }
        Err(e) => {
            dual_issues.push(format!(
                "invalid Solana HTLC program ID {program_id_b58:?}: {e}"
            ));
            return ChainHealth {
                chain,
                dual_rpc_ok: false,
                program_immutable_ok: false,
                issues: dual_issues.into_iter().map(scrub).collect(),
            };
        }
    };

    let mut mainnet_pin_ok = true;
    if chain == MakerChain::SolMainnet {
        match SOL_MAINNET.pinned_program_id {
            None => {
                mainnet_pin_ok = false;
                dual_issues.push(
                    "sol-mainnet is FAIL-CLOSED: SOL_MAINNET.pinned_program_id is None (program not pinned)"
                        .to_string(),
                );
            }
            Some(pinned) if pinned != program_id => {
                mainnet_pin_ok = false;
                dual_issues.push(format!(
                    "Solana HTLC program ID {} does not match pinned SOL_MAINNET program ID {}",
                    pubkey_b58(&program_id),
                    pubkey_b58(&pinned)
                ));
            }
            Some(_) => {}
        }
    }

    // Construct a minimal read-only SolWatchQuery targeting cluster genesis, finalized slot/blockTime,
    // and upgradeable-loader program immutability (no swap lock PDA required).
    let query = SolWatchQuery {
        program_id,
        mint: NATIVE_SOL_MINT,
        receiver: program_id,
        expected_lock_id: None,
        escrow_pda: None,
        vault_pda: None,
        receiver_ta: None,
        sender_ta: None,
    };

    let single_node_ok = !require_dual && !chain.is_mainnet();
    let obs = match poll_sol_dual_with_now(primary, second, &query, || now_unix, single_node_ok) {
        Ok(o) => o,
        Err(e) => {
            dual_issues.push(scrub(format!("Solana dual-RPC poll failed: {e}")));
            return ChainHealth {
                chain,
                dual_rpc_ok: false,
                program_immutable_ok: false,
                issues: dual_issues,
            };
        }
    };

    for issue in obs.dual_node_issues_with_genesis(gates, expected_genesis_override) {
        dual_issues.push(scrub(issue));
    }

    // [HIGH-4]: ALWAYS surface a failing configured second (or primary) RPC regardless of chain/require_dual.
    if let Some(err) = &obs.second_error {
        let clean = scrub(format!("second Solana RPC failed: {err}"));
        if !dual_issues.contains(&clean) {
            dual_issues.push(clean);
        }
    }

    // Explicitly enforce require_dual even on SolRehearsal where gates.requires_second_node == false.
    if (require_dual || chain.is_mainnet()) && obs.second.is_none() {
        let clean = scrub(format!(
            "{chain} requires a second independent Solana RPC for dual-RPC F5 consensus"
        ));
        if !dual_issues.contains(&clean) {
            dual_issues.push(clean);
        }
    }

    // Solana finalized blockTime wall-clock freshness (`<= 300s` lag, `<= +60s` future).
    let min_bt = obs.consensus_min_block_time();
    let max_bt = obs.consensus_max_block_time();
    if min_bt <= 0 || max_bt <= 0 {
        dual_issues.push(format!(
            "invalid non-positive Solana finalized blockTime (min={min_bt}, max={max_bt})"
        ));
    } else {
        let min_u64 = min_bt as u64;
        let max_u64 = max_bt as u64;
        let lag = now_unix.saturating_sub(min_u64);
        if lag > MAX_SOL_BLOCK_TIME_LAG_S {
            dual_issues.push(format!(
                "stale Solana finalized blockTime: lag {lag}s exceeds max {MAX_SOL_BLOCK_TIME_LAG_S}s (blockTime={min_u64}, now={now_unix})"
            ));
        }
        if max_u64 > now_unix.saturating_add(MAX_FUTURE_PRICE_SKEW_SECS) {
            dual_issues.push(format!(
                "future Solana finalized blockTime: blockTime={max_u64} > now={now_unix} + {MAX_FUTURE_PRICE_SKEW_SECS}"
            ));
        }
    }

    // [HIGH-4]: Single-node program_immutable_ok requires BOTH obs.single_node_ok AND obs.second_error.is_none().
    let program_immutable_ok = mainnet_pin_ok
        && obs.primary.program_status.immutable
        && match &obs.second {
            Some(s) => s.program_status.immutable,
            None => obs.single_node_ok && obs.second_error.is_none(),
        };
    if !program_immutable_ok {
        immut_issues.push(format!(
            "Solana HTLC program {} is mutable, unpinned, or missing dual-RPC confirmation on {chain}",
            pubkey_b58(&program_id)
        ));
    }

    let dual_rpc_ok = dual_issues.is_empty();
    let mut issues: Vec<String> = Vec::with_capacity(dual_issues.len() + immut_issues.len());
    for msg in dual_issues.into_iter().chain(immut_issues) {
        let clean = scrub(msg);
        if !issues.contains(&clean) {
            issues.push(clean);
        }
    }

    ChainHealth {
        chain,
        dual_rpc_ok,
        program_immutable_ok,
        issues,
    }
}
