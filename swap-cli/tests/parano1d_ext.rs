//! Offline integration & adversarial regression tests for Part B Parano1d protocol extensions
//! (`swap_cli::parano1d_ext`):
//! - B3: `preflight` (protocol, v2.1 maturity, node health, P2P, chain/occupancy consistency)
//! - B2: `receipts` (binary `O1OBJRC4`/`O1OBJRC5` parsing, real `ObjectReceiptResult` wire parity,
//!   value conservation, portable `.noid-receipt.json` archives)
//! - B4a: `proof_pool` (Argon2id + XChaCha20-Poly1305 encryption at rest, `HashlockRegistry` + T9
//!   anti-reuse, zkVM receipt verification gate, `0600`/`0700`/symlink/hardlink hardening, atomic
//!   burn-before-return)
//! - B6: `mempool_diag` (secondary non-authoritative Noidium mempool diagnostic, strict URL/timeout/
//!   duplicate/null-fallback/stderr-redaction checks)
//! - CLI binary tests for `noid-preflight`, `noid-receipt`, `proof-pool`, `noid-mempool-diag`, and
//!   top-level `USAGE`.

#[path = "common/home.rs"]
mod home;

use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::{applications, ObjectOpening};
use noid_tx::{Transaction, TxBody, TxInput, TxOutput};
use serde_json::{json, Value};

use swap_cli::client::stock::{CommandRunner, Step, StepOutput, StockError};
use swap_cli::parano1d_ext::mempool_diag::{
    build_curl_request_plan, fetch_noidium_contract_mempool, parse_noidium_contract_mempool,
    should_send_noidium_api_key, validate_https_url, MempoolDiagError, MempoolDiagReport,
    DEFAULT_DIAG_TIMEOUT, MAX_MEMPOOL_DIAG_BODY_BYTES, MAX_NOIDIUM_API_KEY_BYTES,
    MEMPOOL_DIAG_ADVISORY,
};
use swap_cli::parano1d_ext::preflight::{evaluate_preflight, PreflightOptions};
use swap_cli::parano1d_ext::proof_pool::{
    insert_entry, peek_check, pool_status, pop_next, prune_consumed, EquivVerifyMode,
    PoolAccessOptions, PoolInsertInput, PoolInsertOptions, ProofPoolError, POOL_INDEX_FILE,
    POOL_SCHEMA,
};
use swap_cli::parano1d_ext::receipts::{
    export_object_receipt, import_object_receipt, list_object_receipts, parse_contract_receipt_bytes,
    parse_contract_receipt_hex, validate_receipt_hex, verify_object_receipt, watch_object,
    PortableContractReceipt, ReceiptError, MAX_CONTRACT_RECEIPT_BYTES, MAX_CONTRACT_RECEIPT_HEX,
    PORTABLE_RECEIPT_SCHEMA, RECEIPT_FIXED_BYTES,
};
use swap_cli::params::{EQUIV_IMAGE_ID, TRIAL_START_HEIGHT};
use swap_cli::secret::{Secret, Variant};
use swap_cli::swapfile::{HashlockRegistry, KdfParams, Passphrase};
use swap_cli::watch::{RpcError, ScriptedRpc};

fn bin() -> Command {
    home::isolated_bin()
}

fn run_bin(cmd: &mut Command) -> (bool, String, String) {
    let out = cmd.output().expect("run swap-cli");
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn test_passphrase() -> Passphrase {
    Passphrase::new("correct-horse-battery-staple-99")
}

fn sample_txid_hex(byte: u8) -> String {
    hex::encode([byte; 32])
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// Build a real canonical `O1OBJRC4` or `O1OBJRC5` binary contract receipt using `noid_chain` +
/// `noid_tx` (identical byte layout to `vendor/parano1d/noid_block/src/contract_receipt.rs`).
struct RealReceiptFixture {
    opening: ObjectOpening,
    opening_hex: String,
    successor_opening: Option<ObjectOpening>,
    receipt_bytes: Vec<u8>,
    receipt_hex: String,
    txid: String,
    height: u64,
    block_hash: String,
    terminal: bool,
    authority: String,
    input_micronoid: u64,
    fee_micronoid: u64,
    retained_micronoid: u64,
    payout_address: Option<String>,
    payout_micronoid: Option<u64>,
}

fn build_real_receipt_fixture(
    seed_byte: u8,
    height: u64,
    terminal: bool,
    descendant_count: usize,
) -> RealReceiptFixture {
    let owner = Address([seed_byte; 32]);
    let recovery = Address([seed_byte.wrapping_add(1); 32]);
    let payee = Address([seed_byte.wrapping_add(2); 32]);

    let (opening, page, input_amt, fee_amt) = if terminal {
        let opening = applications::timelocked_vault(owner, 0, 50_000);
        let input = TxInput {
            slot_index: 7,
            amount: 10_000_000,
            creation_id: 42,
        };
        let page = opening
            .build_call(input, 99, 50_000, [0x11; 32], height, true)
            .unwrap();
        (opening, page, input.amount, 50_000u64)
    } else {
        let opening = applications::allowance_wallet(
            owner,
            recovery,
            Some(payee),
            height + 1_000,
            50_000,
            500_000,
            1_000_000,
        );
        let input = TxInput {
            slot_index: 7,
            amount: 10_000_000,
            creation_id: 42,
        };
        let payout = TxOutput {
            slot_index: 100,
            amount: 250_000,
            owner: payee,
        };
        let page = opening
            .build_payment(input, 99, 20_000, [0x22; 32], height, payout)
            .unwrap();
        (opening, page, input.amount, 20_000u64)
    };

    let checked = opening.check_call(&page, height).unwrap();
    let successor_opening = (!checked.terminal).then(|| opening.successor(checked.next));

    let mut coinbase = TxBody {
        epoch_anchor: [0; 32],
        fee: 0,
        input_owner: Address([0; 32]),
        inputs: [TxInput::dummy(); noid_tx::TX_INPUTS],
        outputs: [TxOutput::dummy(); noid_tx::TX_OUTPUTS],
        validity_bitmap: noid_tx::output_bitmap_bit(0),
        is_coinbase: true,
    };
    coinbase.outputs[0] = TxOutput {
        slot_index: 0,
        amount: 16_000_000,
        owner,
    };
    let transactions = vec![Transaction::new(coinbase), Transaction::new(page.body.clone())];
    let ids: Vec<[u8; 32]> =
        noid_chain::block::native_assets::try_compute_logical_txids_at(&transactions, height)
            .unwrap()
            .into_iter()
            .map(|id| id.0)
            .collect();
    let tx_index = 1usize;
    let tx_count = ids.len();
    let path = noid_chain::tx_tree::path_from_hashes(&ids, tx_index);

    let epoch_header = noid_chain::consensus::genesis_header();
    let mut header = epoch_header;
    header.height = height;
    header.timestamp = 1_795_000_000;
    header.difficulty_target = [0xff; 32];
    header.tx_root = noid_chain::block::compute_tx_root(&transactions);

    let mut descendants = Vec::with_capacity(descendant_count);
    let mut parent = header;
    for _ in 0..descendant_count {
        let mut child = parent;
        child.height += 1;
        child.prev_block_hash = noid_chain::block_id(&parent);
        descendants.push(child);
        parent = child;
    }

    let terminal_payload = b"mock-recursive-history-step-terminal-proof".to_vec();
    let mut bytes = Vec::new();
    bytes.extend_from_slice(if descendants.is_empty() {
        b"O1OBJRC4"
    } else {
        b"O1OBJRC5"
    });
    let opening_bytes = opening.to_bytes().unwrap();
    bytes.extend_from_slice(&opening_bytes);
    bytes.extend_from_slice(&page.to_bytes().unwrap());
    bytes.extend_from_slice(&header.to_bytes());
    bytes.extend_from_slice(&epoch_header.to_bytes());
    bytes.extend_from_slice(&(tx_index as u16).to_le_bytes());
    bytes.extend_from_slice(&(tx_count as u16).to_le_bytes());
    for sibling in path {
        bytes.extend_from_slice(&sibling);
    }
    if !descendants.is_empty() {
        bytes.extend_from_slice(&(descendants.len() as u16).to_le_bytes());
        for d in &descendants {
            bytes.extend_from_slice(&d.to_bytes());
        }
    }
    bytes.extend_from_slice(&(terminal_payload.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&terminal_payload);

    let txid = hex::encode(noid_tx::hash_paged_spend(std::slice::from_ref(&page)).unwrap().0);
    let block_hash = hex::encode(noid_chain::block_id(&header));
    let retained_micronoid = if checked.terminal {
        0
    } else {
        page.body.outputs[0].amount
    };
    let paid = &page.body.outputs[usize::from(!checked.terminal)];
    let (payout_address, payout_micronoid) = if paid.amount != 0 {
        (Some(paid.owner.to_bech32()), Some(paid.amount))
    } else {
        (None, None)
    };

    RealReceiptFixture {
        opening,
        opening_hex: hex::encode(opening_bytes),
        successor_opening,
        receipt_hex: hex::encode(&bytes),
        receipt_bytes: bytes,
        txid,
        height,
        block_hash,
        terminal: checked.terminal,
        authority: checked.authority.to_bech32(),
        input_micronoid: input_amt,
        fee_micronoid: fee_amt,
        retained_micronoid,
        payout_address,
        payout_micronoid,
    }
}

fn object_info_json(opening: &ObjectOpening) -> Value {
    json!({
        "abi_version": 3,
        "state": ["0", "0"],
        "address": opening.root().to_bech32(),
        "opening_hex": hex::encode(opening.to_bytes().unwrap()),
        "code_id": hex::encode(opening.code_id()),
        "state_hex": format!("{:032x}", opening.state.0),
        "program": [],
        "claim_authority": opening.claim_authority.to_bech32(),
        "recovery_authority": opening.recovery_authority.to_bech32(),
        "claim_recipient": opening.claim_recipient.to_bech32(),
        "recovery_recipient": opening.recovery_recipient.to_bech32(),
        "deadline_height": opening.deadline,
        "max_fee_micronoid": opening.rules.max_fee,
        "max_payout_micronoid": opening.rules.max_payout,
        "min_retained_micronoid": opening.rules.min_retained,
        "claim_can_continue": false,
        "claim_can_close": true,
        "recovery_can_continue": false,
        "recovery_can_close": true,
        "unrestricted_payout_recipient": false
    })
}

fn verify_result_json(fx: &RealReceiptFixture, valid: bool, canonical: Option<bool>) -> Value {
    let mut obj = json!({
        "valid": valid,
        "height": fx.height,
        "txid": fx.txid,
        "terminal": fx.terminal,
        "authority": fx.authority,
        "original": object_info_json(&fx.opening),
        "successor": fx.successor_opening.as_ref().map(object_info_json),
        "input_micronoid": fx.input_micronoid,
        "fee_micronoid": fx.fee_micronoid,
        "retained_micronoid": fx.retained_micronoid,
        "payout": fx.payout_address.as_ref().map(|addr| json!({
            "address": addr,
            "amount_micronoid": fx.payout_micronoid.unwrap()
        }))
    });
    if let Some(c) = canonical {
        obj.as_object_mut()
            .unwrap()
            .insert("canonical".into(), json!(c));
    }
    obj
}

fn sample_protocol_json(
    runtime_available: bool,
    abi_version: u16,
    active_at_next_block: bool,
) -> Value {
    json!({
        "tip_height": 300_500,
        "activation_height": 210_537,
        "active_at_next_block": active_at_next_block,
        "runtime_available": runtime_available,
        "next_block_time_seconds": 30,
        "abi_version": abi_version,
        "instructions": 16,
        "persistent_registers": 2,
        "classes": [
            {"class": "small", "pages": 63, "live_inputs": 504, "contract_calls": 63},
            {"class": "large", "pages": 206, "live_inputs": 504, "contract_calls": 63},
            {"class": "native", "pages": 63, "live_inputs": 504, "contract_calls": 63}
        ]
    })
}

fn sample_node_status_json(synced: bool, sync_stage: &str, p2p_healthy: bool) -> Value {
    json!({
        "testnet": false,
        "synced": synced,
        "sync_stage": sync_stage,
        "mining": false,
        "mining_ready": false,
        "mining_confirmed_peers": 2,
        "mining_required_peers": 1,
        "isolated_mining": false,
        "backend": "avx2",
        "available_threads": 8,
        "worker_threads": 4,
        "p2p_healthy": p2p_healthy,
        "p2p_heartbeat_age_ms": 120,
        "p2p_connected_peers": 4,
        "p2p_dispatchable_peers": 4,
        "p2p_relay_reservations": 0,
        "p2p_control_queue": 0,
        "p2p_header_queue": 0,
        "p2p_data_queue": 0,
        "p2p_pending_requests": 0
    })
}

fn sample_chain_info_json() -> Value {
    json!({
        "height": 300_500,
        "best_hash": sample_txid_hex(0xab),
        "difficulty_target": sample_txid_hex(0x00),
        "active_slot_count": 12_345,
        "log_slots": 24,
        "circulating_supply_micronoid": "1000000000000"
    })
}

// ============================================================================
// 1. PREFLIGHT TESTS (B3, H-1, H-2, M-9, L-5)
// ============================================================================

#[test]
fn preflight_passes_healthy_node_with_and_without_optional_telemetry_and_requires_core_rpcs() {
    // Full healthy node WITH optional fee & mempool telemetry.
    let rpc_full = ScriptedRpc(|method, _params| match method {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(4)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(true, "tip", true)),
        "paranoid_getChainInfo" => Ok(sample_chain_info_json()),
        "paranoid_estimateFeeDetailed" => Ok(json!({
            "fee_micronoid": 5_800,
            "breakdown": {"required_total": 5_800, "relay_floor": 5_800}
        })),
        "paranoid_getMempoolStats" => Ok(json!({
            "size": 3,
            "capacity": 1024,
            "fee_floor": 5_800
        })),
        other => Err(RpcError::Remote {
            code: -32601,
            message: format!("unexpected method {other}"),
        }),
    });
    let report = evaluate_preflight(&rpc_full, &PreflightOptions::default()).unwrap();
    assert!(report.ok, "{:?}", report.reasons);
    assert!(report.reasons.is_empty());
    assert!(report.warnings.is_empty());
    assert_eq!(report.protocol.abi_version, 3);
    assert_eq!(report.protocol.classes.len(), 3);
    assert_eq!(report.peer_count, 4);
    assert!(report.node_status.synced);
    assert_eq!(report.chain_info.height, 300_500);
    assert_eq!(
        report.state_occupancy.as_ref().unwrap().warning_tier,
        "normal"
    );
    assert_eq!(report.fee_telemetry.as_ref().unwrap().fee_micronoid, 5_800);
    assert_eq!(report.mempool_telemetry.as_ref().unwrap().size, 3);

    // Optional telemetry omitted (-32601 / Fixture) still passes cleanly.
    let rpc_no_telemetry = ScriptedRpc(|method, _| match method {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(true, "tip", true)),
        "paranoid_getChainInfo" => Ok(sample_chain_info_json()),
        _ => Err(RpcError::Fixture("optional telemetry absent".into())),
    });
    let report = evaluate_preflight(&rpc_no_telemetry, &PreflightOptions::default()).unwrap();
    assert!(report.ok, "{:?}", report.reasons);
    assert!(report.fee_telemetry.is_none());
    assert!(report.mempool_telemetry.is_none());

    // H-1: Missing paranoid_getNodeStatus or paranoid_getChainInfo MUST FAIL CLOSED
    // on BOTH -32601 AND RpcError::Fixture(_)!
    let missing_status_remote = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
        "paranoid_getChainInfo" => Ok(sample_chain_info_json()),
        _ => Err(RpcError::Fixture("other".into())),
    });
    assert!(matches!(
        evaluate_preflight(&missing_status_remote, &PreflightOptions::default()),
        Err(RpcError::Remote { code: -32601, .. })
    ));

    let missing_status_fixture = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" => Err(RpcError::Fixture("no recorded getNodeStatus".into())),
        "paranoid_getChainInfo" => Ok(sample_chain_info_json()),
        _ => Err(RpcError::Fixture("other".into())),
    });
    assert!(matches!(
        evaluate_preflight(&missing_status_fixture, &PreflightOptions::default()),
        Err(RpcError::Fixture(_))
    ));

    let missing_chain_info = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(true, "tip", true)),
        "paranoid_getChainInfo" => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
        _ => Err(RpcError::Fixture("other".into())),
    });
    assert!(matches!(
        evaluate_preflight(&missing_chain_info, &PreflightOptions::default()),
        Err(RpcError::Remote { code: -32601, .. })
    ));
}

