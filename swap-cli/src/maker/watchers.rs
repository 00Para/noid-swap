//! Live dual-RPC / dual-explorer counterparty chain health watchers (`ETH`, `SOL`, and `BTC`) for `swap-cli maker`.
//!
//! All watchers fail closed on:
//! - Wrong chain ID (ETH), wrong/overridden genesis hash (SOL), or wrong block-0 genesis hash (BTC),
//! - Missing or failing second independent RPC/explorer (whenever `require_dual || chain.is_mainnet()` OR
//!   any configured second endpoint returns an error),
//! - Block/slot skew exceeding pinned consensus limits (`64` finalized blocks on ETH, `50` finalized slots on SOL,
//!   `BTC_SIGNET.max_tip_skew = 2` blocks on BTC),
//! - Fork hash divergence at the common height (`min(h1, h2)` on ETH and BTC),
//! - Stale or future-dated block timestamps (`> eth_finality_s + 600s` lag / `> +60s` future
//!   on ETH, i.e. `1_740s` on PoS Mainnet/Sepolia and `600s` on Rehearsal; `> 300s` lag / `> +60s` future on SOL;
//!   `> BTC_SIGNET.max_tip_age_s = 3_600s` lag / `> +7_200s` future on BTC),
//! - Unpinned, empty, mismatched, or mutable HTLC bytecode/programs (ETH Mainnet strictly pinned to
//!   `PINNED_ETH_MAINNET_HTLC_ADDR` + `HTLC_POSEIDON_V2_CODE_HASH` for native ETH and
//!   `PINNED_ETH_MAINNET_ERC20_HTLC_ADDR` + `HTLC_POSEIDON_ERC20_CODE_HASH` for `v0.3.0` ERC-20
//!   `USDT`/`USDC`; ETH Sepolia defaults to `DEFAULT_ETH_SEPOLIA_HTLC_ADDR` and
//!   `DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR`; SOL BPF Loader Upgradeable immutability +
//!   `SOL_MAINNET.pinned_program_id`; BTC `BTC_MAINNET_ENABLED` gate, `/signet/` Signet URL guard, and mainnet non-mainnet path refusal).
//!
//! Every emitted issue string is scrubbed against `raw_urls` via [`scrub_sensitive_urls`] so
//! RPC/explorer paths, API keys, and query parameters never leak into stdout, stderr, or persisted state.

use serde_json::{json, Value};
use sol_htlc::constants::NATIVE_SOL_MINT;

use crate::btc_params::{ensure_profile_enabled, BTC_MAINNET_ENABLED};
use crate::engine::MAX_ETH_HEAD_LAG_S;
use crate::params::{
    pinned_htlc_address_str, EthAsset, HTLC_CODE_HASH, HTLC_POSEIDON_ERC20_CODE_HASH,
    HTLC_POSEIDON_ERC20_V2_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH,
};
use crate::parano1d_ext::{normalize_fixed_hex, redact_url};
use crate::sol_params::{is_reserved_program_id, MAINNET_GENESIS_HASH, SOL_MAINNET};
use crate::solkey::{parse_pubkey_strict, pubkey_b58};
use crate::watch::btc::EsploraClient;
use crate::watch::eth::keccak256;
use crate::watch::http::{is_loopback_http, HttpUrl};
use crate::watch::sol::{poll_sol_dual_with_now, SolWatchQuery};
use crate::watch::JsonRpc;

use super::cli::scrub_sensitive_urls;
use super::config::MakerChain;
use super::daemon::ChainHealth;
use super::MAX_FUTURE_PRICE_SKEW_SECS;

/// Maximum allowed Solana finalized `blockTime` lag behind local wall clock (seconds).
pub const MAX_SOL_BLOCK_TIME_LAG_S: u64 = 300;

/// Maximum allowed Bitcoin tip header timestamp ahead of local wall clock (`2 hours`, Bitcoin Core `MAX_FUTURE_BLOCK_TIME`).
pub const MAX_BTC_FUTURE_TIP_SKEW_S: u64 = 7_200;

/// Maximum permitted `eth_getCode` response byte length (`256 KiB`).
const MAX_ETH_BYTECODE_BYTES: usize = 256 * 1024;

/// Pinned Ethereum Mainnet `HTLCPoseidonV2` deployment address (`--eth-htlc-addr` cannot override it).
pub const PINNED_ETH_MAINNET_HTLC_ADDR: Option<&str> =
    Some("0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70");

/// Default Ethereum Sepolia native ETH HTLC contract address used when `--eth-htlc-addr` is omitted
/// so Sepolia never skips `eth_getCode` verification.
pub const DEFAULT_ETH_SEPOLIA_HTLC_ADDR: &str = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";

/// Pinned Ethereum Mainnet `HTLCPoseidonERC20` (`v0.3.0`) deployment address
/// (`--eth-erc20-htlc-addr` cannot override it).
pub const PINNED_ETH_MAINNET_ERC20_HTLC_ADDR: Option<&str> =
    Some("0x921f6A054D99cAf681D74Ca1508476B914F98507");

/// Default Ethereum Sepolia `HTLCPoseidonERC20` (`v0.3.0`) contract address used when
/// `--eth-erc20-htlc-addr` is omitted so Sepolia ERC-20 markets never skip `eth_getCode`.
pub const DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR: &str =
    "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33";

/// Normalize and validate an Ethereum 20-byte contract address (`0x` + 40 hex chars, non-zero).
pub fn normalize_eth_address(label: &str, raw: &str) -> Result<String, String> {
    let norm = normalize_fixed_hex(label, raw, 20)?;
    if norm.bytes().all(|b| b == b'0') {
        return Err(format!("{label}: all-zero Ethereum address is refused"));
    }
    Ok(format!("0x{norm}"))
}

/// Returns `true` if `code_hash` equals one of the compiled, audited native Ethereum HTLC runtime code hashes.
pub fn is_pinned_eth_htlc_code_hash(code_hash: &[u8; 32]) -> bool {
    *code_hash == HTLC_CODE_HASH || *code_hash == HTLC_POSEIDON_V2_CODE_HASH
}

/// Returns `true` if `code_hash` equals the pinned `v0.3.0` `HTLCPoseidonERC20` runtime code hash.
pub fn is_pinned_eth_erc20_htlc_code_hash(code_hash: &[u8; 32]) -> bool {
    *code_hash == HTLC_POSEIDON_ERC20_CODE_HASH
}

/// Chain-specific native Ethereum/L2 HTLC bytecode pin check:
/// - Mainnets (`EthMainnet`, `BaseMainnet`, `ArbitrumMainnet`): strictly requires [`HTLC_POSEIDON_V2_CODE_HASH`].
/// - Testnets (`EthSepolia`, `EthRehearsal`, `BaseSepolia`, `ArbitrumSepolia`): accepts [`HTLC_CODE_HASH`] or [`HTLC_POSEIDON_V2_CODE_HASH`].
pub fn is_pinned_eth_htlc_code_hash_for_chain(chain: MakerChain, code_hash: &[u8; 32]) -> bool {
    match chain {
        MakerChain::EthMainnet | MakerChain::BaseMainnet | MakerChain::ArbitrumMainnet => {
            *code_hash == HTLC_POSEIDON_V2_CODE_HASH
        }
        MakerChain::EthSepolia
        | MakerChain::EthRehearsal
        | MakerChain::BaseSepolia
        | MakerChain::ArbitrumSepolia => {
            *code_hash == HTLC_CODE_HASH || *code_hash == HTLC_POSEIDON_V2_CODE_HASH
        }
        _ => false,
    }
}

/// Chain-specific ERC-20 HTLC bytecode pin check:
/// - L2 profiles (`uses_erc20_v2()`): strictly requires [`HTLC_POSEIDON_ERC20_V2_CODE_HASH`].
/// - Ethereum L1 / Sepolia / Rehearsal: strictly requires [`HTLC_POSEIDON_ERC20_CODE_HASH`].
pub fn is_pinned_eth_erc20_htlc_code_hash_for_chain(
    chain: MakerChain,
    code_hash: &[u8; 32],
) -> bool {
    let Some(profile) = chain.eth_profile() else {
        return false;
    };
    if profile.uses_erc20_v2() {
        *code_hash == HTLC_POSEIDON_ERC20_V2_CODE_HASH
    } else {
        *code_hash == HTLC_POSEIDON_ERC20_CODE_HASH
    }
}

/// Asset-aware Ethereum HTLC contract verification plan for [`poll_eth_chain_health_for_plan`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EthHtlcCheckPlan<'a> {
    /// Verify native ETH HTLC (`HTLCPoseidonV2` on mainnet; `HTLC`/`HTLCPoseidonV2` on Sepolia/Rehearsal).
    pub check_native: bool,
    /// Optional caller-provided native ETH HTLC address (`--eth-htlc-addr`).
    pub native_htlc_addr: Option<&'a str>,
    /// Verify `v0.3.0` ERC-20 HTLC (`HTLCPoseidonERC20`) for `USDT`/`USDC` markets.
    pub check_erc20: bool,
    /// Optional caller-provided ERC-20 HTLC address (`--eth-erc20-htlc-addr`).
    pub erc20_htlc_addr: Option<&'a str>,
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

