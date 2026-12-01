//! Parano1d contract protocol and node health preflight (B3).
//!
//! Queries a Parano1d node over [`JsonRpc`] and fails closed unless:
//! - the authenticated contract runtime is available (`runtime_available == true`),
//! - the node's contract ABI matches `expected_abi` (default `3`),
//! - contracts are active at the next block (`active_at_next_block == true`),
//! - connected peer count meets `min_peers` (unless `allow_zero_peers` is set),
//! - and, when `paranoid_getNodeStatus` is available, the node reports `synced == true`
//!   (and healthy P2P unless `allow_zero_peers` is set).
//!
//! Field names match `vendor/parano1d/noid_rpc/src/object_types.rs` (`ObjectProtocolInfo`,
//! `ObjectClassLimits`) and `vendor/parano1d/noid_rpc/src/types.rs` (`NodeStatus`, `ChainInfo`).

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::watch::{JsonRpc, RpcError};

/// Expected Parano1d contract ABI version (`vendor/parano1d/docs/contracts/api.md`).
pub const EXPECTED_CONTRACT_ABI: u32 = 3;

/// Default minimum connected peer count required before starting a swap.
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
    #[serde(default)]
    pub next_block_time_seconds: Option<u64>,
    pub abi_version: u32,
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

/// Configurable thresholds for [`evaluate_preflight`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightOptions {
    pub expected_abi: u32,
    pub min_peers: u64,
    pub allow_zero_peers: bool,
}

impl Default for PreflightOptions {
    fn default() -> Self {
        Self {
            expected_abi: EXPECTED_CONTRACT_ABI,
            min_peers: DEFAULT_MIN_PEERS,
            allow_zero_peers: false,
        }
    }
}

/// Result of [`evaluate_preflight`]. `ok == true` if and only if `reasons` is empty.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightReport {
    pub ok: bool,
    pub reasons: Vec<String>,
    pub protocol: ContractProtocolInfo,
    pub peer_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_status: Option<NodeStatusInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chain_info: Option<ChainInfoSummary>,
}

fn decode<T: DeserializeOwned>(method: &str, v: serde_json::Value) -> Result<T, RpcError> {
    serde_json::from_value(v).map_err(|e| RpcError::Decode(format!("{method}: {e}")))
}

fn is_method_unavailable(err: &RpcError) -> bool {
    match err {
        RpcError::Remote { code: -32601, .. } => true,
        RpcError::Remote { message, .. } => {
            message.to_ascii_lowercase().contains("method not found")
        }
        RpcError::Fixture(_) => true,
        _ => false,
    }
}

fn call_optional<T: DeserializeOwned>(
    rpc: &dyn JsonRpc,
    method: &str,
) -> Result<Option<T>, RpcError> {
    match rpc.call(method, json!([])) {
        Ok(v) => decode(method, v).map(Some),
        Err(e) if is_method_unavailable(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Evaluate Parano1d contract protocol readiness and node health.
///
/// Fails closed (`ok = false` with plain-English `reasons`) on any missing capability, ABI
/// mismatch, inactive contract activation height, insufficient peers (unless `allow_zero_peers`),
/// or unsynced/unhealthy node status. Malformed JSON or transport failures return `Err(RpcError)`.
pub fn evaluate_preflight(
    rpc: &dyn JsonRpc,
    opts: &PreflightOptions,
) -> Result<PreflightReport, RpcError> {
    let protocol: ContractProtocolInfo = decode(
        "paranoid_getContractProtocol",
        rpc.call("paranoid_getContractProtocol", json!([]))?,
    )?;
    let peer_count: u64 = decode(
        "paranoid_getPeerCount",
        rpc.call("paranoid_getPeerCount", json!([]))?,
    )?;
    let node_status: Option<NodeStatusInfo> = call_optional(rpc, "paranoid_getNodeStatus")?;
    let chain_info: Option<ChainInfoSummary> = call_optional(rpc, "paranoid_getChainInfo")?;

    let mut reasons = Vec::new();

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

    if !opts.allow_zero_peers && peer_count < opts.min_peers {
        reasons.push(format!(
            "connected peer count ({peer_count}) is below minimum required ({})",
            opts.min_peers
        ));
    }

    if let Some(st) = &node_status {
        if !st.synced {
            let stage = st.sync_stage.as_deref().unwrap_or("unknown");
            reasons.push(format!(
                "node is still syncing and not ready (synced=false, sync_stage={stage})"
            ));
        }
        if st.p2p_healthy == Some(false) && !opts.allow_zero_peers {
            reasons.push(
                "node P2P subsystem reports unhealthy (p2p_healthy = false)".to_string(),
            );
        }
    }

    Ok(PreflightReport {
        ok: reasons.is_empty(),
        reasons,
        protocol,
        peer_count,
        node_status,
        chain_info,
    })
}