#[test]
fn preflight_enforces_h2_m9_l5_consensus_network_maturity_occupancy_and_consistency_checks() {
    let run_with = |proto: Value,
                    peers: u64,
                    status: Value,
                    chain: Value,
                    opts: PreflightOptions| {
        let rpc = ScriptedRpc(move |m, _| match m {
            "paranoid_getContractProtocol" => Ok(proto.clone()),
            "paranoid_getPeerCount" => Ok(json!(peers)),
            "paranoid_getNodeStatus" => Ok(status.clone()),
            "paranoid_getChainInfo" => Ok(chain.clone()),
            _ => Err(RpcError::Fixture("optional".into())),
        });
        evaluate_preflight(&rpc, &opts).unwrap()
    };

    // Core runtime / ABI / activation / peer / sync failures
    let r = run_with(
        sample_protocol_json(false, 3, true),
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("runtime_available")));

    let r = run_with(
        sample_protocol_json(true, 2, true),
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("ABI")));

    let mut not_active = sample_protocol_json(true, 3, false);
    not_active["activation_height"] = json!(400_000);
    let r = run_with(
        not_active,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("not active")));

    // H-2: activation_height inconsistent with active_at_next_block
    let mut bad_act = sample_protocol_json(true, 3, true);
    bad_act["activation_height"] = json!(300_502);
    let r = run_with(
        bad_act,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("inconsistent contract activation")));

    // H-2: testnet=true rejected by default, passes with allow_testnet=true
    let mut testnet_st = sample_node_status_json(true, "tip", true);
    testnet_st["testnet"] = json!(true);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        testnet_st.clone(),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("testnet=true")));
    let r_ok = run_with(
        sample_protocol_json(true, 3, true),
        3,
        testnet_st,
        sample_chain_info_json(),
        PreflightOptions {
            allow_testnet: true,
            ..PreflightOptions::default()
        },
    );
    assert!(r_ok.ok, "{:?}", r_ok.reasons);

    // H-2: isolated_mining=true rejected even with allow_zero_peers=true
    let mut iso_st = sample_node_status_json(true, "tip", true);
    iso_st["isolated_mining"] = json!(true);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        iso_st,
        sample_chain_info_json(),
        PreflightOptions {
            allow_zero_peers: true,
            ..PreflightOptions::default()
        },
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("isolated_mining=true")));

    // H-2: p2p_healthy=None (omitted) MUST fail closed when !allow_zero_peers
    let mut no_p2p_flag = sample_node_status_json(true, "tip", true);
    no_p2p_flag.as_object_mut().unwrap().remove("p2p_healthy");
    let r = run_with(
        sample_protocol_json(true, 3, true),
        4,
        no_p2p_flag,
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("p2p_healthy")));

    // H-2: p2p_dispatchable_peers=0 fails closed even when peer_count=4
    let mut zero_disp = sample_node_status_json(true, "tip", true);
    zero_disp["p2p_dispatchable_peers"] = json!(0);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        4,
        zero_disp,
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("dispatchable peer count")));

    // M-9: min_peers=0 with allow_zero_peers=false still requires >= 1 peer!
    let r = run_with(
        sample_protocol_json(true, 3, true),
        0,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions {
            min_peers: 0,
            allow_zero_peers: false,
            ..PreflightOptions::default()
        },
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("minimum required (1)")));

    // H-2: v2.1 maturity gate (tip_height < TRIAL_START_HEIGHT = 279_388)
    let mut pre_v21_proto = sample_protocol_json(true, 3, true);
    pre_v21_proto["tip_height"] = json!(TRIAL_START_HEIGHT - 1);
    let mut pre_v21_chain = sample_chain_info_json();
    pre_v21_chain["height"] = json!(TRIAL_START_HEIGHT - 1);
    let r = run_with(
        pre_v21_proto.clone(),
        3,
        sample_node_status_json(true, "tip", true),
        pre_v21_chain.clone(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("v2.1")));
    let r_ok = run_with(
        pre_v21_proto,
        3,
        sample_node_status_json(true, "tip", true),
        pre_v21_chain,
        PreflightOptions {
            allow_pre_v2_1: true,
            ..PreflightOptions::default()
        },
    );
    assert!(r_ok.ok, "{:?}", r_ok.reasons);

    // H-2 & L-5: protocol geometry violations (instructions, persistent_registers, >16 classes, zero block time, u64::MAX tip)
    let mut bad_instr = sample_protocol_json(true, 3, true);
    bad_instr["instructions"] = json!(15);
    let r = run_with(
        bad_instr,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("instruction count")));

    let mut bad_regs = sample_protocol_json(true, 3, true);
    bad_regs["persistent_registers"] = json!(3);
    let r = run_with(
        bad_regs,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("persistent register")));

    let mut too_many_classes = sample_protocol_json(true, 3, true);
    too_many_classes["classes"] = Value::Array(vec![
        json!({"class": "c", "pages": 1, "live_inputs": 1, "contract_calls": 1});
        17
    ]);
    let r = run_with(
        too_many_classes,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("exceeding maximum 16")));

    let mut zero_bt = sample_protocol_json(true, 3, true);
    zero_bt["next_block_time_seconds"] = json!(0);
    let r = run_with(
        zero_bt,
        3,
        sample_node_status_json(true, "tip", true),
        sample_chain_info_json(),
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("next_block_time_seconds")));

    // H-2: chain_info consistency, best_hash, log_slots bounds, active_slot_count overflow, occupancy tiers
    let mut skewed_chain = sample_chain_info_json();
    skewed_chain["height"] = json!(300_502);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        sample_node_status_json(true, "tip", true),
        skewed_chain,
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("skew=2")));

    let mut bad_hash_chain = sample_chain_info_json();
    bad_hash_chain["best_hash"] = json!("not-hex");
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        sample_node_status_json(true, "tip", true),
        bad_hash_chain,
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("best_hash")));

    let mut bad_log_slots = sample_chain_info_json();
    bad_log_slots["log_slots"] = json!(33);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        sample_node_status_json(true, "tip", true),
        bad_log_slots,
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("log_slots")));

    let mut over_cap = sample_chain_info_json();
    over_cap["log_slots"] = json!(24);
    over_cap["active_slot_count"] = json!((1u64 << 24) + 1);
    let r = run_with(
        sample_protocol_json(true, 3, true),
        3,
        sample_node_status_json(true, "tip", true),
        over_cap,
        PreflightOptions::default(),
    );
    assert!(!r.ok && r.reasons.iter().any(|s| s.contains("exceeds capacity")));

    // Occupancy warning tiers: 50%, 75%, 90%
    let cap24 = 1u64 << 24;
    for (pct, tier) in [
        (55, "elevated_50pct"),
        (78, "expansion_75pct"),
        (92, "critical_90pct"),
    ] {
        let mut occ_chain = sample_chain_info_json();
        occ_chain["active_slot_count"] = json!(cap24 * pct / 100);
        let r = run_with(
            sample_protocol_json(true, 3, true),
            3,
            sample_node_status_json(true, "tip", true),
            occ_chain,
            PreflightOptions::default(),
        );
        assert!(r.ok, "{:?}", r.reasons);
        assert_eq!(r.state_occupancy.as_ref().unwrap().warning_tier, tier);
        assert!(!r.warnings.is_empty(), "expected warning for tier {tier}");
    }
}

