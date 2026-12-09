//! Parano1d contract protocol and node health preflight (B3).
//!
//! Queries a Parano1d node over [`JsonRpc`] and fails closed unless ALL required checks pass:
//! - `paranoid_getContractProtocol`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`, and
//!   `paranoid_getChainInfo` all succeed (never silently skipped on `-32601` or missing fixtures),
//! - the authenticated contract runtime is available (`runtime_available == true`),
//! - the node's contract ABI matches `expected_abi` (`u16`, default `3`),
//! - protocol geometry is self-consistent (`instructions == 16`, `persistent_registers == 2`,
//!   `1..=16` classes with at least one usable class, `tip_height < u64::MAX`,
//!   `next_block_time_seconds > 0`, and `active_at_next_block` consistent with `activation_height`),
//! - the chain has reached v2.1 / owner-authorization V4 maturity
//!   (`tip_height >= crate::params::TRIAL_START_HEIGHT` = `279,388`, unless `allow_pre_v2_1`),
//! - connected and dispatchable peer counts meet `min_peers.max(1)` and `p2p_healthy == Some(true)`
//!   (unless `allow_zero_peers` is set),
//! - `node_status.synced == true`, `isolated_mining != Some(true)`, and `testnet != Some(true)`
//!   (unless `allow_testnet` is set),
//! - `chain_info` is consistent with `protocol.tip_height` (`|diff| <= 1`), has a valid 64-hex
//!   `best_hash`, `log_slots` in `24..=32`, and `active_slot_count <= 2^log_slots`.
//!
//! Additionally queries optional fee/mempool telemetry (`paranoid_estimateFeeDetailed [1, 1]`
//! and `paranoid_getMempoolStats []`) when available, surfacing state occupancy and fee pressure
//! without breaking minimal fixtures.
//!
//! Field names match `vendor/parano1d/noid_rpc/src/object_types.rs` (`ObjectProtocolInfo`,
//! `ObjectClassLimits`) and `vendor/parano1d/noid_rpc/src/types.rs` (`NodeStatus`, `ChainInfo`,
//! `FeeEstimate`, `MempoolStats`).

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::engine::MAX_NOID_TIP_LAG_S;
use crate::params::TRIAL_START_HEIGHT;
use crate::watch::{JsonRpc, RpcError};

use super::{normalize_fixed_hex, system_now_unix};

/// Maximum permitted future timestamp skew for a tip block header (seconds, 2 hours).
pub const MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS: u64 = 7_200;

/// Expected Parano1d contract ABI version (`vendor/parano1d/docs/contracts/api.md`).
pub const EXPECTED_CONTRACT_ABI: u16 = 3;

/// Expected contract integer-program instruction count (`noid_tx::experimental_object::PROGRAM_STEPS`).
pub const EXPECTED_PROGRAM_INSTRUCTIONS: usize = 16;

/// Expected persistent state register count (`ObjectProtocolInfo::persistent_registers`).
pub const EXPECTED_PERSISTENT_REGISTERS: usize = 2;

/// Maximum number of contract proof classes accepted from `paranoid_getContractProtocol`.
pub const MAX_CONTRACT_CLASSES: usize = 16;

/// Consensus slot-space depth bounds (`LOG_SLOTS_GENESIS..=LOG_SLOTS_MAX`).
pub const MIN_LOG_SLOTS: u32 = 24;
pub const MAX_LOG_SLOTS: u32 = 32;

/// Default minimum connected/dispatchable peer count required before starting a swap.
pub const DEFAULT_MIN_PEERS: u64 = 1;

/// Per-block proof class limits from `paranoid_getContractProtocol` (`ObjectClassLimits`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContractClassLimits {
    pub class: String,
    pub pages: usize,
    pub live_inputs: usize,
    pub contract_calls: usize,
}

/// Wire response of `paranoid_getContractProtocol` (`ObjectProtocolInfo`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContractProtocolInfo {
    pub tip_height: u64,
    #[serde(default)]
    pub activation_height: Option<u64>,
    pub active_at_next_block: bool,
    pub runtime_available: bool,
    pub next_block_time_seconds: u64,
    pub abi_version: u16,
    pub instructions: usize,
    pub persistent_registers: usize,
    pub classes: Vec<ContractClassLimits>,
}

/// Partial wire response of `paranoid_getNodeStatus` (`NodeStatus`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeStatusInfo {
    pub synced: bool,
    #[serde(default)]
    pub sync_stage: Option<String>,
    #[serde(default)]
    pub testnet: Option<bool>,
    #[serde(default)]
    pub mining: Option<bool>,
    #[serde(default)]
    pub mining_ready: Option<bool>,
    #[serde(default)]
    pub isolated_mining: Option<bool>,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub p2p_healthy: Option<bool>,
    #[serde(default)]
    pub p2p_connected_peers: Option<usize>,
    #[serde(default)]
    pub p2p_dispatchable_peers: Option<usize>,
}