/// OP-Stack `GasPriceOracle` predeploy address (`BaseMainnet`, `BaseSepolia`).
pub const OP_GAS_PRICE_ORACLE_ADDR: &str = "0x420000000000000000000000000000000000000F";
/// Arbitrum Nitro `NodeInterface` precompile address (`ArbitrumMainnet`, `ArbitrumSepolia`).
pub const ARB_NODE_INTERFACE_ADDR: &str = "0x00000000000000000000000000000000000000C8";
/// `GasPriceOracle.getL1Fee(bytes)` 4-byte selector (`keccak256("getL1Fee(bytes)")[..4]`).
const OP_GET_L1_FEE_SELECTOR: [u8; 4] = [0x49, 0x94, 0x8e, 0x0e];
/// `NodeInterface.gasEstimateL1Component(address,bool,bytes)` 4-byte selector
/// (`keccak256("gasEstimateL1Component(address,bool,bytes)")[..4]`).
const ARB_GAS_ESTIMATE_L1_SELECTOR: [u8; 4] = [0x77, 0xd4, 0x88, 0xa2];
/// Representative secret-free HTLC claim/lock payload length (bytes) queried against L2 L1-data oracles.
const L2_REPRESENTATIVE_CALLDATA_BYTES: usize = 600;
/// Arbitrum `NodeInterface` `gasEstimateForL1` sanity cap (matching `ARB_MAX_L1_GAS_COMPONENT` in `eth/scripts/live.js`).
const ARB_MAX_L1_GAS_COMPONENT: u64 = 5_000_000;
/// Pinned Multi-EVM `HTLCPoseidonV2` address used as the non-zero target for Arbitrum `gasEstimateL1Component`.
const ARB_L1_PROBE_TARGET_ADDR: [u8; 20] = [
    0xa3, 0x79, 0x60, 0xe5, 0xfc, 0x51, 0xa9, 0x0c, 0xa3, 0x97,
    0xc5, 0x22, 0x1b, 0xfb, 0x74, 0x22, 0xeb, 0xc7, 0x77, 0x33,
];

/// Deterministic, secret-free, high-entropy non-zero 600-byte payload so neither OP-Stack Fjord FastLZ
/// nor Arbitrum Nitro Brotli compresses repeated bytes into an artificially cheap L1 data fee estimate.
fn representative_l2_probe_payload() -> [u8; L2_REPRESENTATIVE_CALLDATA_BYTES] {
    let mut out = [0u8; L2_REPRESENTATIVE_CALLDATA_BYTES];
    let mut offset = 0usize;
    let mut ctr: u32 = 0;
    while offset < L2_REPRESENTATIVE_CALLDATA_BYTES {
        let mut preimage = Vec::with_capacity(32);
        preimage.extend_from_slice(b"no1d-swap-l2-l1-fee-probe:");
        preimage.extend_from_slice(&ctr.to_be_bytes());
        let digest = keccak256(&preimage);
        for b in digest {
            if offset >= L2_REPRESENTATIVE_CALLDATA_BYTES {
                break;
            }
            out[offset] = if b == 0 { 0x01 } else { b };
            offset += 1;
        }
        ctr = ctr.wrapping_add(1);
    }
    out
}

fn encode_op_get_l1_fee_calldata() -> String {
    let payload = representative_l2_probe_payload();
    let padded_len = payload.len().div_ceil(32) * 32;
    let mut buf = Vec::with_capacity(4 + 32 + 32 + padded_len);
    buf.extend_from_slice(&OP_GET_L1_FEE_SELECTOR);
    // ABI offset to dynamic `bytes` parameter = 32 (0x20)
    let mut word = [0u8; 32];
    word[31] = 0x20;
    buf.extend_from_slice(&word);
    // ABI length = 600 (0x0258)
    let mut len_word = [0u8; 32];
    len_word[24..32].copy_from_slice(&(payload.len() as u64).to_be_bytes());
    buf.extend_from_slice(&len_word);
    buf.extend_from_slice(&payload);
    buf.resize(4 + 32 + 32 + padded_len, 0u8);
    format!("0x{}", hex::encode(buf))
}

fn encode_arb_gas_estimate_l1_calldata() -> String {
    let payload = representative_l2_probe_payload();
    let padded_len = payload.len().div_ceil(32) * 32;
    let mut buf = Vec::with_capacity(4 + 32 * 4 + padded_len);
    buf.extend_from_slice(&ARB_GAS_ESTIMATE_L1_SELECTOR);
    // Word 0: address `to` (left-padded with 12 zero bytes)
    let mut to_word = [0u8; 32];
    to_word[12..32].copy_from_slice(&ARB_L1_PROBE_TARGET_ADDR);
    buf.extend_from_slice(&to_word);
    // Word 1: bool `contractCreation` = false
    buf.extend_from_slice(&[0u8; 32]);
    // Word 2: ABI offset to dynamic `bytes` parameter = 96 (0x60)
    let mut off_word = [0u8; 32];
    off_word[31] = 0x60;
    buf.extend_from_slice(&off_word);
    // Word 3: ABI length = 600 (0x0258)
    let mut len_word = [0u8; 32];
    len_word[24..32].copy_from_slice(&(payload.len() as u64).to_be_bytes());
    buf.extend_from_slice(&len_word);
    buf.extend_from_slice(&payload);
    buf.resize(4 + 32 * 4 + padded_len, 0u8);
    format!("0x{}", hex::encode(buf))
}

fn decode_eth_call_hex_bytes(label: &str, val: &Value) -> Result<Vec<u8>, String> {
    let text = val
        .as_str()
        .ok_or_else(|| format!("{label}: expected 0x-hex string"))?
        .trim();
    let hex_part = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .ok_or_else(|| format!("{label}: missing 0x prefix"))?;
    if hex_part.len() % 2 != 0 || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("{label}: invalid hex return payload"));
    }
    hex::decode(hex_part).map_err(|e| format!("{label}: hex decode failed: {e}"))
}

fn parse_abi_u128_word(label: &str, word: &[u8]) -> Result<u128, String> {
    if word.len() != 32 {
        return Err(format!("{label}: expected 32-byte ABI word, got {} bytes", word.len()));
    }
    if word[..16].iter().any(|&b| b != 0) {
        return Err(format!("{label}: uint256 exceeds u128::MAX"));
    }
    let mut arr = [0u8; 16];
    arr.copy_from_slice(&word[16..32]);
    Ok(u128::from_be_bytes(arr))
}

fn parse_abi_u64_word(label: &str, word: &[u8]) -> Result<u64, String> {
    if word.len() != 32 {
        return Err(format!("{label}: expected 32-byte ABI word, got {} bytes", word.len()));
    }
    if word[..24].iter().any(|&b| b != 0) {
        return Err(format!("{label}: uint64 exceeds u64::MAX"));
    }
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&word[24..32]);
    Ok(u64::from_be_bytes(arr))
}

enum L2OracleError {
    RpcFailed(String),
    InvalidResponse(String),
}

impl L2OracleError {
    fn into_string(self) -> String {
        match self {
            Self::RpcFailed(s) | Self::InvalidResponse(s) => s,
        }
    }
}

fn query_op_stack_l1_fee_wei(
    rpc: &dyn JsonRpc,
    label: &str,
    url_refs: &[&str],
) -> Result<u128, L2OracleError> {
    let data = encode_op_get_l1_fee_calldata();
    let v = rpc
        .call(
            "eth_call",
            json!([{ "to": OP_GAS_PRICE_ORACLE_ADDR, "data": data }, "latest"]),
        )
        .map_err(|e| {
            L2OracleError::RpcFailed(scrub_sensitive_urls(
                &format!("{label} GasPriceOracle.getL1Fee eth_call failed: {e}"),
                url_refs,
            ))
        })?;
    let bytes = decode_eth_call_hex_bytes(&format!("{label}.getL1Fee"), &v)
        .map_err(L2OracleError::InvalidResponse)?;
    if bytes.len() != 32 {
        return Err(L2OracleError::InvalidResponse(format!(
            "{label}.getL1Fee: expected 32-byte uint256, got {} bytes",
            bytes.len()
        )));
    }
    let raw_l1_fee = parse_abi_u128_word(&format!("{label}.getL1Fee"), &bytes)
        .map_err(L2OracleError::InvalidResponse)?;
    raw_l1_fee
        .checked_mul(2)
        .ok_or_else(|| L2OracleError::InvalidResponse(format!("{label}.getL1Fee: 2x padding overflow")))
}

fn query_arbitrum_l1_fee_wei(
    rpc: &dyn JsonRpc,
    effective_gas_price_wei: u128,
    label: &str,
    url_refs: &[&str],
) -> Result<u128, L2OracleError> {
    let data = encode_arb_gas_estimate_l1_calldata();
    let v = rpc
        .call(
            "eth_call",
            json!([{ "to": ARB_NODE_INTERFACE_ADDR, "data": data }, "latest"]),
        )
        .map_err(|e| {
            L2OracleError::RpcFailed(scrub_sensitive_urls(
                &format!("{label} NodeInterface.gasEstimateL1Component eth_call failed: {e}"),
                url_refs,
            ))
        })?;
    let bytes = decode_eth_call_hex_bytes(&format!("{label}.gasEstimateL1Component"), &v)
        .map_err(L2OracleError::InvalidResponse)?;
    if bytes.len() < 96 {
        return Err(L2OracleError::InvalidResponse(format!(
            "{label}.gasEstimateL1Component: expected >= 96 bytes (uint64,uint256,uint256), got {} bytes",
            bytes.len()
        )));
    }
    let gas_est_l1 = parse_abi_u64_word(&format!("{label}.gasEstimateForL1"), &bytes[..32])
        .map_err(L2OracleError::InvalidResponse)?;
    if gas_est_l1 > ARB_MAX_L1_GAS_COMPONENT {
        return Err(L2OracleError::InvalidResponse(format!(
            "{label}.gasEstimateForL1: {gas_est_l1} exceeds safety cap {ARB_MAX_L1_GAS_COMPONENT}"
        )));
    }
    // ceil(gasEstimateForL1 * 1.25) = (gasEstimateForL1 * 125 + 99) / 100 (matching live.js)
    let padded_l1_gas = u128::from(gas_est_l1)
        .checked_mul(125)
        .and_then(|x| x.checked_add(99))
        .map(|x| x / 100)
        .ok_or_else(|| {
            L2OracleError::InvalidResponse(format!("{label}.gasEstimateForL1: padding overflow"))
        })?;
    padded_l1_gas
        .checked_mul(effective_gas_price_wei)
        .ok_or_else(|| {
            L2OracleError::InvalidResponse(format!(
                "{label}.gasEstimateForL1: L1 data fee multiplication overflow"
            ))
        })
}