#[test]
fn preflight_fails_closed_on_malformed_json() {
    let bad_proto = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(json!({"tip_height": "not-a-number"})),
        _ => Ok(json!(1)),
    });
    assert!(matches!(
        evaluate_preflight(&bad_proto, &PreflightOptions::default()),
        Err(RpcError::Decode(_))
    ));

    let bad_peers = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!("three")),
        _ => Ok(json!(null)),
    });
    assert!(matches!(
        evaluate_preflight(&bad_peers, &PreflightOptions::default()),
        Err(RpcError::Decode(_))
    ));

    let bad_status = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" => Ok(json!({"synced": "yes"})),
        _ => Ok(json!(null)),
    });
    assert!(matches!(
        evaluate_preflight(&bad_status, &PreflightOptions::default()),
        Err(RpcError::Decode(_))
    ));
}

// ============================================================================
// 2. CONTRACT RECEIPT TESTS (B2, C-2, H-11, M-3)
// ============================================================================

#[test]
fn receipts_binary_parsing_real_wire_parity_and_canonical_resolution() {
    // 1. Terminal close receipt (O1OBJRC4, 0 descendants)
    let fx_close = build_real_receipt_fixture(0x42, 300_505, true, 0);
    let parsed_close = parse_contract_receipt_bytes(&fx_close.receipt_bytes).unwrap();
    assert!(!parsed_close.has_descendants);
    assert_eq!(parsed_close.txid, fx_close.txid);
    assert_eq!(parsed_close.block_hash, fx_close.block_hash);
    assert_eq!(parsed_close.opening_hex, fx_close.opening_hex);
    assert_eq!(parsed_close.height, fx_close.height);
    assert!(parsed_close.terminal);
    assert_eq!(parsed_close.input_micronoid, fx_close.input_micronoid);
    assert_eq!(parsed_close.fee_micronoid, fx_close.fee_micronoid);
    assert_eq!(parsed_close.retained_micronoid, 0);
    assert_eq!(
        parsed_close.payout.as_ref().map(|p| p.amount_micronoid),
        fx_close.payout_micronoid
    );

    // 2. Continuing call receipt with descendant ancestry (O1OBJRC5, 2 descendants)
    let fx_cont = build_real_receipt_fixture(0x66, 300_600, false, 2);
    let parsed_cont = parse_contract_receipt_hex(&fx_cont.receipt_hex).unwrap();
    assert!(parsed_cont.has_descendants);
    assert_eq!(parsed_cont.descendant_count, 2);
    assert!(!parsed_cont.terminal);
    assert!(parsed_cont.successor_opening_hex.is_some());
    assert_eq!(parsed_cont.retained_micronoid, 9_730_000);
    assert_eq!(parsed_cont.payout.as_ref().unwrap().amount_micronoid, 250_000);

    // 3. Tampered binary receipts fail closed locally
    let mut bad_magic = fx_close.receipt_bytes.clone();
    bad_magic[7] = b'2';
    assert!(matches!(
        parse_contract_receipt_bytes(&bad_magic),
        Err(ReceiptError::Integrity(_))
    ));
    assert!(matches!(
        parse_contract_receipt_bytes(&fx_close.receipt_bytes[..RECEIPT_FIXED_BYTES]),
        Err(ReceiptError::Integrity(_))
    ));
    let mut bad_tx_path = fx_close.receipt_bytes.clone();
    bad_tx_path[1500] ^= 0x01;
    assert!(matches!(
        parse_contract_receipt_bytes(&bad_tx_path),
        Err(ReceiptError::Integrity(_))
    ));
    let mut bad_descendant = fx_cont.receipt_bytes.clone();
    // Flip prev_block_hash byte in descendant 0 (starts at RECEIPT_FIXED_BYTES - 4 + 2 = 1716)
    bad_descendant[1716] ^= 0xff;
    assert!(matches!(
        parse_contract_receipt_bytes(&bad_descendant),
        Err(ReceiptError::Integrity(_))
    ));

    // 4. watch_object & list_object_receipts (with limit & conservation & root address checks)
    let watch_rpc = ScriptedRpc(|m, p| {
        assert_eq!(m, "paranoid_walletWatchObject");
        assert_eq!(p, &json!([fx_close.opening_hex]));
        Ok(object_info_json(&fx_close.opening))
    });
    let watched = watch_object(&watch_rpc, &fx_close.opening_hex).unwrap();
    assert_eq!(watched.opening_hex, fx_close.opening_hex);

    // list_object_receipts rejects invalid limit BEFORE calling RPC and rejects entries.len() > limit!
    let list_calls = AtomicUsize::new(0);
    let list_rpc = ScriptedRpc(|m, p| {
        list_calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(m, "paranoid_walletListObjectReceipts");
        assert_eq!(p, &json!([fx_close.opening_hex, null, 16]));
        Ok(json!({
            "height": 300_510,
            "tip_hash": fx_close.block_hash,
            "entries": [{
                "height": fx_close.height,
                "txid": fx_close.txid,
                "terminal": true,
                "authority": fx_close.authority,
                "original": object_info_json(&fx_close.opening),
                "successor": null,
                "input_micronoid": fx_close.input_micronoid,
                "fee_micronoid": fx_close.fee_micronoid,
                "retained_micronoid": 0,
                "payout": {
                    "address": fx_close.payout_address,
                    "amount_micronoid": fx_close.payout_micronoid
                },
                "block_hash": fx_close.block_hash,
                "canonical": true
            }],
            "next_cursor": "cursor-1"
        }))
    });
    assert!(matches!(
        list_object_receipts(&list_rpc, &fx_close.opening_hex, None, 0),
        Err(ReceiptError::InvalidInput(_))
    ));
    assert!(matches!(
        list_object_receipts(&list_rpc, &fx_close.opening_hex, None, 65),
        Err(ReceiptError::InvalidInput(_))
    ));
    assert_eq!(list_calls.load(Ordering::SeqCst), 0);
    let page = list_object_receipts(&list_rpc, &fx_close.opening_hex, None, 16).unwrap();
    assert_eq!(page.entries.len(), 1);
    assert!(page.entries[0].canonical);

    // H-11: entries.len() > limit rejected!
    let over_limit_rpc = ScriptedRpc(|_, _| {
        let entry = json!({
            "height": fx_close.height,
            "txid": fx_close.txid,
            "terminal": true,
            "authority": fx_close.authority,
            "original": object_info_json(&fx_close.opening),
            "successor": null,
            "input_micronoid": fx_close.input_micronoid,
            "fee_micronoid": fx_close.fee_micronoid,
            "retained_micronoid": 0,
            "payout": {
                "address": fx_close.payout_address,
                "amount_micronoid": fx_close.payout_micronoid
            },
            "block_hash": fx_close.block_hash,
            "canonical": true
        });
        Ok(json!({
            "height": 300_510,
            "tip_hash": fx_close.block_hash,
            "entries": [entry.clone(), entry],
            "next_cursor": null
        }))
    });
    assert!(matches!(
        list_object_receipts(&over_limit_rpc, &fx_close.opening_hex, None, 1),
        Err(ReceiptError::Integrity(msg)) if msg.contains("exceeding requested limit")
    ));

    // H-11: broken value conservation or wrong original.address rejected!
    let bad_conservation_rpc = ScriptedRpc(|_, _| {
        Ok(json!({
            "height": 300_510,
            "tip_hash": fx_close.block_hash,
            "entries": [{
                "height": fx_close.height,
                "txid": fx_close.txid,
                "terminal": true,
                "authority": fx_close.authority,
                "original": object_info_json(&fx_close.opening),
                "successor": null,
                "input_micronoid": fx_close.input_micronoid,
                "fee_micronoid": fx_close.fee_micronoid,
                "retained_micronoid": 0,
                "payout": {
                    "address": fx_close.payout_address,
                    "amount_micronoid": fx_close.payout_micronoid.unwrap() + 1
                },
                "block_hash": fx_close.block_hash,
                "canonical": true
            }],
            "next_cursor": null
        }))
    });
    assert!(matches!(
        list_object_receipts(&bad_conservation_rpc, &fx_close.opening_hex, None, 4),
        Err(ReceiptError::Integrity(msg)) if msg.contains("conservation")
    ));

    // 5. C-2 Real Parano1d `ObjectReceiptResult` wire parity (NO `canonical` field on wire!):
    // Case A: real node omits `canonical`, `paranoid_getBlockHash [height]` matches embedded header -> canonical=Some(true)
    let real_node_rpc = ScriptedRpc(|m, p| match m {
        "paranoid_verifyObjectReceipt" => Ok(verify_result_json(&fx_close, true, None)),
        "paranoid_getBlockHash" => {
            assert_eq!(p, &json!([fx_close.height]));
            Ok(json!(fx_close.block_hash))
        }
        other => Err(RpcError::Fixture(other.into())),
    });
    let ver_real = verify_object_receipt(&real_node_rpc, &fx_close.receipt_hex).unwrap();
    assert!(ver_real.valid);
    assert_eq!(ver_real.reported_canonical, None);
    assert_eq!(ver_real.canonical, Some(true));
    assert!(ver_real.is_valid_and_canonical());
    assert!(!ver_real.is_valid_non_canonical());

    // Case B: real node omits `canonical`, `paranoid_getBlockHash` returns DIFFERENT hash (reorg!) -> canonical=Some(false)!
    let reorged_node_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_verifyObjectReceipt" => Ok(verify_result_json(&fx_close, true, None)),
        "paranoid_getBlockHash" => Ok(json!(sample_txid_hex(0xff))),
        other => Err(RpcError::Fixture(other.into())),
    });
    let ver_reorg = verify_object_receipt(&reorged_node_rpc, &fx_close.receipt_hex).unwrap();
    assert!(ver_reorg.valid);
    assert_eq!(ver_reorg.reported_canonical, None);
    assert_eq!(ver_reorg.canonical, Some(false));
    assert!(!ver_reorg.is_valid_and_canonical());
    assert!(ver_reorg.is_valid_non_canonical());

    // Case C: real node omits `canonical`, `paranoid_getBlockHash` absent (-32601) -> trusts node-verified canonicality (Some(true))
    let no_gethash_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_verifyObjectReceipt" => Ok(verify_result_json(&fx_close, true, None)),
        "paranoid_getBlockHash" => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
        other => Err(RpcError::Fixture(other.into())),
    });
    let ver_node_only = verify_object_receipt(&no_gethash_rpc, &fx_close.receipt_hex).unwrap();
    assert!(ver_node_only.valid);
    assert_eq!(ver_node_only.reported_canonical, None);
    assert_eq!(ver_node_only.canonical, Some(true));
    assert!(ver_node_only.is_valid_and_canonical());

    // Case D: explicit wire `canonical: false` ALWAYS yields `canonical == Some(false)` and `is_valid_and_canonical() == false`!
    let orphan_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_verifyObjectReceipt" => Ok(verify_result_json(&fx_close, true, Some(false))),
        other => Err(RpcError::Fixture(other.into())),
    });
    let ver_orphan = verify_object_receipt(&orphan_rpc, &fx_close.receipt_hex).unwrap();
    assert!(ver_orphan.valid);
    assert_eq!(ver_orphan.reported_canonical, Some(false));
    assert_eq!(ver_orphan.canonical, Some(false));
    assert!(!ver_orphan.is_valid_and_canonical());
    assert!(ver_orphan.is_valid_non_canonical());

    // 6. export_object_receipt & import_object_receipt
    let export_rpc = ScriptedRpc(|m, p| {
        assert_eq!(m, "paranoid_exportObjectReceipt");
        assert_eq!(p, &json!([fx_close.opening_hex, fx_close.txid]));
        Ok(json!(fx_close.receipt_hex))
    });
    assert_eq!(
        export_object_receipt(&export_rpc, &fx_close.opening_hex, &fx_close.txid).unwrap(),
        fx_close.receipt_hex
    );

    // H-11: import_object_receipt MUST fail closed when node returns valid=false!
    let invalid_import_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_walletImportObjectReceipt" => Ok(verify_result_json(&fx_close, false, None)),
        _ => Err(RpcError::Fixture("unused".into())),
    });
    assert!(matches!(
        import_object_receipt(&invalid_import_rpc, &fx_close.receipt_hex, &fx_close.opening_hex),
        Err(ReceiptError::Integrity(msg)) if msg.contains("valid=false")
    ));

    // Unrelated expected_opening_hex rejected locally BEFORE calling RPC!
    let other_opening = hex::encode(
        applications::timelocked_vault(Address([0x99; 32]), 0, 50_000)
            .to_bytes()
            .unwrap(),
    );
    let import_calls = AtomicUsize::new(0);
    let counting_import_rpc = ScriptedRpc(|_, _| {
        import_calls.fetch_add(1, Ordering::SeqCst);
        Ok(verify_result_json(&fx_close, true, None))
    });
    assert!(matches!(
        import_object_receipt(&counting_import_rpc, &fx_close.receipt_hex, &other_opening),
        Err(ReceiptError::Integrity(_))
    ));
    assert_eq!(import_calls.load(Ordering::SeqCst), 0);

    // Valid import succeeds (both original and successor opening accepted for continuing receipt)
    let ok_import_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_walletImportObjectReceipt" => Ok(verify_result_json(&fx_cont, true, None)),
        "paranoid_getBlockHash" => Ok(json!(fx_cont.block_hash)),
        other => Err(RpcError::Fixture(other.into())),
    });
    let succ_hex = hex::encode(fx_cont.successor_opening.as_ref().unwrap().to_bytes().unwrap());
    let imported = import_object_receipt(&ok_import_rpc, &fx_cont.receipt_hex, &succ_hex).unwrap();
    assert!(imported.is_valid_and_canonical());
}