/// Partial wire response of `paranoid_getChainInfo` (`ChainInfo`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChainInfoSummary {
    pub height: u64,
    pub best_hash: String,
    #[serde(default)]
    pub difficulty_target: Option<String>,
    #[serde(default)]
    pub active_slot_count: Option<u64>,
    #[serde(default)]
    pub log_slots: Option<u32>,
    #[serde(default)]
    pub circulating_supply_micronoid: Option<String>,
}

/// Computed UTXO state-slot occupancy metrics derived from `ChainInfoSummary`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StateOccupancyInfo {
    pub active_slot_count: u64,
    pub log_slots: u32,
    pub capacity: u64,
    /// Occupancy ratio in basis points (`0..=10_000`, where `7_500` = `75.00%`).
    pub occupancy_bps: u64,
    /// Warning tier: `"normal"`, `"elevated_50pct"`, `"expansion_75pct"`, or `"critical_90pct"`.
    pub warning_tier: String,
}

/// Optional fee telemetry from `paranoid_estimateFeeDetailed [1, 1]`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeeTelemetry {
    pub fee_micronoid: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_floor: Option<u64>,
}

#[derive(Deserialize)]
struct FeeEstimateWire {
    fee_micronoid: u64,
    #[serde(default)]
    breakdown: Option<FeeBreakdownWire>,
}

#[derive(Deserialize)]
struct FeeBreakdownWire {
    #[serde(default)]
    required_total: Option<u64>,
    #[serde(default)]
    relay_floor: Option<u64>,
}

/// Optional mempool telemetry from `paranoid_getMempoolStats []`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MempoolTelemetry {
    pub size: usize,
    pub capacity: usize,
    pub fee_floor: u64,
}

/// Configurable thresholds and explicit opt-ins for [`evaluate_preflight`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightOptions {
    pub expected_abi: u16,
    pub min_peers: u64,
    pub allow_zero_peers: bool,
    #[serde(default)]
    pub allow_testnet: bool,
    #[serde(default)]
    pub allow_pre_v2_1: bool,
}

impl Default for PreflightOptions {
    fn default() -> Self {
        Self {
            expected_abi: EXPECTED_CONTRACT_ABI,
            min_peers: DEFAULT_MIN_PEERS,
            allow_zero_peers: false,
            allow_testnet: false,
            allow_pre_v2_1: false,
        }
    }
}

#[derive(Deserialize)]
struct TipBlockHeaderWire {
    timestamp: u64,
    #[serde(default)]
    height: Option<u64>,
    #[serde(default)]
    hash: Option<String>,
}

/// Result of [`evaluate_preflight`]. `ok == true` if and only if `reasons` is empty.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightReport {
    pub ok: bool,
    pub reasons: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    pub protocol: ContractProtocolInfo,
    pub peer_count: u64,
    pub node_status: NodeStatusInfo,
    pub chain_info: ChainInfoSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_header_timestamp: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_occupancy: Option<StateOccupancyInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_telemetry: Option<FeeTelemetry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mempool_telemetry: Option<MempoolTelemetry>,
}

fn decode<T: DeserializeOwned>(method: &str, v: serde_json::Value) -> Result<T, RpcError> {
    serde_json::from_value(v).map_err(|e| RpcError::Decode(format!("{method}: {e}")))
}

fn is_optional_telemetry_absent(err: &RpcError) -> bool {
    match err {
        RpcError::Remote { code: -32601, .. } => true,
        RpcError::Remote { message, .. } => {
            message.to_ascii_lowercase().contains("method not found")
        }
        RpcError::Fixture(_) => true,
        _ => false,
    }
}