/// [v0.8.0 P1-5 / H1] Chain-aware EVM/L2 gas oracle:
/// - Queries `eth_gasPrice` from the primary and (when given) second node, taking the maximum.
/// - On OP-Stack (`BaseMainnet`, `BaseSepolia`): also queries `GasPriceOracle.getL1Fee(bytes)` (`2x` padded)
///   and takes `max(padded, MAKER_L2_L1_DATA_FEE_FLOOR_WEI)`.
/// - On Arbitrum (`ArbitrumMainnet`, `ArbitrumSepolia`): also queries `NodeInterface.gasEstimateL1Component`
///   and computes `max(ceil(gasEstimateForL1 * 1.25) * effective_gas_price, MAKER_L2_L1_DATA_FEE_FLOOR_WEI)`.
/// - Mainnet L2s fail closed on oracle errors; testnet L2s fail soft to `None` (static floor) if an RPC
///   does not implement the precompile `eth_call`, while still failing closed on malformed return payloads.
pub fn poll_eth_gas_price_for_chain(
    chain: MakerChain,
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    now_unix: u64,
    url_refs: &[&str],
) -> Result<super::pricing::GasQuote, String> {
    let one = |rpc: &dyn JsonRpc, label: &str| -> Result<u128, String> {
        let v = rpc
            .call("eth_gasPrice", json!([]))
            .map_err(|e| scrub_sensitive_urls(&format!("{label} eth_gasPrice failed: {e}"), url_refs))?;
        let wei = u128::from(parse_eth_hex_u64(&format!("{label}.eth_gasPrice"), &v)?);
        if wei == 0 {
            return Err(format!("{label}: eth_gasPrice answered 0"));
        }
        Ok(wei)
    };
    let mut wei = one(primary, "eth_primary")?;
    if let Some(r2) = second {
        wei = wei.max(one(r2, "eth_second")?);
    }

    let l1_floor = super::pricing::maker_eth_l1_data_fee_floor_wei(chain);
    let l1_data_fee_wei = if l1_floor > 0 {
        let eff_gas_price = super::pricing::maker_effective_eth_gas_price_wei(chain, wei)?;
        let query_one = |rpc: &dyn JsonRpc, label: &str| match chain {
            MakerChain::BaseMainnet | MakerChain::BaseSepolia => {
                query_op_stack_l1_fee_wei(rpc, label, url_refs)
            }
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia => {
                query_arbitrum_l1_fee_wei(rpc, eff_gas_price, label, url_refs)
            }
            _ => Ok(0),
        };
        let is_mainnet = chain.is_mainnet();
        let mut best: Option<u128> = None;
        for (rpc, label) in std::iter::once((primary, "eth_primary"))
            .chain(second.map(|r2| (r2, "eth_second")))
        {
            match query_one(rpc, label) {
                Ok(fee) => {
                    best = Some(best.map_or(fee, |cur| cur.max(fee)));
                }
                Err(err @ L2OracleError::InvalidResponse(_)) => {
                    return Err(err.into_string());
                }
                Err(err @ L2OracleError::RpcFailed(_)) => {
                    if is_mainnet {
                        return Err(err.into_string());
                    }
                    // On L2 testnets (BaseSepolia / ArbitrumSepolia), mock/test RPCs may not implement
                    // precompile eth_call; fail soft to None so pricing falls back to MAKER_L2_L1_DATA_FEE_FLOOR_WEI.
                }
            }
        }
        best.map(|fee| fee.max(l1_floor))
    } else {
        None
    };

    Ok(super::pricing::GasQuote {
        gas_price_wei: wei,
        observed_at: now_unix,
        l1_data_fee_wei,
    })
}

/// [v0.8.0 P1-5 / H1] Backwards-compatible Ethereum L1 gas oracle (`eth_gasPrice` only).
/// Prefer [`poll_eth_gas_price_for_chain`] for L2 chains (`BaseMainnet`, `BaseSepolia`, `ArbitrumMainnet`, `ArbitrumSepolia`).
pub fn poll_eth_gas_price(
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    now_unix: u64,
    url_refs: &[&str],
) -> Result<super::pricing::GasQuote, String> {
    poll_eth_gas_price_for_chain(MakerChain::EthMainnet, primary, second, now_unix, url_refs)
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
    native_code_checked: Option<(bool, [u8; 32])>,
    erc20_code_checked: Option<(bool, [u8; 32])>,
}