#[test]
fn receipts_reject_oversized_malformed_hex_unknown_fields_and_tampered_metadata() {
    let calls = AtomicUsize::new(0);
    let rpc = ScriptedRpc(|_, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok(json!({}))
    });

    for bad in ["", "   ", "0x", "abc", "zzzz", "deadbeef!0"] {
        assert!(matches!(
            verify_object_receipt(&rpc, bad),
            Err(ReceiptError::InvalidInput(_))
        ));
    }

    // Exceeds MAX_CONTRACT_RECEIPT_BYTES (1,110,624 bytes -> 2,221,248 hex chars) by 1 byte
    let oversized = "aa".repeat(MAX_CONTRACT_RECEIPT_BYTES + 1);
    assert_eq!(oversized.len(), MAX_CONTRACT_RECEIPT_HEX + 2);
    assert!(matches!(
        verify_object_receipt(&rpc, &oversized),
        Err(ReceiptError::ReceiptTooLarge {
            decoded_bytes,
            max_bytes: MAX_CONTRACT_RECEIPT_BYTES
        }) if decoded_bytes == MAX_CONTRACT_RECEIPT_BYTES + 1
    ));
    let exact_cap = "bb".repeat(MAX_CONTRACT_RECEIPT_BYTES);
    assert!(validate_receipt_hex(&exact_cap).is_ok());
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    // Portable archive round-trip, tamper checks, deny_unknown_fields, and no-overwrite save
    let fx = build_real_receipt_fixture(0x55, 301_000, true, 0);
    let ok_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_verifyObjectReceipt" => Ok(verify_result_json(&fx, true, None)),
        "paranoid_getBlockHash" => Ok(json!(fx.block_hash)),
        other => Err(RpcError::Fixture(other.into())),
    });
    let ver = verify_object_receipt(&ok_rpc, &fx.receipt_hex).unwrap();
    let archive =
        PortableContractReceipt::from_verified(&fx.opening_hex, &fx.receipt_hex, &ver, 1_794_312_000)
            .unwrap();
    assert_eq!(archive.schema, PORTABLE_RECEIPT_SCHEMA);

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("close.noid-receipt.json");
    archive.save(&path).unwrap();
    // Refuses overwrite by default (H-11)
    assert!(matches!(archive.save(&path), Err(ReceiptError::Io(_))));
    // Force overwrite works when explicitly requested
    archive.save_with_force(&path, true).unwrap();
    let loaded = PortableContractReceipt::load(&path).unwrap();
    assert_eq!(loaded, archive);

    // C-2: Unknown JSON field rejected (#[serde(deny_unknown_fields)])
    let mut with_extra: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    with_extra["evil_extra"] = json!(true);
    let extra_path = dir.path().join("extra.noid-receipt.json");
    std::fs::write(&extra_path, serde_json::to_vec_pretty(&with_extra).unwrap()).unwrap();
    assert!(matches!(
        PortableContractReceipt::load(&extra_path),
        Err(ReceiptError::Json(_))
    ));

    // M-3: Non-canonical uppercase hex rejected
    let mut upper_txid = archive.clone();
    upper_txid.txid = upper_txid.txid.to_ascii_uppercase();
    assert!(matches!(upper_txid.validate(), Err(ReceiptError::Integrity(_))));

    // C-2: Tampered metadata (e.g. forged fee/payout/height/authority while keeping receipt_sha256 intact!) rejected!
    let mut forged_fee = archive.clone();
    forged_fee.fee_micronoid += 1;
    assert!(matches!(forged_fee.validate(), Err(ReceiptError::Integrity(_))));

    let mut forged_height = archive.clone();
    forged_height.height += 1;
    assert!(matches!(forged_height.validate(), Err(ReceiptError::Integrity(_))));

    // Flip 1 byte in receipt_hex on disk -> SHA-256 tamper detection fails closed!
    let mut raw: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let tampered_hex = format!("ff{}", &fx.receipt_hex[2..]);
    raw["receipt_hex"] = json!(tampered_hex);
    std::fs::write(&path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();
    assert!(matches!(
        PortableContractReceipt::load(&path),
        Err(ReceiptError::Integrity(msg)) if msg.contains("receipt_sha256 mismatch")
    ));
}

// ============================================================================
// 3. PROOF POOL TESTS (B4a, C-1, H-3, H-4, H-5, M-1, M-2, L-2)
// ============================================================================

fn valid_input_for(secret_byte: u8, variant: Variant, receipt_byte: u8) -> (Secret, PoolInsertInput) {
    let secret = Secret::from_bytes([secret_byte; 32]);
    let sha = hex::encode(secret.hashlock());
    let addr = hex::encode(secret.authority(variant).0);
    let receipt = hex::encode([receipt_byte; 64]);
    let input = PoolInsertInput::new(variant, secret.stock_import_hex().as_str(), sha, addr, receipt);
    (secret, input)
}

struct MockEquivRunner {
    image_id: [u8; 32],
    fail: bool,
}

impl CommandRunner for MockEquivRunner {
    fn run(&mut self, step: &Step) -> Result<StepOutput, StockError> {
        let Step::EquivVerify { variant, h, a, receipt, .. } = step else {
            return Err(StockError::Command {
                step: "mock".into(),
                detail: "unexpected step".into(),
            });
        };
        assert!(receipt.is_file(), "temp receipt file must exist for verifier");
        if self.fail {
            return Err(StockError::Command {
                step: "equiv_verify".into(),
                detail: "INVALID receipt".into(),
            });
        }
        let expr = match variant {
            Variant::Raw => "Addr(m)",
            Variant::Stock => "Addr(Derive(m,0))",
        };
        Ok(StepOutput::Verified {
            stdout: format!(
                "OK: exists m with sha256(m) = H and {expr} = A\nH : {}\nA : {}\nimage id: {}\n",
                hex::encode(h),
                hex::encode(a),
                hex::encode(self.image_id)
            ),
        })
    }
}