fn call_optional_telemetry<T: DeserializeOwned>(
    rpc: &dyn JsonRpc,
    method: &str,
    params: serde_json::Value,
) -> Result<Option<T>, RpcError> {
    match rpc.call(method, params) {
        Ok(v) => decode(method, v).map(Some),
        Err(e) if is_optional_telemetry_absent(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Evaluate Parano1d contract protocol readiness and node health.
///
/// Fails closed (`ok = false` with plain-English `reasons`) on any missing capability, ABI
/// mismatch, protocol geometry inconsistency, pre-v2.1 maturity height (unless `allow_pre_v2_1`),
/// testnet or isolated-mining node, inactive contract activation height, insufficient connected or
/// dispatchable peers / unhealthy P2P (unless `allow_zero_peers`), unsynced node status, stale tip
/// block header timestamp (whenever `paranoid_getBlockHeader` is available), or inconsistent chain
/// info. Missing required RPC methods (`paranoid_getNodeStatus`, `paranoid_getChainInfo`, etc.),
/// malformed JSON, or transport failures return `Err(RpcError)`.
pub fn evaluate_preflight(
    rpc: &dyn JsonRpc,
    opts: &PreflightOptions,
) -> Result<PreflightReport, RpcError> {
    evaluate_preflight_with_freshness(rpc, opts, false, None)
}

/// Evaluate Parano1d contract protocol readiness, node health, and tip block header timestamp
/// freshness (`paranoid_getBlockHeader(chain_info.height)`).
///
/// When `require_fresh_tip == true`, a missing/null `paranoid_getBlockHeader` response also fails
/// closed (`ok = false`), preventing a frozen or eclipsed node from bypassing F5 freshness checks.
pub fn evaluate_preflight_with_freshness(
    rpc: &dyn JsonRpc,
    opts: &PreflightOptions,
    require_fresh_tip: bool,
    now_unix: Option<u64>,
) -> Result<PreflightReport, RpcError> {
    // All four core methods are REQUIRED — fail closed on -32601, Fixture, Transport, or Decode.
    let protocol: ContractProtocolInfo = decode(
        "paranoid_getContractProtocol",
        rpc.call("paranoid_getContractProtocol", json!([]))?,
    )?;
    let peer_count: u64 = decode(
        "paranoid_getPeerCount",
        rpc.call("paranoid_getPeerCount", json!([]))?,
    )?;
    let node_status: NodeStatusInfo = decode(
        "paranoid_getNodeStatus",
        rpc.call("paranoid_getNodeStatus", json!([]))?,
    )?;
    let chain_info: ChainInfoSummary = decode(
        "paranoid_getChainInfo",
        rpc.call("paranoid_getChainInfo", json!([]))?,
    )?;

    // Truly optional fee/mempool telemetry (never breaks fixtures that omit them; still fails on bad JSON/transport).
    let fee_telemetry = call_optional_telemetry::<FeeEstimateWire>(
        rpc,
        "paranoid_estimateFeeDetailed",
        json!([1, 1]),
    )?
    .map(|w| FeeTelemetry {
        fee_micronoid: w.fee_micronoid,
        required_total: w.breakdown.as_ref().and_then(|b| b.required_total),
        relay_floor: w.breakdown.as_ref().and_then(|b| b.relay_floor),
    });
    let mempool_telemetry = call_optional_telemetry::<MempoolTelemetry>(
        rpc,
        "paranoid_getMempoolStats",
        json!([]),
    )?;

    let mut reasons = Vec::new();
    let mut warnings = Vec::new();

    // 1. Contract protocol availability, ABI, geometry, and activation consistency.
    if !protocol.runtime_available {
        reasons.push(
            "contract runtime is unavailable (runtime_available = false): node cannot prove or verify contract calls"
                .to_string(),
        );
    }

    if protocol.abi_version != opts.expected_abi {
        reasons.push(format!(
            "contract ABI version mismatch: node reports ABI {}, expected ABI {}",
            protocol.abi_version, opts.expected_abi
        ));
    }

    if protocol.tip_height == u64::MAX {
        reasons.push("protocol tip_height is u64::MAX (next block height overflows)".to_string());
    }

    if protocol.instructions != EXPECTED_PROGRAM_INSTRUCTIONS {
        reasons.push(format!(
            "unexpected contract instruction count: node reports {}, expected {EXPECTED_PROGRAM_INSTRUCTIONS}",
            protocol.instructions
        ));
    }

    if protocol.persistent_registers != EXPECTED_PERSISTENT_REGISTERS {
        reasons.push(format!(
            "unexpected persistent register count: node reports {}, expected {EXPECTED_PERSISTENT_REGISTERS}",
            protocol.persistent_registers
        ));
    }

    if protocol.next_block_time_seconds == 0 {
        reasons.push(
            "invalid next_block_time_seconds = 0 reported by paranoid_getContractProtocol"
                .to_string(),
        );
    }

    if protocol.classes.is_empty() {
        reasons.push("contract protocol reports zero proof classes".to_string());
    } else if protocol.classes.len() > MAX_CONTRACT_CLASSES {
        reasons.push(format!(
            "contract protocol reports {} proof classes, exceeding maximum {MAX_CONTRACT_CLASSES}",
            protocol.classes.len()
        ));
    } else if !protocol
        .classes
        .iter()
        .any(|c| c.pages > 0 && c.live_inputs > 0 && c.contract_calls > 0)
    {
        reasons.push(
            "no contract proof class reports positive pages, live_inputs, and contract_calls"
                .to_string(),
        );
    }

    if !protocol.active_at_next_block {
        let act = match protocol.activation_height {
            Some(h) => format!("activation_height={h}"),
            None => "activation_height=none".to_string(),
        };
        reasons.push(format!(
            "contract protocol is not active at the next block (tip_height={}, {act})",
            protocol.tip_height
        ));
    }

    if let Some(next_h) = protocol.tip_height.checked_add(1) {
        match protocol.activation_height {
            Some(act) => {
                let expected_active = next_h >= act;
                if protocol.active_at_next_block != expected_active {
                    reasons.push(format!(
                        "inconsistent contract activation state: active_at_next_block={} but next_height={} vs activation_height={act}",
                        protocol.active_at_next_block, next_h
                    ));
                }
            }
            None if protocol.active_at_next_block => {
                reasons.push(
                    "inconsistent contract activation state: active_at_next_block=true but activation_height is null"
                        .to_string(),
                );
            }
            None => {}
        }
    }

    // 2. v2.1 / owner-authorization V4 maturity gate.
    if !opts.allow_pre_v2_1 && protocol.tip_height < TRIAL_START_HEIGHT {
        reasons.push(format!(
            "node tip_height ({}) is below v2.1 / owner-auth V4 maturity height ({TRIAL_START_HEIGHT}); pass --allow-pre-v2-1 only for pre-v2.1 testing",
            protocol.tip_height
        ));
    }

    // 3. Node sync, network profile, isolated mining, and P2P checks.
    if !node_status.synced {
        let stage = node_status.sync_stage.as_deref().unwrap_or("unknown");
        reasons.push(format!(
            "node is still syncing and not ready (synced=false, sync_stage={stage})"
        ));
    }

    if !opts.allow_testnet && node_status.testnet == Some(true) {
        reasons.push(
            "node reports testnet=true (isolated test network); pass --allow-testnet only when intentionally targeting testnet"
                .to_string(),
        );
    }

    if node_status.isolated_mining == Some(true) {
        reasons.push(
            "node reports isolated_mining=true (peer quorum bypassed); refusing isolated node"
                .to_string(),
        );
    }

    if !opts.allow_zero_peers {
        let effective_min_peers = opts.min_peers.max(1);
        if peer_count < effective_min_peers {
            reasons.push(format!(
                "connected peer count ({peer_count}) is below minimum required ({effective_min_peers})"
            ));
        }
        if node_status.p2p_healthy != Some(true) {
            reasons.push(format!(
                "node P2P subsystem is not confirmed healthy (p2p_healthy={:?})",
                node_status.p2p_healthy
            ));
        }
        if let Some(dispatchable) = node_status.p2p_dispatchable_peers {
            if (dispatchable as u64) < effective_min_peers {
                reasons.push(format!(
                    "dispatchable peer count ({dispatchable}) is below minimum required ({effective_min_peers})"
                ));
            }
        }
    }

    // 4. Chain info consistency, best_hash, slot geometry, and occupancy warning tiers.
    let height_skew = protocol.tip_height.abs_diff(chain_info.height);
    if height_skew > 1 {
        reasons.push(format!(
            "tip height mismatch between paranoid_getContractProtocol ({}) and paranoid_getChainInfo ({}) (skew={height_skew} > 1)",
            protocol.tip_height, chain_info.height
        ));
    }

    let norm_best_hash = match normalize_fixed_hex("chain_info.best_hash", &chain_info.best_hash, 32)
    {
        Ok(h) => Some(h),
        Err(e) => {
            reasons.push(format!("invalid chain_info.best_hash: {e}"));
            None
        }
    };

    // 5. Tip block header timestamp freshness (F5 / C-8): query `paranoid_getBlockHeader(chain_info.height)`.
    let mut tip_header_timestamp: Option<u64> = None;
    match rpc.call("paranoid_getBlockHeader", json!([chain_info.height])) {
        Ok(v) if v.is_null() => {
            if require_fresh_tip {
                reasons.push(format!(
                    "paranoid_getBlockHeader({}) returned null; cannot verify tip block timestamp freshness (F5)",
                    chain_info.height
                ));
            }
        }
        Ok(v) => {
            let hdr: TipBlockHeaderWire = decode("paranoid_getBlockHeader", v)?;
            if let Some(h) = hdr.height {
                if h != chain_info.height {
                    reasons.push(format!(
                        "paranoid_getBlockHeader({}) returned mismatched height {h}",
                        chain_info.height
                    ));
                }
            }
            if let (Some(raw_hash), Some(best_hash)) = (hdr.hash.as_deref(), norm_best_hash.as_deref()) {
                match normalize_fixed_hex("tip_header.hash", raw_hash, 32) {
                    Ok(hdr_hash) if hdr_hash != best_hash => {
                        reasons.push(format!(
                            "paranoid_getBlockHeader({}) hash {hdr_hash} does not match chain_info.best_hash {best_hash}",
                            chain_info.height
                        ));
                    }
                    Ok(_) => {}
                    Err(e) => reasons.push(format!("invalid tip header hash: {e}")),
                }
            }
            tip_header_timestamp = Some(hdr.timestamp);
            let now = now_unix.unwrap_or_else(system_now_unix);
            let lag = now.saturating_sub(hdr.timestamp);
            if hdr.timestamp == 0 {
                reasons.push(
                    "tip block header timestamp is 0; node clock/header freshness invalid (F5)"
                        .to_string(),
                );
            } else if lag > MAX_NOID_TIP_LAG_S {
                reasons.push(format!(
                    "tip block header timestamp {} trails wall clock {} by {lag} s (limit {MAX_NOID_TIP_LAG_S} s): node lags (F5)",
                    hdr.timestamp, now
                ));
            } else if hdr.timestamp > now.saturating_add(MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS) {
                reasons.push(format!(
                    "tip block header timestamp {} is more than {MAX_PREFLIGHT_FUTURE_TIP_SKEW_SECS} s ahead of wall clock {} (F5)",
                    hdr.timestamp, now
                ));
            }
        }
        Err(e) if is_optional_telemetry_absent(&e) => {
            if require_fresh_tip {
                reasons.push(
                    "paranoid_getBlockHeader unavailable; cannot verify tip block timestamp freshness (F5)"
                        .to_string(),
                );
            }
        }
        Err(e) => return Err(e),
    }

    let mut state_occupancy = None;
    match (chain_info.log_slots, chain_info.active_slot_count) {
        (Some(log_slots), Some(active)) => {
            if !(MIN_LOG_SLOTS..=MAX_LOG_SLOTS).contains(&log_slots) {
                reasons.push(format!(
                    "chain_info.log_slots ({log_slots}) is outside consensus bounds {MIN_LOG_SLOTS}..={MAX_LOG_SLOTS}"
                ));
            } else {
                let capacity_u128 = 1u128 << log_slots;
                if (active as u128) > capacity_u128 {
                    reasons.push(format!(
                        "chain_info.active_slot_count ({active}) exceeds capacity 2^{log_slots} ({capacity_u128})"
                    ));
                } else {
                    let occupancy_bps = ((active as u128) * 10_000 / capacity_u128) as u64;
                    let warning_tier = if occupancy_bps >= 9_000 {
                        warnings.push(format!(
                            "critical state-slot occupancy: {}.{:02}% ({active}/{capacity_u128}, >=90% tier; fees near maximum multiplier)",
                            occupancy_bps / 100,
                            occupancy_bps % 100
                        ));
                        "critical_90pct"
                    } else if occupancy_bps >= 7_500 {
                        warnings.push(format!(
                            "high state-slot occupancy: {}.{:02}% ({active}/{capacity_u128}, >=75% expansion threshold)",
                            occupancy_bps / 100,
                            occupancy_bps % 100
                        ));
                        "expansion_75pct"
                    } else if occupancy_bps >= 5_000 {
                        warnings.push(format!(
                            "elevated state-slot occupancy: {}.{:02}% ({active}/{capacity_u128}, >=50% tier)",
                            occupancy_bps / 100,
                            occupancy_bps % 100
                        ));
                        "elevated_50pct"
                    } else {
                        "normal"
                    };
                    state_occupancy = Some(StateOccupancyInfo {
                        active_slot_count: active,
                        log_slots,
                        capacity: capacity_u128 as u64,
                        occupancy_bps,
                        warning_tier: warning_tier.to_string(),
                    });
                }
            }
        }
        (None, _) => {
            reasons.push("chain_info missing required log_slots field".to_string());
        }
        (_, None) => {
            reasons.push("chain_info missing required active_slot_count field".to_string());
        }
    }

    Ok(PreflightReport {
        ok: reasons.is_empty(),
        reasons,
        warnings,
        protocol,
        peer_count,
        node_status,
        chain_info,
        tip_header_timestamp,
        state_occupancy,
        fee_telemetry,
        mempool_telemetry,
    })
}