fn poll_eth_node(
    rpc: &dyn JsonRpc,
    chain: MakerChain,
    native_htlc_addr: Option<&str>,
    erc20_htlc_addr: Option<&str>,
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

    let native_code_checked = match native_htlc_addr {
        Some(addr) => Some(fetch_eth_code_hash(rpc, addr, used_tag, label, url_refs)?),
        None => None,
    };
    let erc20_code_checked = match erc20_htlc_addr {
        Some(addr) => Some(fetch_eth_code_hash(rpc, addr, used_tag, label, url_refs)?),
        None => None,
    };

    Ok(EthNodeHealthSnapshot {
        chain_id,
        block_number,
        block_hash,
        block_time,
        native_code_checked,
        erc20_code_checked,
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

#[allow(clippy::too_many_arguments)]
fn resolve_eth_htlc_addr(
    chain: MakerChain,
    mainnet_pin: Option<&str>,
    sepolia_default: &str,
    caller_override: Option<&str>,
    flag_name: &str,
    contract_label: &str,
    dual_issues: &mut Vec<String>,
    immut_issues: &mut Vec<String>,
) -> Option<String> {
    match (chain.is_mainnet(), chain, mainnet_pin, caller_override) {
        (true, _, Some(pinned), Some(given)) => {
            match (
                normalize_eth_address("pinned_eth_mainnet_htlc_addr", pinned),
                normalize_eth_address(flag_name, given),
            ) {
                (Ok(p), Ok(g)) if p == g => Some(p),
                (Ok(p), Ok(g)) => {
                    dual_issues.push(format!(
                        "{flag_name} {g} cannot override pinned {chain} {contract_label} address {p}"
                    ));
                    None
                }
                (_, Err(e)) | (Err(e), _) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (true, _, Some(pinned), None) => {
            match normalize_eth_address("pinned_eth_mainnet_htlc_addr", pinned) {
                Ok(p) => Some(p),
                Err(e) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (true, _, None, None) => {
            immut_issues.push(format!(
                "{chain} requires {flag_name} ({contract_label} contract address) to verify pinned bytecode hash"
            ));
            None
        }
        (false, MakerChain::EthSepolia, _, None) => {
            match normalize_eth_address("default_eth_sepolia_htlc_addr", sepolia_default) {
                Ok(d) => Some(d),
                Err(e) => {
                    dual_issues.push(e);
                    None
                }
            }
        }
        (_, _, _, Some(given)) => match normalize_eth_address(flag_name, given) {
            Ok(g) => Some(g),
            Err(e) => {
                dual_issues.push(e);
                None
            }
        },
        (_, _, _, None) => {
            immut_issues.push(format!(
                "{chain} has no pinned {contract_label} contract address; pass {flag_name} <0x...> to verify pinned bytecode hash"
            ));
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn verify_eth_htlc_bytecode<F>(
    chain: MakerChain,
    contract_label: &str,
    expected_hash_desc: &str,
    is_pinned: F,
    s1_code: Option<(bool, [u8; 32])>,
    s2_code: Option<Option<(bool, [u8; 32])>>,
    second_configured: bool,
    require_dual: bool,
    dual_issues: &mut Vec<String>,
    immut_issues: &mut Vec<String>,
) -> bool
where
    F: Fn(&[u8; 32]) -> bool,
{
    let mut code_ok = true;
    match s1_code {
        Some((true, _)) => {
            code_ok = false;
            let msg = format!(
                "eth_primary eth_getCode returned empty bytecode (0x) for {contract_label} contract"
            );
            dual_issues.push(msg.clone());
            immut_issues.push(msg);
        }
        Some((false, h1)) => {
            if !is_pinned(&h1) {
                code_ok = false;
                let msg = format!(
                    "eth_primary {contract_label} bytecode keccak256 0x{} does not match {expected_hash_desc}",
                    hex::encode(h1)
                );
                dual_issues.push(msg.clone());
                immut_issues.push(msg);
            }
            if let Some(s2_checked) = s2_code {
                match s2_checked {
                    Some((true, _)) => {
                        code_ok = false;
                        let msg = format!(
                            "eth_second eth_getCode returned empty bytecode (0x) for {contract_label} contract"
                        );
                        dual_issues.push(msg.clone());
                        immut_issues.push(msg);
                    }
                    Some((false, h2)) => {
                        if !is_pinned(&h2) {
                            code_ok = false;
                            let msg = format!(
                                "eth_second {contract_label} bytecode keccak256 0x{} does not match {expected_hash_desc}",
                                hex::encode(h2)
                            );
                            dual_issues.push(msg.clone());
                            immut_issues.push(msg);
                        }
                        if h1 != h2 {
                            code_ok = false;
                            let msg = format!(
                                "dual-RPC Ethereum {contract_label} bytecode hash disagreement: primary=0x{} vs second=0x{}",
                                hex::encode(h1),
                                hex::encode(h2)
                            );
                            dual_issues.push(msg.clone());
                            immut_issues.push(msg);
                        }
                    }
                    None => {
                        code_ok = false;
                        dual_issues.push(format!("eth_second {contract_label} bytecode check missing"));
                    }
                }
            } else if require_dual || chain.is_mainnet() || second_configured {
                // Never grant single-node program_immutable_ok if dual is required OR a
                // configured second RPC failed.
                code_ok = false;
            }
        }
        None => {
            code_ok = false;
            dual_issues.push(format!("eth_primary {contract_label} bytecode check missing"));
        }
    }
    code_ok
}

/// Poll primary (and optional independent second) Ethereum JSON-RPC endpoint(s) for native ETH
/// HTLC health and produce a fail-closed [`ChainHealth`] attestation.
///
/// For ERC-20 (`USDT`/`USDC`) or dual native+ERC-20 markets, call [`poll_eth_chain_health_for_plan`].
pub fn poll_eth_chain_health(
    chain: MakerChain,
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    expected_htlc_addr: Option<&str>,
    now_unix: u64,
    require_dual: bool,
    raw_urls: &[String],
) -> ChainHealth {
    poll_eth_chain_health_for_plan(
        chain,
        primary,
        second,
        EthHtlcCheckPlan {
            check_native: true,
            native_htlc_addr: expected_htlc_addr,
            check_erc20: false,
            erc20_htlc_addr: None,
        },
        now_unix,
        require_dual,
        raw_urls,
    )
}

/// Poll primary (and optional independent second) Ethereum JSON-RPC endpoint(s) using an
/// asset-aware [`EthHtlcCheckPlan`] (verifying native `HTLCPoseidonV2`, `v0.3.0` ERC-20
/// `HTLCPoseidonERC20`, or BOTH contracts on both RPCs) and produce a fail-closed [`ChainHealth`].
pub fn poll_eth_chain_health_for_plan(
    chain: MakerChain,
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    plan: EthHtlcCheckPlan<'_>,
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
    let mut dual_issues: Vec<String> = Vec::new();
    // [E2 / I1] A profile without a pinned chain id list is a health failure, never "any chain id".
    let expected_chain_ids = gates.eth_chain_ids.unwrap_or(&[]);
    if expected_chain_ids.is_empty() {
        dual_issues.push(format!("{chain}: the profile pins no Ethereum chain id; refusing"));
    }
    let mut immut_issues: Vec<String> = Vec::new();

    if !plan.check_native && !plan.check_erc20 {
        immut_issues.push(format!(
            "no Ethereum HTLC contract verification target selected for {chain}"
        ));
    }

    // Resolve and validate native ETH HTLC contract address when native ETH markets are enabled.
    let native_pin = pinned_htlc_address_str(eth_profile, EthAsset::Eth);
    let effective_native_addr = if plan.check_native {
        resolve_eth_htlc_addr(
            chain,
            native_pin,
            DEFAULT_ETH_SEPOLIA_HTLC_ADDR,
            plan.native_htlc_addr,
            "--eth-htlc-addr",
            "HTLC",
            &mut dual_issues,
            &mut immut_issues,
        )
    } else {
        None
    };

    // Resolve and validate ERC-20 HTLC contract address when USDT/USDC markets are enabled.
    let erc20_pin = pinned_htlc_address_str(eth_profile, EthAsset::Usdc);
    let effective_erc20_addr = if plan.check_erc20 {
        resolve_eth_htlc_addr(
            chain,
            erc20_pin,
            DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR,
            plan.erc20_htlc_addr,
            "--eth-erc20-htlc-addr",
            "ERC-20 HTLC",
            &mut dual_issues,
            &mut immut_issues,
        )
    } else {
        None
    };

    let s1 = match poll_eth_node(
        primary,
        chain,
        effective_native_addr.as_deref(),
        effective_erc20_addr.as_deref(),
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
            effective_native_addr.as_deref(),
            effective_erc20_addr.as_deref(),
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
    let max_finalized_diff = gates.max_eth_finalized_diff_blocks;
    if let (Some(rpc2), Some(snap2)) = (second, &s2) {
        let diff = s1.block_number.abs_diff(snap2.block_number);
        if diff > max_finalized_diff {
            dual_issues.push(format!(
                "dual-RPC Ethereum finalized block skew {diff} exceeds max {max_finalized_diff} (primary={}, second={})",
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

    // Pinned native ETH HTLC bytecode hash check on BOTH nodes (when enabled).
    let native_ok = if !plan.check_native {
        true
    } else if effective_native_addr.is_some() {
        let expected_hash_desc = if chain.is_mainnet() {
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
        verify_eth_htlc_bytecode(
            chain,
            "HTLC",
            &expected_hash_desc,
            |h| is_pinned_eth_htlc_code_hash_for_chain(chain, h),
            s1.native_code_checked,
            s2.as_ref().map(|snap2| snap2.native_code_checked),
            second.is_some(),
            require_dual,
            &mut dual_issues,
            &mut immut_issues,
        )
    } else {
        false
    };

    // Pinned ERC-20 HTLC bytecode hash check on BOTH nodes (when enabled; V2 on L2s, V1 on L1/Sepolia).
    let erc20_ok = if !plan.check_erc20 {
        true
    } else if effective_erc20_addr.is_some() {
        let expected_hash_desc = if eth_profile.uses_erc20_v2() {
            format!(
                "pinned HTLC_POSEIDON_ERC20_V2_CODE_HASH (0x{})",
                hex::encode(HTLC_POSEIDON_ERC20_V2_CODE_HASH)
            )
        } else {
            format!(
                "pinned HTLC_POSEIDON_ERC20_CODE_HASH (0x{})",
                hex::encode(HTLC_POSEIDON_ERC20_CODE_HASH)
            )
        };
        verify_eth_htlc_bytecode(
            chain,
            "ERC-20 HTLC",
            &expected_hash_desc,
            |h| is_pinned_eth_erc20_htlc_code_hash_for_chain(chain, h),
            s1.erc20_code_checked,
            s2.as_ref().map(|snap2| snap2.erc20_code_checked),
            second.is_some(),
            require_dual,
            &mut dual_issues,
            &mut immut_issues,
        )
    } else {
        false
    };

    let program_immutable_ok = (plan.check_native || plan.check_erc20) && native_ok && erc20_ok;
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

// ---------------------------------------------------------------- Bitcoin Esplora chain health watcher

/// Minimal read-only Bitcoin Esplora REST interface for [`poll_btc_chain_health`].
pub trait BtcEsploraSource {
    /// Fetch the 64-hex block hash at `height` (`GET /block-height/{height}`).
    fn block_hash_at(&self, height: u64) -> Result<String, String>;
    /// Fetch current tip height (`GET /blocks/tip/height`).
    fn tip_height(&self) -> Result<u64, String>;
    /// Fetch current tip block hash (`GET /blocks/tip/hash`).
    fn tip_hash(&self) -> Result<String, String>;
    /// Fetch `(height, timestamp)` for block `hash` (`GET /block/{hash}`).
    fn block_header_meta(&self, hash: &str) -> Result<(u64, u64), String>;
}

impl BtcEsploraSource for EsploraClient {
    fn block_hash_at(&self, height: u64) -> Result<String, String> {
        self.fetch_block_hash_at(height).map_err(|e| e.to_string())
    }

    fn tip_height(&self) -> Result<u64, String> {
        let bytes = self
            .get_bytes("/blocks/tip/height")
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("{}/blocks/tip/height: HTTP 404", self.redacted_base()))?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| format!("{}/blocks/tip/height: non-UTF-8 reply", self.redacted_base()))?;
        text.trim()
            .parse::<u64>()
            .map_err(|_| format!("{}/blocks/tip/height: not a u64", self.redacted_base()))
    }

    fn tip_hash(&self) -> Result<String, String> {
        let bytes = self
            .get_bytes("/blocks/tip/hash")
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("{}/blocks/tip/hash: HTTP 404", self.redacted_base()))?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| format!("{}/blocks/tip/hash: non-UTF-8 reply", self.redacted_base()))?;
        normalize_fixed_hex("btc.blocks/tip/hash", text, 32)
    }

    fn block_header_meta(&self, hash: &str) -> Result<(u64, u64), String> {
        let norm_hash = normalize_fixed_hex("btc.block.hash", hash, 32)?;
        let bytes = self
            .get_bytes(&format!("/block/{norm_hash}"))
            .map_err(|e| e.to_string())?
            .ok_or_else(|| {
                format!(
                    "{}/block/{norm_hash}: HTTP 404",
                    self.redacted_base()
                )
            })?;
        let val: Value = serde_json::from_slice(&bytes).map_err(|e| {
            format!(
                "{}/block/{norm_hash}: invalid JSON ({e})",
                self.redacted_base()
            )
        })?;
        let id_str = val
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("btc block {norm_hash}: missing string `id`"))?;
        let id_norm = normalize_fixed_hex("btc.block.id", id_str, 32)?;
        if id_norm != norm_hash {
            return Err(format!(
                "btc block header id {id_norm} does not match requested hash {norm_hash}"
            ));
        }
        let height = val
            .get("height")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("btc block {norm_hash}: missing u64 `height`"))?;
        let timestamp = val
            .get("timestamp")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("btc block {norm_hash}: missing u64 `timestamp`"))?;
        Ok((height, timestamp))
    }
}

/// Validate chain-agnostic Bitcoin Esplora base URL hygiene (always redacts credentials/queries/paths):
/// - Rejects empty strings, whitespace, control bytes, embedded userinfo, query strings, fragments,
///   and `.` / `..` path traversal segments.
/// - Enforces HTTPS-only for all non-loopback hosts (plain `http://` permitted on loopback only).
pub fn validate_btc_esplora_url_basic(label: &str, raw: &str) -> Result<String, String> {
    let redacted = redact_url(raw.trim());
    if raw.is_empty()
        || raw.trim() != raw
        || raw.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(format!(
            "{redacted}: {label} must not be empty or contain whitespace/control characters"
        ));
    }
    let parsed = HttpUrl::parse_web(raw).map_err(|_| {
        format!(
            "{redacted}: invalid {label} URL (credentials, fragments, whitespace, and control bytes are forbidden)"
        )
    })?;
    if parsed.path.contains('?') {
        return Err(format!(
            "{redacted}: {label} base URL must not contain a query string"
        ));
    }
    if parsed.path.contains('\\') || parsed.path.contains('%') {
        return Err(format!(
            "{redacted}: {label} URL path must not contain backslashes or percent-encoded traversal sequences"
        ));
    }
    let raw_path = parsed.path.trim_end_matches('/');
    for seg in raw_path.split('/').filter(|s| !s.is_empty()) {
        if seg == "." || seg == ".." {
            return Err(format!(
                "{redacted}: {label} URL path must not contain '.' or '..' traversal segments"
            ));
        }
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://") && !is_loopback_http(raw) {
        return Err(format!(
            "{redacted}: {label} must use https:// for non-loopback hosts (plain HTTP is allowed on loopback only)"
        ));
    }
    Ok(raw.trim_end_matches('/').to_string())
}

/// Validate a Bitcoin Esplora base URL against `chain`:
/// - Refuses `BtcMainnet` fail-closed whenever `!BTC_MAINNET_ENABLED`.
/// - Enforces [`validate_btc_esplora_url_basic`] (HTTPS-only non-loopback, no credentials/queries/fragments/traversal).
/// - On `BtcSignet`, requires an exact `/signet/` (or trailing `/signet`) path segment so mainnet/testnet
///   explorers are strictly refused.
/// - On `BtcMainnet`, refuses any path segment matching `signet`, `testnet`, `testnet3`, `testnet4`, `regtest`,
///   `liquid`, or `liquidtestnet` (case-insensitive), matching `btc/src/esplora.js`.
pub fn validate_btc_esplora_url(chain: MakerChain, label: &str, raw: &str) -> Result<String, String> {
    let redacted = redact_url(raw.trim());
    let Some(btc_profile) = chain.btc_profile() else {
        return Err(format!(
            "{label}: chain {chain} is not a Bitcoin chain"
        ));
    };
    if let Err(e) = ensure_profile_enabled(btc_profile) {
        return Err(format!("{label}: FAIL-CLOSED: {e}"));
    }
    let normalized = validate_btc_esplora_url_basic(label, raw)?;
    let parsed = HttpUrl::parse_web(&normalized)
        .map_err(|_| format!("{redacted}: invalid {label} URL"))?;
    let segments: Vec<&str> = parsed
        .path
        .trim_end_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if chain == MakerChain::BtcSignet && !segments.contains(&"signet") {
        return Err(format!(
            "{redacted}: {label} is not a Signet Esplora endpoint (URL path must contain \"/signet/\"; mainnet/testnet explorers are refused)"
        ));
    }
    if chain == MakerChain::BtcMainnet
        && segments.iter().any(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "signet" | "testnet" | "testnet3" | "testnet4" | "regtest" | "liquid" | "liquidtestnet"
            )
        })
    {
        return Err(format!(
            "{redacted}: {label} is not a Mainnet Esplora endpoint (URL path names signet/testnet/testnet3/testnet4/regtest/liquid/liquidtestnet; refusing)"
        ));
    }
    Ok(normalized)
}

struct BtcExplorerHealthSnapshot {
    genesis_hash: String,
    tip_height: u64,
    tip_hash: String,
    tip_time: u64,
}

fn poll_btc_explorer(
    src: &dyn BtcEsploraSource,
    label: &str,
    url_refs: &[&str],
) -> Result<BtcExplorerHealthSnapshot, String> {
    let raw_gen = src
        .block_hash_at(0)
        .map_err(|e| scrub_sensitive_urls(&format!("{label} /block-height/0 failed: {e}"), url_refs))?;
    let genesis_hash = normalize_fixed_hex(&format!("{label}.genesis_hash"), &raw_gen, 32)?;

    let tip_height = src
        .tip_height()
        .map_err(|e| scrub_sensitive_urls(&format!("{label} /blocks/tip/height failed: {e}"), url_refs))?;

    let raw_tip_hash = src
        .tip_hash()
        .map_err(|e| scrub_sensitive_urls(&format!("{label} /blocks/tip/hash failed: {e}"), url_refs))?;
    let tip_hash = normalize_fixed_hex(&format!("{label}.tip_hash"), &raw_tip_hash, 32)?;

    let (hdr_height, tip_time) = src
        .block_header_meta(&tip_hash)
        .map_err(|e| scrub_sensitive_urls(&format!("{label} /block/{tip_hash} failed: {e}"), url_refs))?;
    if hdr_height != tip_height {
        return Err(format!(
            "{label} tip header height {hdr_height} does not match /blocks/tip/height {tip_height}"
        ));
    }
    if tip_time == 0 {
        return Err(format!("{label} tip block header timestamp must be > 0"));
    }

    Ok(BtcExplorerHealthSnapshot {
        genesis_hash,
        tip_height,
        tip_hash,
        tip_time,
    })
}

/// Poll primary (and optional independent second) Bitcoin Esplora explorer(s) and return a
/// fail-closed [`ChainHealth`] attestation.
///
/// Enforces:
/// - `BTC_MAINNET_ENABLED` activation guard on `btc-mainnet`,
/// - Exact block-0 genesis hash verification (`BTC_MAINNET_GENESIS` on `btc-mainnet`, `BTC_SIGNET_GENESIS` on `btc-signet`),
/// - Dual-explorer requirement whenever `require_dual || chain.is_mainnet()` (and always fails
///   closed if a configured second explorer returns an error),
/// - Tip height skew `<= gates.max_tip_skew` (`2` blocks),
/// - Fork detection at equal height (`tip_hash`) and skewed common height (`min(h1, h2)`),
/// - F5 header timestamp freshness (`now - min_tip_time <= gates.max_tip_age_s` = `3_600s`) and
///   future-timestamp bound (`max_tip_time <= now + MAX_BTC_FUTURE_TIP_SKEW_S`),
/// - Full sensitive URL scrubbing on every emitted issue string.
pub fn poll_btc_chain_health(
    chain: MakerChain,
    primary: &dyn BtcEsploraSource,
    second: Option<&dyn BtcEsploraSource>,
    now_unix: u64,
    require_dual: bool,
    raw_urls: &[String],
) -> ChainHealth {
    let url_refs: Vec<&str> = raw_urls.iter().map(String::as_str).collect();
    let scrub = |msg: String| scrub_sensitive_urls(&msg, &url_refs);

    let Some(btc_profile) = chain.btc_profile() else {
        return ChainHealth {
            chain,
            dual_rpc_ok: false,
            program_immutable_ok: false,
            issues: vec![format!(
                "poll_btc_chain_health called with non-Bitcoin chain {chain}"
            )],
        };
    };

    if !BTC_MAINNET_ENABLED && btc_profile.is_mainnet() {
        return ChainHealth {
            chain,
            dual_rpc_ok: false,
            program_immutable_ok: false,
            issues: vec![
                "btc-mainnet health attestation refused: Bitcoin mainnet is switched off in this build (btc_params::BTC_MAINNET_ENABLED)"
                    .to_string(),
            ],
        };
    }

    let gates = btc_profile.gates();
    let want_genesis = gates.network.genesis_hash();
    let mut dual_issues: Vec<String> = Vec::new();
    let mut genesis_issues: Vec<String> = Vec::new();

    let s1 = match poll_btc_explorer(primary, "btc_primary", &url_refs) {
        Ok(snap) => snap,
        Err(e) => {
            dual_issues.push(scrub(e));
            return ChainHealth {
                chain,
                dual_rpc_ok: false,
                program_immutable_ok: false,
                issues: dual_issues,
            };
        }
    };

    let mut primary_genesis_ok = true;
    if s1.genesis_hash != want_genesis {
        primary_genesis_ok = false;
        let msg = format!(
            "btc_primary block-0 genesis hash {} does not match pinned {} genesis {want_genesis}",
            s1.genesis_hash, gates.network
        );
        dual_issues.push(msg.clone());
        genesis_issues.push(msg);
    }

    let mut second_genesis_ok = true;
    let mut second_failed = false;
    let s2 = match second {
        Some(sec) => match poll_btc_explorer(sec, "btc_second", &url_refs) {
            Ok(snap) => {
                if snap.genesis_hash != want_genesis {
                    second_genesis_ok = false;
                    let msg = format!(
                        "btc_second block-0 genesis hash {} does not match pinned {} genesis {want_genesis}",
                        snap.genesis_hash, gates.network
                    );
                    dual_issues.push(msg.clone());
                    genesis_issues.push(msg);
                }
                Some(snap)
            }
            Err(e) => {
                second_failed = true;
                second_genesis_ok = false;
                dual_issues.push(scrub(e));
                None
            }
        },
        None => {
            if require_dual || chain.is_mainnet() {
                second_genesis_ok = false;
                dual_issues.push(format!(
                    "{chain} requires a second independent BTC Esplora explorer for dual-explorer F5 consensus"
                ));
            }
            None
        }
    };

    // Dual-explorer tip skew + common-height fork hash verification.
    if let (Some(sec), Some(snap2)) = (second, &s2) {
        let skew = s1.tip_height.abs_diff(snap2.tip_height);
        if skew > gates.max_tip_skew {
            dual_issues.push(format!(
                "dual-explorer BTC tip height skew {skew} exceeds max {} (primary={}, second={})",
                gates.max_tip_skew, s1.tip_height, snap2.tip_height
            ));
        } else if s1.tip_height == snap2.tip_height {
            if !s1.tip_hash.eq_ignore_ascii_case(&snap2.tip_hash) {
                dual_issues.push(format!(
                    "dual-explorer BTC fork detected at height {}: primary={} vs second={}",
                    s1.tip_height, s1.tip_hash, snap2.tip_hash
                ));
            }
        } else {
            let common_h = s1.tip_height.min(snap2.tip_height);
            let h1 = primary
                .block_hash_at(common_h)
                .and_then(|h| normalize_fixed_hex("btc_primary.common", &h, 32));
            let h2 = sec
                .block_hash_at(common_h)
                .and_then(|h| normalize_fixed_hex("btc_second.common", &h, 32));
            match (h1, h2) {
                (Ok(c1), Ok(c2)) => {
                    if !c1.eq_ignore_ascii_case(&c2) {
                        dual_issues.push(format!(
                            "dual-explorer BTC fork detected at common height {common_h}: primary={c1} vs second={c2}"
                        ));
                    }
                    let expected_short = if s1.tip_height == common_h {
                        &s1.tip_hash
                    } else {
                        &snap2.tip_hash
                    };
                    if !c1.eq_ignore_ascii_case(expected_short) {
                        dual_issues.push(format!(
                            "BTC block hash at common height {common_h} ({c1}) does not match shorter explorer tip_hash ({expected_short})"
                        ));
                    }
                }
                (Err(e1), Err(e2)) => {
                    dual_issues.push(scrub(format!(
                        "cannot verify BTC common block {common_h}: {e1}; {e2}"
                    )));
                }
                (Err(e), Ok(_)) | (Ok(_), Err(e)) => {
                    dual_issues.push(scrub(format!(
                        "cannot verify BTC common block {common_h}: {e}"
                    )));
                }
            }
        }
    }

    // F5 header timestamp freshness (`<= max_tip_age_s`) & future skew bound (`<= +7_200s`).
    let min_ts = match &s2 {
        Some(snap2) => s1.tip_time.min(snap2.tip_time),
        None => s1.tip_time,
    };
    let max_ts = match &s2 {
        Some(snap2) => s1.tip_time.max(snap2.tip_time),
        None => s1.tip_time,
    };
    let age = now_unix.saturating_sub(min_ts);
    if age > gates.max_tip_age_s {
        dual_issues.push(format!(
            "stale BTC tip header timestamp: age {age}s exceeds max {}s (tip_time={min_ts}, now={now_unix})",
            gates.max_tip_age_s
        ));
    }
    if max_ts > now_unix.saturating_add(MAX_BTC_FUTURE_TIP_SKEW_S) {
        dual_issues.push(format!(
            "future BTC tip header timestamp: tip_time={max_ts} > now={now_unix} + {MAX_BTC_FUTURE_TIP_SKEW_S}"
        ));
    }

    let program_immutable_ok = primary_genesis_ok
        && !second_failed
        && match &s2 {
            Some(_) => second_genesis_ok,
            None => !require_dual && !chain.is_mainnet() && second.is_none(),
        };
    let dual_rpc_ok = dual_issues.is_empty();
    let mut issues: Vec<String> = Vec::with_capacity(dual_issues.len() + genesis_issues.len());
    for msg in dual_issues.into_iter().chain(genesis_issues) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::btc_params::{BTC_MAINNET_GENESIS, BTC_SIGNET, BTC_SIGNET_GENESIS};
    use std::collections::HashMap;

    const NOW: u64 = 1_760_000_000;

    #[derive(Clone)]
    struct MockBtcExplorer {
        genesis: String,
        tip_height: u64,
        tip_hash: String,
        tip_time: u64,
        hdr_height_override: Option<u64>,
        hashes: HashMap<u64, String>,
        fail_with: Option<String>,
    }

    impl MockBtcExplorer {
        fn healthy(tip_height: u64, tip_hash: &str, tip_time: u64) -> Self {
            let mut hashes = HashMap::new();
            hashes.insert(0, BTC_SIGNET_GENESIS.to_string());
            hashes.insert(tip_height, tip_hash.to_string());
            Self {
                genesis: BTC_SIGNET_GENESIS.to_string(),
                tip_height,
                tip_hash: tip_hash.to_string(),
                tip_time,
                hdr_height_override: None,
                hashes,
                fail_with: None,
            }
        }
    }

    impl BtcEsploraSource for MockBtcExplorer {
        fn block_hash_at(&self, height: u64) -> Result<String, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            if height == 0 {
                return Ok(self.genesis.clone());
            }
            self.hashes
                .get(&height)
                .cloned()
                .ok_or_else(|| format!("block {height} not found"))
        }

        fn tip_height(&self) -> Result<u64, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            Ok(self.tip_height)
        }

        fn tip_hash(&self) -> Result<String, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            Ok(self.tip_hash.clone())
        }

        fn block_header_meta(&self, _hash: &str) -> Result<(u64, u64), String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            Ok((
                self.hdr_height_override.unwrap_or(self.tip_height),
                self.tip_time,
            ))
        }
    }

    #[test]
    fn btc_esplora_url_validation_guards_signet_https_credentials_and_traversal() {
        // Valid Signet URLs (HTTPS public & loopback HTTP)
        assert_eq!(
            validate_btc_esplora_url(
                MakerChain::BtcSignet,
                "--btc-api",
                "https://mempool.space/signet/api/"
            )
            .unwrap(),
            "https://mempool.space/signet/api"
        );
        assert_eq!(
            validate_btc_esplora_url(
                MakerChain::BtcSignet,
                "--btc-api",
                "http://127.0.0.1:3000/signet/api"
            )
            .unwrap(),
            "http://127.0.0.1:3000/signet/api"
        );

        // Non-/signet/ URLs refused (mainnet, testnet, partial segment)
        for bad in [
            "https://mempool.space/api",
            "https://blockstream.info/testnet/api",
            "https://mempool.space/mysignet/api",
            "https://mempool.space/signet2/api",
        ] {
            let err =
                validate_btc_esplora_url(MakerChain::BtcSignet, "--btc-api", bad).unwrap_err();
            assert!(err.contains("/signet/"), "expected /signet/ refusal for {bad}: {err}");
        }

        // Path traversal refused
        let trav = validate_btc_esplora_url(
            MakerChain::BtcSignet,
            "--btc-api",
            "https://mempool.space/signet/../api",
        )
        .unwrap_err();
        assert!(trav.contains("traversal"), "{trav}");

        // Non-loopback plain HTTP refused
        let plain = validate_btc_esplora_url(
            MakerChain::BtcSignet,
            "--btc-api",
            "http://mempool.space/signet/api",
        )
        .unwrap_err();
        assert!(plain.contains("https://"), "{plain}");

        // Embedded credentials and query strings refused AND redacted!
        let cred = validate_btc_esplora_url(
            MakerChain::BtcSignet,
            "--btc-api",
            "https://alice:TOPSECRET99@mempool.space/signet/api",
        )
        .unwrap_err();
        assert!(!cred.contains("TOPSECRET99"), "{cred}");

        let query = validate_btc_esplora_url(
            MakerChain::BtcSignet,
            "--btc-api",
            "https://mempool.space/signet/api?api_key=LEAKME88",
        )
        .unwrap_err();
        assert!(query.contains("query") && !query.contains("LEAKME88"), "{query}");

        // btc-mainnet accepts canonical mainnet Esplora bases and refuses non-mainnet path segments
        assert_eq!(
            validate_btc_esplora_url(
                MakerChain::BtcMainnet,
                "--btc-api",
                "https://mempool.space/api/",
            )
            .unwrap(),
            "https://mempool.space/api"
        );
        assert_eq!(
            validate_btc_esplora_url(
                MakerChain::BtcMainnet,
                "--btc-api-2",
                "https://blockstream.info/api",
            )
            .unwrap(),
            "https://blockstream.info/api"
        );
        for bad_mainnet in [
            "https://mempool.space/signet/api",
            "https://mempool.space/SIGNET/api",
            "https://mempool.space/testnet/api",
            "https://mempool.space/testnet3/api",
            "https://mempool.space/Testnet3/api",
            "https://mempool.space/testnet4/api",
            "https://mempool.space/regtest/api",
            "https://blockstream.info/liquid/api",
            "https://blockstream.info/liquidtestnet/api",
            "https://blockstream.info/LiquidTestnet/api",
            "https://example.org/api/Liquid",
        ] {
            let err = validate_btc_esplora_url(MakerChain::BtcMainnet, "--btc-api", bad_mainnet)
                .unwrap_err();
            assert!(
                err.contains("not a Mainnet Esplora endpoint"),
                "{bad_mainnet}: {err}"
            );
        }
        // Mainnet still enforces HTTPS-only non-loopback
        let plain_main = validate_btc_esplora_url(
            MakerChain::BtcMainnet,
            "--btc-api",
            "http://mempool.space/api",
        )
        .unwrap_err();
        assert!(plain_main.contains("https://"), "{plain_main}");
    }

    #[test]
    fn poll_btc_chain_health_checks_genesis_skew_fork_staleness_and_dual_requirement() {
        let h200 = "aa".repeat(32);
        let h201 = "bb".repeat(32);
        let h201_fork = "cc".repeat(32);

        let e1 = MockBtcExplorer::healthy(200, &h200, NOW - 120);
        let mut e2 = MockBtcExplorer::healthy(201, &h201, NOW - 60);
        e2.hashes.insert(200, h200.clone());

        // 1. Healthy dual-explorer Signet with 1-block skew + matching common ancestor
        let ok = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            Some(&e2),
            NOW,
            true,
            &[],
        );
        assert!(ok.dual_rpc_ok, "{:?}", ok.issues);
        assert!(ok.program_immutable_ok, "{:?}", ok.issues);
        assert!(ok.issues.is_empty(), "{:?}", ok.issues);

        // 2. Wrong genesis (mainnet genesis on signet) -> FAIL CLOSED
        let mut bad_gen = e1.clone();
        bad_gen.genesis = BTC_MAINNET_GENESIS.to_string();
        let ch_gen = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &bad_gen,
            Some(&e2),
            NOW,
            true,
            &[],
        );
        assert!(!ch_gen.dual_rpc_ok);
        assert!(!ch_gen.program_immutable_ok);
        assert!(ch_gen.issues.iter().any(|i| i.contains("genesis hash")));

        // 3. Tip skew > BTC_SIGNET.max_tip_skew (3 > 2) -> FAIL CLOSED
        let e2_skew = MockBtcExplorer::healthy(200 + BTC_SIGNET.max_tip_skew + 1, &h201, NOW - 60);
        let ch_skew = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            Some(&e2_skew),
            NOW,
            true,
            &[],
        );
        assert!(!ch_skew.dual_rpc_ok);
        assert!(ch_skew.issues.iter().any(|i| i.contains("tip height skew")));

        // 4. Fork at equal height -> FAIL CLOSED
        let e2_fork_eq = MockBtcExplorer::healthy(200, &h201_fork, NOW - 60);
        let ch_fork_eq = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            Some(&e2_fork_eq),
            NOW,
            true,
            &[],
        );
        assert!(!ch_fork_eq.dual_rpc_ok);
        assert!(ch_fork_eq.issues.iter().any(|i| i.contains("fork detected")));

        // 5. Fork at skewed common height (200) -> FAIL CLOSED
        let mut e2_fork_common = MockBtcExplorer::healthy(201, &h201, NOW - 60);
        e2_fork_common.hashes.insert(200, h201_fork.clone());
        let ch_fork_c = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            Some(&e2_fork_common),
            NOW,
            true,
            &[],
        );
        assert!(!ch_fork_c.dual_rpc_ok);
        assert!(ch_fork_c.issues.iter().any(|i| i.contains("common height 200")));

        // 6. Stale header timestamp (> BTC_SIGNET.max_tip_age_s = 3600s) -> FAIL CLOSED
        let e1_stale = MockBtcExplorer::healthy(200, &h200, NOW - BTC_SIGNET.max_tip_age_s - 1);
        let ch_stale = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1_stale,
            Some(&e2),
            NOW,
            true,
            &[],
        );
        assert!(!ch_stale.dual_rpc_ok);
        assert!(ch_stale.issues.iter().any(|i| i.contains("stale BTC tip header")));

        // 7. Single explorer refused when require_dual = true (live mode), allowed when false (dry-run)
        let ch_single_live = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            None,
            NOW,
            true,
            &[],
        );
        assert!(!ch_single_live.dual_rpc_ok);
        assert!(!ch_single_live.program_immutable_ok);
        assert!(ch_single_live
            .issues
            .iter()
            .any(|i| i.contains("second independent BTC Esplora")));

        let ch_single_dry = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            None,
            NOW,
            false,
            &[],
        );
        assert!(ch_single_dry.dual_rpc_ok);
        assert!(ch_single_dry.program_immutable_ok);

        // 8. Configured second explorer failing -> FAIL CLOSED even when require_dual = false, and scrubs secret URL!
        let mut e2_err = e2.clone();
        e2_err.fail_with = Some("connect https://bob:SECRET55@esplora.example/signet/api/MY_KEY_123456 failed".to_string());
        let raw_urls = vec![
            "https://mempool.space/signet/api".to_string(),
            "https://bob:SECRET55@esplora.example/signet/api/MY_KEY_123456".to_string(),
        ];
        let ch_sec_err = poll_btc_chain_health(
            MakerChain::BtcSignet,
            &e1,
            Some(&e2_err),
            NOW,
            false,
            &raw_urls,
        );
        assert!(!ch_sec_err.dual_rpc_ok);
        assert!(!ch_sec_err.program_immutable_ok);
        let joined = ch_sec_err.issues.join(" ");
        assert!(!joined.contains("SECRET55") && !joined.contains("MY_KEY_123456"), "{joined}");

        // 9. btc-mainnet (v0.6.0): refuses signet genesis, accepts dual healthy mainnet explorers, and refuses single-node mainnet!
        let ch_main_wrong_gen = poll_btc_chain_health(
            MakerChain::BtcMainnet,
            &e1,
            Some(&e2),
            NOW,
            true,
            &[],
        );
        assert!(!ch_main_wrong_gen.dual_rpc_ok);
        assert!(!ch_main_wrong_gen.program_immutable_ok);
        assert!(ch_main_wrong_gen.issues.iter().any(|i| i.contains("genesis hash")));

        let mut m1 = e1.clone();
        m1.genesis = BTC_MAINNET_GENESIS.to_string();
        let mut m2 = e2.clone();
        m2.genesis = BTC_MAINNET_GENESIS.to_string();
        let ch_main_ok = poll_btc_chain_health(
            MakerChain::BtcMainnet,
            &m1,
            Some(&m2),
            NOW,
            true,
            &[],
        );
        assert!(ch_main_ok.dual_rpc_ok, "{:?}", ch_main_ok.issues);
        assert!(ch_main_ok.program_immutable_ok, "{:?}", ch_main_ok.issues);
        assert!(ch_main_ok.issues.is_empty(), "{:?}", ch_main_ok.issues);

        let ch_main_single = poll_btc_chain_health(
            MakerChain::BtcMainnet,
            &m1,
            None,
            NOW,
            false,
            &[],
        );
        assert!(!ch_main_single.dual_rpc_ok);
        assert!(!ch_main_single.program_immutable_ok);
    }

    #[test]
    fn medium1_and_low1_btc_esplora_url_redacts_delimited_credentials_and_blocks_encoded_or_backslash_traversal() {
        // MEDIUM-1: credentials containing `#`, `/`, or missing `@` before path NEVER leak in
        // `validate_btc_esplora_url_basic` or `scrub_sensitive_urls`!
        let leaked_cases = [
            ("https://alice:TOPSECRET#1@mempool.space/signet/api", "TOPSECRET"),
            ("https://alice:TOPSECRET/x@mempool.space/signet/api", "TOPSECRET"),
            ("https://user:APIKEY/signet/api", "APIKEY"),
        ];
        for (url, needle) in leaked_cases {
            let err = validate_btc_esplora_url_basic("--btc-api", url).unwrap_err();
            assert!(
                !err.contains(needle),
                "validate_btc_esplora_url_basic leaked {needle} for {url}: {err}"
            );
            assert!(
                err.starts_with("<redacted-url>:"),
                "expected <redacted-url> prefix for {url}: {err}"
            );

            // Scrub with URL in `urls` list AND as an inline token in message AND scheme-stripped.
            let msg_inline = format!("transport failed connecting to {url} (timeout)");
            let scrubbed_listed = scrub_sensitive_urls(&msg_inline, &[url]);
            assert!(
                !scrubbed_listed.contains(needle),
                "scrub_sensitive_urls(listed) leaked {needle}: {scrubbed_listed}"
            );
            let scrubbed_unlisted = scrub_sensitive_urls(&msg_inline, &[]);
            assert!(
                !scrubbed_unlisted.contains(needle),
                "scrub_sensitive_urls(unlisted) leaked {needle}: {scrubbed_unlisted}"
            );
            let stripped = url.split_once("://").unwrap().1;
            let msg_stripped = format!("dial {stripped} failed");
            let scrubbed_stripped = scrub_sensitive_urls(&msg_stripped, &[url]);
            assert!(
                !scrubbed_stripped.contains(needle),
                "scrub_sensitive_urls(stripped) leaked {needle}: {scrubbed_stripped}"
            );
        }

        // LOW-1: reject `%` and `\` in path (blocks %2e%2e, %2f, and \..\ traversal)
        for bad_path in [
            "https://mempool.space/signet/%2e%2e/api",
            "https://mempool.space/signet/%2f/api",
            "https://mempool.space/signet/\\..\\api",
            "https://mempool.space/signet/api%20",
        ] {
            let err = validate_btc_esplora_url_basic("--btc-api", bad_path).unwrap_err();
            assert!(
                err.contains("backslashes") || err.contains("percent-encoded"),
                "expected backslash/percent refusal for {bad_path}: {err}"
            );
            let err_signet =
                validate_btc_esplora_url(MakerChain::BtcSignet, "--btc-api", bad_path).unwrap_err();
            assert!(
                err_signet.contains("backslashes") || err_signet.contains("percent-encoded"),
                "expected Signet refusal for {bad_path}: {err_signet}"
            );
        }
    }

    #[test]
    fn i1_unpinned_test_profiles_report_missing_htlc_addr_flags() {
        use crate::watch::{RpcError, ScriptedRpc};

        let fresh_ts = format!("0x{:x}", NOW - 10);
        let h100 = format!("0x{}", "ab".repeat(32));

        for (chain, chain_id_hex) in [
            (MakerChain::EthRehearsal, "0x7a69"),      // 31337
            (MakerChain::BaseSepolia, "0x14a34"),      // 84532
            (MakerChain::ArbitrumSepolia, "0x66eee"),  // 421614
        ] {
            let cid = chain_id_hex.to_string();
            let ts = fresh_ts.clone();
            let bh = h100.clone();
            let rpc = ScriptedRpc(move |method: &str, _params: &serde_json::Value| match method {
                "eth_chainId" => Ok(serde_json::json!(cid)),
                "eth_getBlockByNumber" => Ok(serde_json::json!({
                    "number": "0x64",
                    "hash": bh,
                    "timestamp": ts,
                })),
                other => Err(RpcError::Remote {
                    code: -32601,
                    message: format!("unexpected method {other}"),
                }),
            });

            // 1. Missing native HTLC flag names `--eth-htlc-addr`.
            let ch_native = poll_eth_chain_health_for_plan(
                chain,
                &rpc,
                None,
                EthHtlcCheckPlan {
                    check_native: true,
                    native_htlc_addr: None,
                    check_erc20: false,
                    erc20_htlc_addr: None,
                },
                NOW,
                false,
                &[],
            );
            assert!(ch_native.dual_rpc_ok, "{chain} native dual_rpc_ok: {:?}", ch_native.issues);
            assert!(!ch_native.program_immutable_ok, "{chain} native must fail closed");
            assert!(
                ch_native.issues.iter().any(|i| i.contains("--eth-htlc-addr")),
                "{chain} native missing --eth-htlc-addr diagnostic: {:?}",
                ch_native.issues
            );

            // 2. Missing ERC-20 HTLC flag names `--eth-erc20-htlc-addr`.
            let ch_erc20 = poll_eth_chain_health_for_plan(
                chain,
                &rpc,
                None,
                EthHtlcCheckPlan {
                    check_native: false,
                    native_htlc_addr: None,
                    check_erc20: true,
                    erc20_htlc_addr: None,
                },
                NOW,
                false,
                &[],
            );
            assert!(ch_erc20.dual_rpc_ok, "{chain} erc20 dual_rpc_ok: {:?}", ch_erc20.issues);
            assert!(!ch_erc20.program_immutable_ok, "{chain} erc20 must fail closed");
            assert!(
                ch_erc20.issues.iter().any(|i| i.contains("--eth-erc20-htlc-addr")),
                "{chain} erc20 missing --eth-erc20-htlc-addr diagnostic: {:?}",
                ch_erc20.issues
            );

            // 3. Both missing names both flags.
            let ch_both = poll_eth_chain_health_for_plan(
                chain,
                &rpc,
                None,
                EthHtlcCheckPlan {
                    check_native: true,
                    native_htlc_addr: None,
                    check_erc20: true,
                    erc20_htlc_addr: None,
                },
                NOW,
                false,
                &[],
            );
            assert!(!ch_both.program_immutable_ok);
            assert!(ch_both.issues.iter().any(|i| i.contains("--eth-htlc-addr")));
            assert!(ch_both.issues.iter().any(|i| i.contains("--eth-erc20-htlc-addr")));
        }
    }

    #[test]
    fn h1_live_l2_gas_oracles_op_stack_and_arbitrum_flow_into_pricing() {
        use super::super::config::{MakerAsset, MakerConfig};
        use super::super::pricing::{
            compute_quote_ladder_detailed, LadderContext, PricePair, QuoteSide, ReferencePrices,
            MAKER_L2_L1_DATA_FEE_FLOOR_WEI,
        };
        use crate::watch::{RpcError, ScriptedRpc};

        // 0. Probe payload & ABI encoding invariants
        let probe = representative_l2_probe_payload();
        assert_eq!(probe.len(), 600);
        assert!(probe.iter().all(|&b| b != 0), "L2 probe payload must have zero 0x00 bytes");
        let op_cd = encode_op_get_l1_fee_calldata();
        assert!(op_cd.starts_with("0x49948e0e00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000258"));
        assert_eq!(op_cd.len(), 1354);
        let arb_cd = encode_arb_gas_estimate_l1_calldata();
        assert!(arb_cd.starts_with("0x77d488a2000000000000000000000000a37960e5fc51a90ca397c5221bfb7422ebc77733000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000258"));
        assert_eq!(arb_cd.len(), 1482);

        let encode_u256 = |v: u128| format!("0x{:064x}", v);

        // 1. OP-Stack BaseMainnet: dual-RPC getL1Fee takes max and applies 2x padding;
        //    node1 reports 0.0002 ETH (2x = 0.0004 ETH), node2 reports 0.00045 ETH (2x = 0.0009 ETH = 900e12 wei > floor).
        let op1 = ScriptedRpc(move |method: &str, params: &Value| match method {
            "eth_gasPrice" => Ok(json!("0x989680")), // 0.01 gwei (10_000_000 wei)
            "eth_call" => {
                assert_eq!(params[0]["to"].as_str(), Some(OP_GAS_PRICE_ORACLE_ADDR));
                assert!(params[0]["data"].as_str().unwrap().starts_with("0x49948e0e"));
                assert_eq!(params[1].as_str(), Some("latest"));
                Ok(json!(encode_u256(200_000_000_000_000)))
            }
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let op2 = ScriptedRpc(move |method: &str, params: &Value| match method {
            "eth_gasPrice" => Ok(json!("0x1312d00")), // 0.02 gwei (20_000_000 wei)
            "eth_call" => {
                assert_eq!(params[0]["to"].as_str(), Some(OP_GAS_PRICE_ORACLE_ADDR));
                Ok(json!(encode_u256(450_000_000_000_000)))
            }
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let base_quote = poll_eth_gas_price_for_chain(
            MakerChain::BaseMainnet,
            &op1,
            Some(&op2),
            NOW,
            &[],
        )
        .expect("BaseMainnet live oracle must succeed");
        assert_eq!(base_quote.gas_price_wei, 20_000_000);
        assert_eq!(base_quote.l1_data_fee_wei, Some(900_000_000_000_000));

        // 2. ArbitrumMainnet: NodeInterface gasEstimateL1Component;
        //    gas_price = 1 gwei (1_000_000_000 wei) -> effective = 1.25 gwei (1_250_000_000 wei)
        //    node1 gasEstimateForL1 = 400_000 -> ceil(400_000 * 1.25) = 500_000 -> 500_000 * 1.25 gwei = 625e12 wei
        //    node2 gasEstimateForL1 = 600_001 -> ceil(600_001 * 1.25) = 750_002 -> 750_002 * 1.25 gwei = 937_502_500_000_000 wei (> floor)
        let arb_resp = |g: u64| format!("0x{:064x}{:064x}{:064x}", g, 100_000_000u128, 10_000_000_000u128);
        let arb1 = ScriptedRpc(move |method: &str, params: &Value| match method {
            "eth_gasPrice" => Ok(json!("0x3b9aca00")), // 1 gwei
            "eth_call" => {
                assert_eq!(params[0]["to"].as_str(), Some(ARB_NODE_INTERFACE_ADDR));
                assert!(params[0]["data"].as_str().unwrap().starts_with("0x77d488a2"));
                assert_eq!(params[1].as_str(), Some("latest"));
                Ok(json!(arb_resp(400_000)))
            }
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let arb2 = ScriptedRpc(move |method: &str, _params: &Value| match method {
            "eth_gasPrice" => Ok(json!("0x3b9aca00")), // 1 gwei
            "eth_call" => Ok(json!(arb_resp(600_001))),
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let arb_quote = poll_eth_gas_price_for_chain(
            MakerChain::ArbitrumMainnet,
            &arb1,
            Some(&arb2),
            NOW,
            &[],
        )
        .expect("ArbitrumMainnet live oracle must succeed");
        assert_eq!(arb_quote.gas_price_wei, 1_000_000_000);
        assert_eq!(arb_quote.l1_data_fee_wei, Some(937_502_500_000_000));

        // 3. Flow both live quotes directly into compute_quote_ladder_detailed and verify exact gas_reserved_wei!
        let prices = ReferencePrices {
            observed_at: NOW - 5,
            max_observed_at: NOW - 5,
            venue: "safetrade".to_string(),
            noid_usd: PricePair::new(100_000_000, 100_000_000).unwrap(),
            eth_usd: Some(PricePair::new(300_000_000_000, 300_000_000_000).unwrap()),
            sol_usd: None,
            btc_usd: None,
            usdt_usd: PricePair::usd_peg(),
            usdc_usd: PricePair::usd_peg(),
            usdt_usd_observed: true,
            usdc_usd_observed: true,
            usdt_quoted_without_usd_peg: false,
        };
        let run_ladder = |chain: MakerChain, asset: MakerAsset, gq| {
            let mut cfg = MakerConfig::default_single_market(
                chain,
                asset,
                "11".repeat(32),
                "22".repeat(32),
                None,
                300_000,
                2_880,
                100_000_000_000,
                20_000_000_000,
                26_500,
                1_000_000,
                300_000 + 2_880 * 30,
                26_500,
                100_000_000_000,
            )
            .unwrap();
            cfg.markets[0].buy_noid_enabled = true;
            cfg.markets[0].sell_noid_enabled = true;
            cfg.markets[0].skew_bps_per_10pct = 0;
            cfg.markets[0].base_spread_bps = 50;
            cfg.markets[0].tier_spread_step_bps = 0;
            cfg.markets[0].tiers_usd_cents = vec![50_000]; // $500
            cfg.validate().unwrap();
            let ctx = LadderContext {
                config: &cfg,
                prices: &prices,
                now_unix: NOW,
                last_noid_mid_e8: None,
                last_eth_mid_e8: None,
                last_sol_mid_e8: None,
                last_btc_mid_e8: None,
                current_noid_inventory_micro: 100_000_000_000,
                current_open_noid_micro: 0,
                vault_remaining_budget_micronoid: 100_000_000_000,
                vault_balance_micronoid: 101_000_000_000,
                disabled_chains: &[],
                disable_sell_noid: false,
                eth_gas: Some(gq),
                cost_terms: true,
            };
            compute_quote_ladder_detailed(&ctx).unwrap()
        };

        // BaseMainnet ETH SellNoid: 1_000_000 * 25_000_000 (1.25x of 0.02 gwei) + 900_000_000_000_000 = 925_000_000_000_000
        let base_out = run_ladder(MakerChain::BaseMainnet, MakerAsset::Eth, base_quote);
        let base_sell = base_out.quotes.iter().find(|q| q.side == QuoteSide::SellNoid).unwrap();
        assert_eq!(base_sell.gas_reserved_wei.as_deref(), Some("925000000000000"));

        // ArbitrumMainnet USDC BuyNoid: 3_750_000 * 1_250_000_000 + 937_502_500_000_000 = 5_625_002_500_000_000
        let arb_out = run_ladder(MakerChain::ArbitrumMainnet, MakerAsset::Usdc, arb_quote);
        let arb_buy = arb_out.quotes.iter().find(|q| q.side == QuoteSide::BuyNoid).unwrap();
        assert_eq!(arb_buy.gas_reserved_wei.as_deref(), Some("5625002500000000"));

        // 4. Mainnet fails CLOSED when L2 oracle RPC fails; Testnet fails SOFT to None (static floor).
        let no_eth_call = ScriptedRpc(|method: &str, _| match method {
            "eth_gasPrice" => Ok(json!("0x989680")),
            other => Err(RpcError::Remote { code: -32601, message: format!("unimplemented {other}") }),
        });
        assert!(poll_eth_gas_price_for_chain(MakerChain::BaseMainnet, &no_eth_call, None, NOW, &[]).is_err());
        assert!(poll_eth_gas_price_for_chain(MakerChain::ArbitrumMainnet, &no_eth_call, None, NOW, &[]).is_err());
        let base_sep = poll_eth_gas_price_for_chain(MakerChain::BaseSepolia, &no_eth_call, None, NOW, &[])
            .expect("BaseSepolia must fail soft to static floor when mock RPC lacks eth_call");
        assert_eq!(base_sep.l1_data_fee_wei, None);
        let arb_sep = poll_eth_gas_price_for_chain(MakerChain::ArbitrumSepolia, &no_eth_call, None, NOW, &[])
            .expect("ArbitrumSepolia must fail soft to static floor when mock RPC lacks eth_call");
        assert_eq!(arb_sep.l1_data_fee_wei, None);

        // 5. Arbitrum excessive gasEstimateForL1 (> 5_000_000) fails closed even on testnet!
        let arb_huge = ScriptedRpc(move |method: &str, _| match method {
            "eth_gasPrice" => Ok(json!("0x3b9aca00")),
            "eth_call" => Ok(json!(arb_resp(5_000_001))),
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let err = poll_eth_gas_price_for_chain(MakerChain::ArbitrumSepolia, &arb_huge, None, NOW, &[]).unwrap_err();
        assert!(err.contains("exceeds safety cap"), "{err}");

        // 6. Below-floor live OP-Stack value is clamped up to MAKER_L2_L1_DATA_FEE_FLOOR_WEI.
        let op_low = ScriptedRpc(move |method: &str, _| match method {
            "eth_gasPrice" => Ok(json!("0x989680")),
            "eth_call" => Ok(json!(encode_u256(1_000_000_000_000))), // 2x = 2e12 < 250e12 floor
            other => Err(RpcError::Remote { code: -32601, message: other.to_string() }),
        });
        let low_q = poll_eth_gas_price_for_chain(MakerChain::BaseMainnet, &op_low, None, NOW, &[]).unwrap();
        assert_eq!(low_q.l1_data_fee_wei, Some(MAKER_L2_L1_DATA_FEE_FLOOR_WEI));
    }
}