#[test]
fn proof_pool_encrypts_at_rest_verifies_equiv_enforces_t9_and_registry_and_hardens_fs() {
    let dir = tempfile::tempdir().unwrap();
    let pool_dir = dir.path().join("pool");
    let reg_path = dir.path().join("hashlocks.txt");
    let registry = HashlockRegistry::new(reg_path);
    let pass = test_passphrase();
    let wrong_pass = Passphrase::new("wrong-passphrase-never-opens-123");
    let kdf = KdfParams::fast_for_tests();

    // Empty status on non-existent dir
    let st0 = pool_status(&pool_dir).unwrap();
    assert_eq!(st0.schema, POOL_SCHEMA);
    assert_eq!((st0.total, st0.available, st0.consumed), (0, 0, 0));

    // Reject public test vectors
    let tv_zero = Secret::from_bytes([0u8; 32]);
    let bad_tv = PoolInsertInput::new(
        Variant::Raw,
        tv_zero.stock_import_hex().as_str(),
        hex::encode(tv_zero.hashlock()),
        hex::encode(tv_zero.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert_eq!(
        insert_entry(
            &pool_dir,
            &bad_tv,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::AllowUnverified,
            },
        ),
        Err(ProofPoolError::PublicTestVector)
    );

    // Reject mismatched sha256_hex & addr_hex
    let (s1, _) = valid_input_for(0x41, Variant::Raw, 0xa1);
    let wrong_hash = PoolInsertInput::new(
        Variant::Raw,
        s1.stock_import_hex().as_str(),
        "00".repeat(32),
        hex::encode(s1.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert!(matches!(
        insert_entry(
            &pool_dir,
            &wrong_hash,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::AllowUnverified,
            },
        ),
        Err(ProofPoolError::HashMismatch { .. })
    ));

    let wrong_addr = PoolInsertInput::new(
        Variant::Stock,
        s1.stock_import_hex().as_str(),
        hex::encode(s1.hashlock()),
        hex::encode(s1.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert!(matches!(
        insert_entry(
            &pool_dir,
            &wrong_addr,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::AllowUnverified,
            },
        ),
        Err(ProofPoolError::AddrMismatch { .. })
    ));

    // H-5: Mock verifier rejects wrong image ID or verifier error
    let (s_raw, in_raw) = valid_input_for(0x42, Variant::Raw, 0xb1);
    let raw_secret_str = s_raw.stock_import_hex();
    assert!(!format!("{in_raw:?}").contains(raw_secret_str.as_str()));

    let mut bad_img_runner = MockEquivRunner {
        image_id: [0xee; 32],
        fail: false,
    };
    assert!(matches!(
        insert_entry(
            &pool_dir,
            &in_raw,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::Verify {
                    bin: Path::new("mock-equiv"),
                    runner: &mut bad_img_runner,
                },
            },
        ),
        Err(ProofPoolError::EquivVerifyFailed(msg)) if msg.contains("image id")
    ));

    let mut failing_runner = MockEquivRunner {
        image_id: EQUIV_IMAGE_ID,
        fail: true,
    };
    assert!(matches!(
        insert_entry(
            &pool_dir,
            &in_raw,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::Verify {
                    bin: Path::new("mock-equiv"),
                    runner: &mut failing_runner,
                },
            },
        ),
        Err(ProofPoolError::EquivVerifyFailed(_))
    ));

    // H-5: Verified insert sets receipt_verified = true
    let mut ok_runner = MockEquivRunner {
        image_id: EQUIV_IMAGE_ID,
        fail: false,
    };
    let idx_raw = insert_entry(
        &pool_dir,
        &in_raw,
        PoolInsertOptions {
            passphrase: &pass,
            kdf: &kdf,
            registries: &[&registry],
            verify: EquivVerifyMode::Verify {
                bin: Path::new("mock-equiv"),
                runner: &mut ok_runner,
            },
        },
    )
    .unwrap();
    assert!(idx_raw.receipt_verified);

    // Unverified Stock entry sets receipt_verified = false
    let (s_stock, in_stock) = valid_input_for(0x43, Variant::Stock, 0xb2);
    let idx_stock = insert_entry(
        &pool_dir,
        &in_stock,
        PoolInsertOptions {
            passphrase: &pass,
            kdf: &kdf,
            registries: &[&registry],
            verify: EquivVerifyMode::AllowUnverified,
        },
    )
    .unwrap();
    assert!(!idx_stock.receipt_verified);

    // H-4: Neither pool-index.json NOR entries/<id>.json may contain plaintext secret_hex!
    let index_text = std::fs::read_to_string(pool_dir.join(POOL_INDEX_FILE)).unwrap();
    assert!(!index_text.contains(raw_secret_str.as_str()));
    let sealed_path = pool_dir.join("entries").join(format!("{}.json", idx_raw.id));
    let sealed_text = std::fs::read_to_string(&sealed_path).unwrap();
    assert!(
        !sealed_text.contains(raw_secret_str.as_str()),
        "sealed entry file must encrypt secret at rest (H-4)!"
    );
    assert!(sealed_text.contains("encrypted_secret"));

    // H-4: Wrong passphrase fails without burning
    let wrong_access = PoolAccessOptions {
        passphrase: &wrong_pass,
        registries: &[&registry],
        allow_unverified_receipt: false,
    };
    assert_eq!(
        pop_next(&pool_dir, Variant::Raw, "swap-wrong-pw", &wrong_access).unwrap_err(),
        ProofPoolError::WrongPassphrase
    );
    assert_eq!(pool_status(&pool_dir).unwrap().raw.available, 1);

    // H-5: Unverified Stock entry REFUSED unless allow_unverified_receipt == true!
    let strict_access = PoolAccessOptions {
        passphrase: &pass,
        registries: &[&registry],
        allow_unverified_receipt: false,
    };
    assert_eq!(
        peek_check(&pool_dir, Variant::Stock, &strict_access).unwrap_err(),
        ProofPoolError::UnverifiedReceipt
    );
    assert_eq!(
        pop_next(&pool_dir, Variant::Stock, "swap-unver", &strict_access).unwrap_err(),
        ProofPoolError::UnverifiedReceipt
    );

    // Verified Raw entry passes peek_check & pop_next AND registers hashlock in HashlockRegistry!
    assert_eq!(
        peek_check(&pool_dir, Variant::Raw, &strict_access)
            .unwrap()
            .id,
        idx_raw.id
    );
    let popped = pop_next(&pool_dir, Variant::Raw, "swap-btc-001", &strict_access).unwrap();
    assert_eq!(popped.secret_hex(), raw_secret_str.as_str());
    assert!(popped.receipt_verified);
    assert!(!format!("{popped:?}").contains(raw_secret_str.as_str()));
    assert!(!sealed_path.exists());
    // Hashlock is now recorded in external HashlockRegistry!
    assert!(registry.contains(&s_raw.hashlock()).unwrap());

    // H-5: A SECOND separate pool sharing the same HashlockRegistry MUST reject s_raw on insert!
    let pool_dir_2 = dir.path().join("pool-2");
    assert!(matches!(
        insert_entry(
            &pool_dir_2,
            &in_raw,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[&registry],
                verify: EquivVerifyMode::AllowUnverified,
            },
        ),
        Err(ProofPoolError::DuplicateHashlock(_))
    ));

    // H-5: If an already-inserted secret gets registered externally before pop_next, pop_next refuses!
    let (s_race, in_race) = valid_input_for(0x46, Variant::Raw, 0xb6);
    let _idx_race = insert_entry(
        &pool_dir_2,
        &in_race,
        PoolInsertOptions {
            passphrase: &pass,
            kdf: &kdf,
            registries: &[&registry],
            verify: EquivVerifyMode::AllowUnverified,
        },
    )
    .unwrap();
    registry.register(&s_race.hashlock()).unwrap();
    let allow_unver_access = PoolAccessOptions {
        passphrase: &pass,
        registries: &[&registry],
        allow_unverified_receipt: true,
    };
    assert!(matches!(
        pop_next(&pool_dir_2, Variant::Raw, "swap-race", &allow_unver_access),
        Err(ProofPoolError::DuplicateHashlock(_))
    ));

    // Unverified Stock entry pops when allow_unverified_receipt == true
    let popped_stock = pop_next(&pool_dir, Variant::Stock, "swap-stock-1", &allow_unver_access).unwrap();
    assert_eq!(popped_stock.secret().unwrap(), s_stock);
    assert!(!popped_stock.receipt_verified);

    // H-4: Tampering with AAD-bound field (e.g. flipping receipt_verified false->true in index+sealed) fails AEAD!
    let (_s_tamper, in_tamper) = valid_input_for(0x44, Variant::Raw, 0xb3);
    let idx_tamper = insert_entry(
        &pool_dir,
        &in_tamper,
        PoolInsertOptions {
            passphrase: &pass,
            kdf: &kdf,
            registries: &[&registry],
            verify: EquivVerifyMode::AllowUnverified,
        },
    )
    .unwrap();
    // Flip receipt_verified to true in BOTH index and sealed file — AAD mismatch MUST reject!
    let idx_file = pool_dir.join(POOL_INDEX_FILE);
    let mut idx_val: Value = serde_json::from_slice(&std::fs::read(&idx_file).unwrap()).unwrap();
    for entry in idx_val["entries"].as_array_mut().unwrap() {
        if entry["id"] == idx_tamper.id {
            entry["receipt_verified"] = json!(true);
        }
    }
    std::fs::write(&idx_file, serde_json::to_vec_pretty(&idx_val).unwrap()).unwrap();
    let sealed_tamper = pool_dir.join("entries").join(format!("{}.json", idx_tamper.id));
    let mut s_val: Value = serde_json::from_slice(&std::fs::read(&sealed_tamper).unwrap()).unwrap();
    s_val["receipt_verified"] = json!(true);
    std::fs::write(&sealed_tamper, serde_json::to_vec_pretty(&s_val).unwrap()).unwrap();
    assert_eq!(
        pop_next(&pool_dir, Variant::Raw, "swap-forged-ver", &strict_access).unwrap_err(),
        ProofPoolError::Integrity(format!(
            "sealed entry AAD binding mismatch for id {}",
            idx_tamper.id
        ))
    );
}

#[test]
fn proof_pool_enforces_c1_h3_m2_l2_symlink_hardlink_perms_and_index_invariants() {
    let dir = tempfile::tempdir().unwrap();
    let pass = test_passphrase();
    let kdf = KdfParams::fast_for_tests();
    let (_s, input) = valid_input_for(0x71, Variant::Raw, 0xc1);

    // M-2: Unknown field, non-canonical hex, or inconsistent consumed/swap_tag rejected in pool-index.json
    let bad_pool = dir.path().join("bad-index-pool");
    std::fs::create_dir_all(&bad_pool).unwrap();
    #[cfg(unix)]
    set_mode(&bad_pool, 0o700);

    // Unknown field
    std::fs::write(
        bad_pool.join(POOL_INDEX_FILE),
        serde_json::to_vec(&json!({"schema": POOL_SCHEMA, "entries": [], "unexpected": 1})).unwrap(),
    )
    .unwrap();
    assert!(matches!(pool_status(&bad_pool), Err(ProofPoolError::Json(_))));

    // consumed=false with swap_tag=Some(...)
    std::fs::write(
        bad_pool.join(POOL_INDEX_FILE),
        serde_json::to_vec(&json!({
            "schema": POOL_SCHEMA,
            "entries": [{
                "id": "abcdef01",
                "variant": "raw",
                "sha256_hex": "aa".repeat(32),
                "addr_hex": "bb".repeat(32),
                "receipt_sha256": "cc".repeat(32),
                "receipt_verified": true,
                "created_at_unix": 1,
                "consumed": false,
                "consumed_at_unix": null,
                "swap_tag": "illegal-on-unconsumed"
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(matches!(
        pool_status(&bad_pool),
        Err(ProofPoolError::Integrity(m)) if m.contains("unconsumed entry")
    ));

    // Uppercase hex in index rejected
    std::fs::write(
        bad_pool.join(POOL_INDEX_FILE),
        serde_json::to_vec(&json!({
            "schema": POOL_SCHEMA,
            "entries": [{
                "id": "abcdef01",
                "variant": "raw",
                "sha256_hex": "AA".repeat(32),
                "addr_hex": "bb".repeat(32),
                "receipt_sha256": "cc".repeat(32),
                "receipt_verified": true,
                "created_at_unix": 1,
                "consumed": false,
                "consumed_at_unix": null,
                "swap_tag": null
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    assert!(matches!(
        pool_status(&bad_pool),
        Err(ProofPoolError::Integrity(_))
    ));

    // C-1 & H-3 Unix tests: symlinks, hardlinks, permissive modes
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        // C-1: Symlinked pool-index.json fails closed with Integrity (never treated as empty!)
        let sym_pool = dir.path().join("sym-index-pool");
        std::fs::create_dir_all(&sym_pool).unwrap();
        set_mode(&sym_pool, 0o700);
        let outside = dir.path().join("outside.json");
        std::fs::write(&outside, r#"{"schema":"no1d-proof-pool-v1","entries":[]}"#).unwrap();
        symlink(&outside, sym_pool.join(POOL_INDEX_FILE)).unwrap();
        assert!(matches!(
            pool_status(&sym_pool),
            Err(ProofPoolError::Integrity(m)) if m.contains("symlink")
        ));
        assert!(matches!(
            insert_entry(
                &sym_pool,
                &input,
                PoolInsertOptions {
                    passphrase: &pass,
                    kdf: &kdf,
                    registries: &[],
                    verify: EquivVerifyMode::AllowUnverified,
                },
            ),
            Err(ProofPoolError::Integrity(_))
        ));

        // H-3: Permissive pool_dir (0755) rejected
        let loose_dir = dir.path().join("loose-pool");
        std::fs::create_dir_all(&loose_dir).unwrap();
        set_mode(&loose_dir, 0o755);
        assert!(matches!(
            insert_entry(
                &loose_dir,
                &input,
                PoolInsertOptions {
                    passphrase: &pass,
                    kdf: &kdf,
                    registries: &[],
                    verify: EquivVerifyMode::AllowUnverified,
                },
            ),
            Err(ProofPoolError::Io(m)) if m.contains("too permissive")
        ));

        // H-3: Symlinked pool_dir rejected
        let real_dir = dir.path().join("real-pool");
        std::fs::create_dir_all(&real_dir).unwrap();
        set_mode(&real_dir, 0o700);
        let sym_dir = dir.path().join("sym-pool");
        symlink(&real_dir, &sym_dir).unwrap();
        assert!(matches!(
            pool_status(&sym_dir),
            Err(ProofPoolError::Integrity(_))
        ));

        // H-3: Hardlinked OR 0644 sealed entry file rejected on pop_next/peek_check!
        let hl_pool = dir.path().join("hl-pool");
        let idx = insert_entry(
            &hl_pool,
            &input,
            PoolInsertOptions {
                passphrase: &pass,
                kdf: &kdf,
                registries: &[],
                verify: EquivVerifyMode::AllowUnverified,
            },
        )
        .unwrap();
        let sealed_file = hl_pool.join("entries").join(format!("{}.json", idx.id));
        let hardlink = dir.path().join("evil-hardlink.json");
        std::fs::hard_link(&sealed_file, &hardlink).unwrap();
        let access = PoolAccessOptions {
            passphrase: &pass,
            registries: &[],
            allow_unverified_receipt: true,
        };
        assert!(matches!(
            peek_check(&hl_pool, Variant::Raw, &access),
            Err(ProofPoolError::Integrity(m)) if m.contains("hardlinked")
        ));
        std::fs::remove_file(&hardlink).unwrap();

        set_mode(&sealed_file, 0o644);
        assert!(matches!(
            peek_check(&hl_pool, Variant::Raw, &access),
            Err(ProofPoolError::Integrity(m)) if m.contains("too permissive")
        ));
        set_mode(&sealed_file, 0o600);

        // C-1 & H-3: Symlink planted in entries/ causes prune_consumed to fail closed!
        let planted = hl_pool.join("entries").join("planted.json");
        symlink(&outside, &planted).unwrap();
        assert!(matches!(
            prune_consumed(&hl_pool),
            Err(ProofPoolError::Integrity(m)) if m.contains("symlink")
        ));
        std::fs::remove_file(&planted).unwrap();

        // L-2 & H-3: pool_status acquires PoolLock and rejects symlinked or 0644 pool.lock!
        let lock_file = hl_pool.join("pool.lock");
        set_mode(&lock_file, 0o644);
        assert!(matches!(
            pool_status(&hl_pool),
            Err(ProofPoolError::Integrity(m)) if m.contains("lockfile permissions")
        ));
        std::fs::remove_file(&lock_file).unwrap();
        symlink(&outside, &lock_file).unwrap();
        assert!(matches!(
            pool_status(&hl_pool),
            Err(ProofPoolError::Integrity(m)) if m.contains("lockfile is a symlink")
        ));
    }
}

// ============================================================================
// 4. MEMPOOL DIAGNOSTIC TESTS (B6, M-4, M-6, M-12, L-3)
// ============================================================================

#[test]
fn mempool_diag_parses_null_aliases_and_rejects_duplicates_bad_kind_seen_gt_nodes_and_auth_true() {
    let target = sample_txid_hex(0x3a);
    let other = sample_txid_hex(0x5b);

    // M-6: Value::Null in primary key falls back cleanly to alias!
    let payload_with_null_fallback = serde_json::to_vec(&json!({
        "tip_height": null,
        "height": 300_612,
        "nodes_m": null,
        "observer_count": 7,
        "txs": null,
        "entries": [
            {
                "txid": other,
                "seen_n": 7,
                "fee_rate": 1200,
                "age_s": 4,
                "valid_through": 300_750,
                "contract_kind": "call"
            },
            {
                "txid": null,
                "tx_hash": target,
                "seen_n": null,
                "nodes_seen": 6,
                "fee_rate": 2500,
                "age_s": null,
                "age_seconds": 19,
                "valid_through": 300_756,
                "contract_kind": null,
                "kind": "close"
            }
        ]
    }))
    .unwrap();

    let found = parse_noidium_contract_mempool(&payload_with_null_fallback, &target).unwrap();
    assert!(!found.authoritative);
    assert_eq!(found.advisory, MEMPOOL_DIAG_ADVISORY);
    assert!(found.found);
    assert_eq!(found.tip_height, Some(300_612));
    assert_eq!(found.nodes_m, Some(7));
    assert_eq!(found.seen_n, Some(6));
    assert_eq!(found.fee_rate, Some(2500));
    assert_eq!(found.age_s, Some(19));
    assert_eq!(found.contract_kind.as_deref(), Some("close"));

    // L-3: Deserializing MempoolDiagReport with authoritative=true MUST fail!
    let forged_auth = json!({
        "authoritative": true,
        "advisory": MEMPOOL_DIAG_ADVISORY,
        "txid": target,
        "found": true
    });
    assert!(serde_json::from_value::<MempoolDiagReport>(forged_auth).is_err());

    // M-6: Duplicate target_txid rejected!
    let dup = serde_json::to_vec(&json!({
        "nodes_m": 5,
        "txs": [
            {"txid": target, "seen_n": 3},
            {"txid": target, "seen_n": 4}
        ]
    }))
    .unwrap();
    assert!(matches!(
        parse_noidium_contract_mempool(&dup, &target),
        Err(MempoolDiagError::Decode(m)) if m.contains("duplicate target txid")
    ));

    // M-6: seen_n > nodes_m rejected!
    let bad_seen = serde_json::to_vec(&json!({
        "nodes_m": 5,
        "txs": [{"txid": target, "seen_n": 6}]
    }))
    .unwrap();
    assert!(matches!(
        parse_noidium_contract_mempool(&bad_seen, &target),
        Err(MempoolDiagError::Decode(m)) if m.contains("exceeds nodes_m")
    ));

    // M-6: overlong or non-printable contract_kind rejected!
    let long_kind = "a".repeat(65);
    let bad_kind_len = serde_json::to_vec(&json!({
        "txs": [{"txid": target, "contract_kind": long_kind}]
    }))
    .unwrap();
    assert!(matches!(
        parse_noidium_contract_mempool(&bad_kind_len, &target),
        Err(MempoolDiagError::Decode(m)) if m.contains("contract_kind")
    ));

    let bad_kind_ctrl = serde_json::to_vec(&json!({
        "txs": [{"txid": target, "contract_kind": "close\x1b[31m"}]
    }))
    .unwrap();
    assert!(matches!(
        parse_noidium_contract_mempool(&bad_kind_ctrl, &target),
        Err(MempoolDiagError::Decode(m)) if m.contains("printable ASCII")
    ));

    // Oversized body (> 512 KiB) rejected fail-closed
    let oversized = vec![b' '; MAX_MEMPOOL_DIAG_BODY_BYTES + 1];
    assert!(matches!(
        parse_noidium_contract_mempool(&oversized, &target),
        Err(MempoolDiagError::ResponseTooLarge { .. })
    ));
}

#[test]
fn mempool_diag_enforces_url_ipv6_port_timeout_and_api_key_caps() {
    assert!(should_send_noidium_api_key(
        "https://api.noidium.com/v1/mempool?kind=contract"
    ));
    assert!(should_send_noidium_api_key(
        "HTTPS://API.NOIDIUM.COM:443/v1/mempool?kind=contract"
    ));
    assert!(validate_https_url("https://[::1]:443/v1/mempool").is_ok());

    // M-6: Reject bad IPv6, port 0, backslash, userinfo, non-HTTPS
    for bad_url in [
        "http://api.noidium.com/v1/mempool",
        "https://api.noidium.com:0/v1/mempool",
        "https://[::1]:0/v1/mempool",
        "https://[not-valid-ipv6]/v1/mempool",
        "https://api.noidium.com\\@evil.example/v1/mempool",
        "https://api.noidium.com@evil.example/v1/mempool",
    ] {
        assert!(
            matches!(validate_https_url(bad_url), Err(MempoolDiagError::InvalidInput(_))),
            "expected rejection for {bad_url}"
        );
    }

    // M-4: Timeout bounds 1..=60s enforced in build_curl_request_plan AND fetch_noidium_contract_mempool!
    let target = sample_txid_hex(0x4f);
    for bad_timeout in [
        Duration::ZERO,
        Duration::from_secs(61),
        Duration::from_secs(u64::MAX),
    ] {
        assert!(matches!(
            build_curl_request_plan(
                "https://api.noidium.com/v1/mempool?kind=contract",
                None,
                bad_timeout,
            ),
            Err(MempoolDiagError::InvalidInput(_))
        ));
        assert!(matches!(
            fetch_noidium_contract_mempool(
                "https://api.noidium.com/v1/mempool?kind=contract",
                &target,
                None,
                Some("/nonexistent/curl"),
                bad_timeout,
            ),
            Err(MempoolDiagError::InvalidInput(_))
        ));
    }

    // M-12: API key > 4096 bytes rejected without echoing key!
    let huge_key = "k".repeat(MAX_NOIDIUM_API_KEY_BYTES + 1);
    let err = build_curl_request_plan(
        "https://api.noidium.com/v1/mempool?kind=contract",
        Some(&huge_key),
        DEFAULT_DIAG_TIMEOUT,
    )
    .unwrap_err();
    assert!(matches!(err, MempoolDiagError::InvalidInput(_)));
    assert!(!err.to_string().contains(&huge_key));
}

#[cfg(unix)]
#[test]
fn mempool_diag_fake_curl_verifies_header_isolation_env_scrubbing_and_stderr_redaction() {
    let dir = tempfile::tempdir().unwrap();
    let target = sample_txid_hex(0x4f);
    let body = json!({
        "tip_height": 300_700,
        "nodes_m": 5,
        "txs": [{
            "txid": target,
            "seen_n": 5,
            "fee_rate": 3100,
            "age_s": 8,
            "valid_through": 300_800,
            "contract_kind": "close"
        }]
    })
    .to_string();

    let make_fake_curl = |name: &str| {
        let script_path = dir.path().join(name);
        let args_log = dir.path().join(format!("{name}.args"));
        let stdin_log = dir.path().join(format!("{name}.stdin"));
        let env_log = dir.path().join(format!("{name}.env"));
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{a}'\ncat > '{s}'\nprintf 'key=%s\\n' \"${{NOIDIUM_API_KEY:-unset}}\" > '{e}'\nprintf '%s\\n' '{b}'\n",
            a = args_log.display(),
            s = stdin_log.display(),
            e = env_log.display(),
            b = body
        );
        std::fs::write(&script_path, script).unwrap();
        set_mode(&script_path, 0o755);
        (script_path, args_log, stdin_log, env_log)
    };

    let api_key = "test-noidium-key-isolated-123";

    // 1. Target api.noidium.com -> Bearer header sent ONLY via stdin, not argv, not env
    let (curl1, args1, stdin1, env1) = make_fake_curl("curl-noidium");
    let report = fetch_noidium_contract_mempool(
        "https://api.noidium.com/v1/mempool?kind=contract",
        &target,
        Some(api_key),
        Some(curl1.to_str().unwrap()),
        Duration::from_secs(5),
    )
    .unwrap();
    assert!(report.found && !report.authoritative);
    assert!(!std::fs::read_to_string(&args1).unwrap().contains(api_key));
    assert!(std::fs::read_to_string(&stdin1)
        .unwrap()
        .contains(&format!("Authorization: Bearer {api_key}")));
    assert_eq!(std::fs::read_to_string(&env1).unwrap().trim(), "key=unset");

    // 2. Target another host -> ZERO auth header in stdin or argv!
    let (curl2, args2, stdin2, _) = make_fake_curl("curl-other");
    let report2 = fetch_noidium_contract_mempool(
        "https://mirror.example.org/v1/mempool?kind=contract",
        &target,
        Some(api_key),
        Some(curl2.to_str().unwrap()),
        Duration::from_secs(5),
    )
    .unwrap();
    assert!(report2.found && !report2.authoritative);
    assert!(!std::fs::read_to_string(&args2).unwrap().contains(api_key));
    assert!(std::fs::read_to_string(&stdin2).unwrap().is_empty());

    // 3. M-12: Failing curl that echoes URL query string & API key on stderr MUST be redacted!
    let failing_curl = dir.path().join("curl-fail.sh");
    std::fs::write(
        &failing_curl,
        format!(
            "#!/bin/sh\ncat >/dev/null\nprintf 'curl: (22) failed https://api.noidium.com/v1/mempool?secret_query=99999 key={api_key}\\n' >&2\nexit 22\n"
        ),
    )
    .unwrap();
    set_mode(&failing_curl, 0o755);
    let err = fetch_noidium_contract_mempool(
        "https://api.noidium.com/v1/mempool?secret_query=99999",
        &target,
        Some(api_key),
        Some(failing_curl.to_str().unwrap()),
        Duration::from_secs(5),
    )
    .unwrap_err();
    let msg = err.to_string();
    assert!(!msg.contains("secret_query=99999"), "query leaked: {msg}");
    assert!(!msg.contains(api_key), "api key leaked: {msg}");
    assert!(msg.contains("https://api.noidium.com"), "host missing: {msg}");
}

// ============================================================================
// 5. CLI HARDENING & END-TO-END TESTS (ALL 4 SUBCOMMANDS + L-4 USAGE)
// ============================================================================

#[test]
fn cli_enforces_flag_url_secret_and_usage_hardening() {
    // L-4: Top-level usage lists all 4 new subcommands
    let (ok, _out, err) = run_bin(&mut bin());
    assert!(!ok);
    for cmd in [
        "noid-preflight",
        "noid-receipt",
        "proof-pool",
        "noid-mempool-diag",
    ] {
        assert!(err.contains(cmd), "top-level USAGE missing {cmd}");
    }

    // H-6: Forbidden secret flags and --unknown=SECRET NEVER echo secret material!
    let secret_canary = "SUPER_SECRET_CANARY_DO_NOT_ECHO_8877";
    for bad_args in [
        vec!["proof-pool", "add", "--secret", secret_canary],
        vec!["proof-pool", "add", &format!("--secret={secret_canary}")],
        vec!["proof-pool", "add", &format!("--secret-hex={secret_canary}")],
        vec!["proof-pool", "add", &format!("--passphrase={secret_canary}")],
        vec!["proof-pool", "status", &format!("--bogus-flag={secret_canary}")],
    ] {
        let (ok, out, err) = run_bin(bin().args(&bad_args));
        assert!(!ok);
        assert!(!out.contains(secret_canary), "stdout leaked secret: {out}");
        assert!(!err.contains(secret_canary), "stderr leaked secret: {err}");
    }

    // H-6: Credentials / query / control chars in --noid-rpc rejected and NEVER leaked!
    let cred_canary = "MY_RPC_CREDENTIAL_9988";
    let (ok, _out, err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-rpc",
        &format!("http://admin:{cred_canary}@127.0.0.1:9601/rpc?tok=secret_tok"),
    ]));
    assert!(!ok);
    assert!(!err.contains(cred_canary), "RPC credential leaked: {err}");
    assert!(!err.contains("secret_tok"), "RPC query leaked: {err}");

    let (ok, _out, err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-rpc",
        "http://127.0.0.1:9601/\r\nX-Evil: 1",
    ]));
    assert!(!ok);
    assert!(!err.contains("X-Evil"), "CRLF leaked: {err}");

    // H-7: Duplicate flags rejected!
    let (ok, _out, err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-rpc",
        "http://127.0.0.1:9601",
        "--min-peers",
        "1",
        "--min-peers",
        "2",
    ]));
    assert!(!ok && err.contains("duplicate flag"), "{err}");

    // M-8: Empty flag values rejected!
    let (ok, _out, err) = run_bin(bin().args(["noid-mempool-diag", "--txid", ""]));
    assert!(!ok && err.contains("non-empty"), "{err}");

    // M-5: --rpc-timeout out of 1..=600 rejected!
    for bad_t in ["0", "601", "999999"] {
        let (ok, _out, err) = run_bin(bin().args([
            "noid-preflight",
            "--noid-rpc",
            "http://127.0.0.1:9601",
            "--rpc-timeout",
            bad_t,
        ]));
        assert!(!ok && err.contains("--rpc-timeout"), "timeout={bad_t}: {err}");
    }

    // M-9: --min-peers 0 rejected!
    let (ok, _out, err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-rpc",
        "http://127.0.0.1:9601",
        "--min-peers",
        "0",
    ]));
    assert!(!ok && err.contains("--min-peers"), "{err}");

    // M-11 & H-3: Symlinked --noid-fixture and permissive (0644) --secret-file / --passphrase-file rejected!
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let real_fx = dir.path().join("real-fx.json");
        std::fs::write(&real_fx, r#"{"description":"x","calls":[]}"#).unwrap();
        let sym_fx = dir.path().join("sym-fx.json");
        symlink(&real_fx, &sym_fx).unwrap();
        let (ok, _out, err) = run_bin(bin().args([
            "noid-preflight",
            "--noid-fixture",
            sym_fx.to_str().unwrap(),
        ]));
        assert!(!ok && err.contains("symlink"), "{err}");

        let secret = Secret::from_bytes([0x66; 32]);
        let bad_pass_file = dir.path().join("loose.pass");
        std::fs::write(&bad_pass_file, "strong-passphrase-123456\n").unwrap();
        set_mode(&bad_pass_file, 0o644);
        let good_sec = dir.path().join("good.sec");
        std::fs::write(&good_sec, secret.stock_import_hex().as_str()).unwrap();
        set_mode(&good_sec, 0o600);
        let rcpt = dir.path().join("r.bin");
        std::fs::write(&rcpt, [0x11u8; 32]).unwrap();
        let (ok, _out, err) = run_bin(bin().args([
            "proof-pool",
            "add",
            "--pool-dir",
            dir.path().join("p").to_str().unwrap(),
            "--variant",
            "raw",
            "--sha256",
            &hex::encode(secret.hashlock()),
            "--addr",
            &secret.authority(Variant::Raw).to_bech32(),
            "--receipt-file",
            rcpt.to_str().unwrap(),
            "--secret-file",
            good_sec.to_str().unwrap(),
            "--passphrase-file",
            bad_pass_file.to_str().unwrap(),
            "--allow-unverified-receipt",
        ]));
        assert!(!ok && err.contains("too permissive"), "{err}");

        set_mode(&bad_pass_file, 0o600);
        set_mode(&good_sec, 0o644);
        let (ok, _out, err) = run_bin(bin().args([
            "proof-pool",
            "add",
            "--pool-dir",
            dir.path().join("p").to_str().unwrap(),
            "--variant",
            "raw",
            "--sha256",
            &hex::encode(secret.hashlock()),
            "--addr",
            &secret.authority(Variant::Raw).to_bech32(),
            "--receipt-file",
            rcpt.to_str().unwrap(),
            "--secret-file",
            good_sec.to_str().unwrap(),
            "--passphrase-file",
            bad_pass_file.to_str().unwrap(),
            "--allow-unverified-receipt",
        ]));
        assert!(!ok && err.contains("too permissive"), "{err}");
    }
}

#[test]
fn cli_subcommands_preflight_receipt_and_proof_pool_end_to_end() {
    let dir = tempfile::tempdir().unwrap();

    // --- noid-preflight (passing & failing with/without --allow-zero-peers) ---
    let fx_zero_peers = dir.path().join("preflight-zero.json");
    std::fs::write(
        &fx_zero_peers,
        serde_json::to_vec_pretty(&json!({
            "description": "zero peer node",
            "calls": [
                {"method": "paranoid_getContractProtocol", "result": sample_protocol_json(true, 3, true)},
                {"method": "paranoid_getPeerCount", "result": 0},
                {"method": "paranoid_getNodeStatus", "result": sample_node_status_json(true, "tip", true)},
                {"method": "paranoid_getChainInfo", "result": sample_chain_info_json()}
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let (ok, out, _err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-fixture",
        fx_zero_peers.to_str().unwrap(),
        "--json",
    ]));
    assert!(!ok, "0 peers must exit non-zero");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["ok"], false);

    let (ok, out, err) = run_bin(bin().args([
        "noid-preflight",
        "--noid-fixture",
        fx_zero_peers.to_str().unwrap(),
        "--allow-zero-peers",
        "--json",
    ]));
    assert!(ok, "{err}");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["ok"], true);

    // --- noid-receipt export + overwrite refusal + verify + import (REAL binary receipt!) ---
    let fx = build_real_receipt_fixture(0x61, 300_900, true, 0);
    let verify_obj = verify_result_json(&fx, true, None);
    let fx_receipt = dir.path().join("receipt-fx.json");
    std::fs::write(
        &fx_receipt,
        serde_json::to_vec_pretty(&json!({
            "description": "real receipt workflow (no canonical field on wire)",
            "calls": [
                {"method": "paranoid_exportObjectReceipt", "result": fx.receipt_hex},
                {"method": "paranoid_verifyObjectReceipt", "result": verify_obj},
                {"method": "paranoid_getBlockHash", "result": fx.block_hash},
                {"method": "paranoid_walletImportObjectReceipt", "result": verify_obj}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    let archive_path = dir.path().join("claim.noid-receipt.json");
    let (ok, out, err) = run_bin(bin().args([
        "noid-receipt",
        "export",
        "--opening-hex",
        &fx.opening_hex,
        "--txid",
        &fx.txid,
        "--out",
        archive_path.to_str().unwrap(),
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(ok, "{err}\n{out}");
    assert!(archive_path.exists());

    // H-11: second export without --force refuses overwrite!
    let (ok, _out, err) = run_bin(bin().args([
        "noid-receipt",
        "export",
        "--opening-hex",
        &fx.opening_hex,
        "--txid",
        &fx.txid,
        "--out",
        archive_path.to_str().unwrap(),
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(!ok && err.contains("already exists"), "{err}");

    let (ok, out, err) = run_bin(bin().args([
        "noid-receipt",
        "verify",
        "--file",
        archive_path.to_str().unwrap(),
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(ok, "{err}\n{out}");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["valid"], true);
    assert_eq!(v["reported_canonical"], Value::Null);
    assert_eq!(v["canonical"], true);
    assert_eq!(v["valid_and_canonical"], true);

    let (ok, _out, err) = run_bin(bin().args([
        "noid-receipt",
        "import",
        "--file",
        archive_path.to_str().unwrap(),
        "--expected-opening-hex",
        &fx.opening_hex,
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(ok, "{err}");

    // --- proof-pool add + status + pop-check (encrypted, verified, M-1 precheck, never prints secret!) + prune ---
    let pool_dir = dir.path().join("cli-pool");
    let shared_home = dir.path().join("swap-home");
    let secret = Secret::from_bytes([0x55; 32]);
    let secret_hex = secret.stock_import_hex();
    let secret_file = dir.path().join("s.hex");
    std::fs::write(&secret_file, secret_hex.as_str()).unwrap();
    let pass_file = dir.path().join("pool.pass");
    std::fs::write(&pass_file, "cli-pool-strong-passphrase-2026\n").unwrap();
    #[cfg(unix)]
    {
        set_mode(&secret_file, 0o600);
        set_mode(&pass_file, 0o600);
    }
    let receipt_bin = dir.path().join("equiv.receipt");
    std::fs::write(&receipt_bin, [0x7eu8; 48]).unwrap();

    // H-5: `proof-pool add` without --equiv-prove or --allow-unverified-receipt MUST fail closed!
    let (ok, _out, err) = run_bin(
        bin()
            .env("NOID_SWAP_HOME", &shared_home)
            .args([
                "proof-pool",
                "add",
                "--pool-dir",
                pool_dir.to_str().unwrap(),
                "--variant",
                "raw",
                "--sha256",
                &hex::encode(secret.hashlock()),
                "--addr",
                &secret.authority(Variant::Raw).to_bech32(),
                "--receipt-file",
                receipt_bin.to_str().unwrap(),
                "--secret-file",
                secret_file.to_str().unwrap(),
                "--passphrase-file",
                pass_file.to_str().unwrap(),
            ]),
    );
    assert!(!ok && err.contains("--equiv-prove"), "{err}");

    // H-5: Fake `equiv-prove` script printing pinned EQUIV_IMAGE_ID verifies and inserts!
    #[cfg(unix)]
    let fake_equiv = {
        let p = dir.path().join("fake-equiv-prove.sh");
        std::fs::write(
            &p,
            format!(
                "#!/bin/sh\nprintf 'OK: exists m with sha256(m) = H and Addr(m) = A\\nimage id: {}\\n'\n",
                hex::encode(EQUIV_IMAGE_ID)
            ),
        )
        .unwrap();
        set_mode(&p, 0o755);
        p
    };
    #[cfg(windows)]
    let fake_equiv = {
        let p = dir.path().join("fake-equiv-prove.cmd");
        std::fs::write(
            &p,
            format!(
                "@echo off\r\necho OK: exists m with sha256(m) = H and Addr(m) = A\r\necho image id: {}\r\n",
                hex::encode(EQUIV_IMAGE_ID)
            ),
        )
        .unwrap();
        p
    };

    let mut add_cmd = bin();
    add_cmd.env("NOID_SWAP_HOME", &shared_home).args([
        "proof-pool",
        "add",
        "--pool-dir",
        pool_dir.to_str().unwrap(),
        "--variant",
        "raw",
        "--sha256",
        &hex::encode(secret.hashlock()),
        "--addr",
        &secret.authority(Variant::Raw).to_bech32(),
        "--receipt-file",
        receipt_bin.to_str().unwrap(),
        "--secret-file",
        secret_file.to_str().unwrap(),
        "--passphrase-file",
        pass_file.to_str().unwrap(),
        "--equiv-prove",
        fake_equiv.to_str().unwrap(),
    ]);

    let (ok, out, err) = run_bin(&mut add_cmd);
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "add printed secret!");
    let added: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(added["receipt_verified"], true);

    // M-1: Unwritable parent directory MUST refuse BEFORE burning the pool entry!
    #[cfg(unix)]
    {
        let ro_dir = dir.path().join("ro-parent");
        std::fs::create_dir_all(&ro_dir).unwrap();
        set_mode(&ro_dir, 0o500);
        let ro_out = ro_dir.join("never-written.json");
        let (ok, _out, err) = run_bin(
            bin()
                .env("NOID_SWAP_HOME", &shared_home)
                .args([
                    "proof-pool",
                    "pop-check",
                    "--pool-dir",
                    pool_dir.to_str().unwrap(),
                    "--variant",
                    "raw",
                    "--swap-tag",
                    "should-not-burn",
                    "--out-secret-file",
                    ro_out.to_str().unwrap(),
                    "--passphrase-file",
                    pass_file.to_str().unwrap(),
                ]),
        );
        set_mode(&ro_dir, 0o700);
        assert!(!ok && err.contains("refusing to burn"), "{err}");
        // Entry was NOT burned!
        assert_eq!(pool_status(&pool_dir).unwrap().available, 1);
    }

    let (ok, out, err) = run_bin(
        bin()
            .env("NOID_SWAP_HOME", &shared_home)
            .args([
                "proof-pool",
                "pop-check",
                "--pool-dir",
                pool_dir.to_str().unwrap(),
                "--variant",
                "raw",
                "--passphrase-file",
                pass_file.to_str().unwrap(),
            ]),
    );
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "check printed secret!");

    let popped_out = dir.path().join("popped-entry.json");
    let (ok, out, err) = run_bin(
        bin()
            .env("NOID_SWAP_HOME", &shared_home)
            .args([
                "proof-pool",
                "pop-check",
                "--pool-dir",
                pool_dir.to_str().unwrap(),
                "--variant",
                "raw",
                "--swap-tag",
                "cli-swap-1",
                "--out-secret-file",
                popped_out.to_str().unwrap(),
                "--passphrase-file",
                pass_file.to_str().unwrap(),
            ]),
    );
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "pop printed secret!");
    assert!(popped_out.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&popped_out).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Verify NOID_SWAP_HOME/hashlocks.txt recorded the popped hashlock (H-5)!
    let reg_text = std::fs::read_to_string(shared_home.join("hashlocks.txt")).unwrap();
    assert!(reg_text.contains(&hex::encode(secret.hashlock())));

    let (ok, out, err) = run_bin(bin().args([
        "proof-pool",
        "status",
        "--pool-dir",
        pool_dir.to_str().unwrap(),
    ]));
    assert!(ok, "{err}\n{out}");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["available"], 0);
    assert_eq!(v["consumed"], 1);

    // --- noid-mempool-diag CLI (Unix fake curl) ---
    #[cfg(unix)]
    {
        let target = sample_txid_hex(0x9a);
        let fake_curl = dir.path().join("cli-diag-curl.sh");
        let body = json!({
            "tip_height": 301_200,
            "nodes_m": 6,
            "txs": [{
                "txid": target,
                "seen_n": 4,
                "fee_rate": 1800,
                "age_s": 12,
                "valid_through": 301_320,
                "contract_kind": "close"
            }]
        })
        .to_string();
        std::fs::write(
            &fake_curl,
            format!("#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{body}'\n"),
        )
        .unwrap();
        set_mode(&fake_curl, 0o755);

        let (ok, out, err) = run_bin(
            bin()
                .args([
                    "noid-mempool-diag",
                    "--txid",
                    &target,
                    "--url",
                    "https://api.noidium.com/v1/mempool?kind=contract",
                    "--curl-path",
                    fake_curl.to_str().unwrap(),
                ])
                .env("NOIDIUM_API_KEY", "cli_secret_api_key_never_logged"),
        );
        assert!(ok, "{err}\n{out}");
        assert!(!out.contains("cli_secret_api_key_never_logged"));
        assert!(!err.contains("cli_secret_api_key_never_logged"));
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["authoritative"], false);
        assert_eq!(v["advisory"], MEMPOOL_DIAG_ADVISORY);
        assert_eq!(v["found"], true);
        assert_eq!(v["seen_n"], 4);
        assert_eq!(v["nodes_m"], 6);
        assert_eq!(v["contract_kind"], "close");
    }
}
