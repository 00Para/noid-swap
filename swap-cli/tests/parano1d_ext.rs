//! Offline integration tests for Part B Parano1d protocol extensions (`swap_cli::parano1d_ext`):
//! - B3: `preflight` (protocol & node health preflight)
//! - B2: `receipts` (portable Parano1d contract receipts & bounds)
//! - B4a: `proof_pool` (pre-proved equivalence proof pool with T9 anti-reuse & burn-before-return)
//! - B6: `mempool_diag` (secondary non-authoritative Noidium mempool diagnostic)
//! - CLI binary tests for `noid-preflight`, `noid-receipt`, `proof-pool`, and `noid-mempool-diag`.

#[path = "common/home.rs"]
mod home;

use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use swap_cli::parano1d_ext::mempool_diag::{
    build_curl_request_plan, fetch_noidium_contract_mempool, parse_noidium_contract_mempool,
    should_send_noidium_api_key, validate_https_url, MempoolDiagError, DEFAULT_DIAG_TIMEOUT,
    MAX_MEMPOOL_DIAG_BODY_BYTES, MEMPOOL_DIAG_ADVISORY,
};
use swap_cli::parano1d_ext::preflight::{evaluate_preflight, PreflightOptions};
use swap_cli::parano1d_ext::proof_pool::{
    insert_entry, peek_check, pool_status, pop_next, prune_consumed, PoolInsertInput,
    ProofPoolError, POOL_INDEX_FILE, POOL_SCHEMA,
};
use swap_cli::parano1d_ext::receipts::{
    export_object_receipt, import_object_receipt, list_object_receipts, validate_receipt_hex,
    verify_object_receipt, watch_object, PortableContractReceipt, ReceiptError,
    MAX_CONTRACT_RECEIPT_BYTES, MAX_CONTRACT_RECEIPT_HEX, OPENING_BYTES, PORTABLE_RECEIPT_SCHEMA,
};
use swap_cli::secret::{Secret, Variant};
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

fn sample_opening_hex(byte: u8) -> String {
    hex::encode(vec![byte; OPENING_BYTES])
}

fn sample_txid_hex(byte: u8) -> String {
    hex::encode([byte; 32])
}

fn sample_protocol_json(
    runtime_available: bool,
    abi_version: u32,
    active_at_next_block: bool,
) -> Value {
    json!({
        "tip_height": 300_500,
        "activation_height": 250_000,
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

fn sample_object_info_json(opening_hex: &str) -> Value {
    json!({
        "abi_version": 3,
        "state": ["0", "0"],
        "address": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
        "opening_hex": opening_hex,
        "code_id": sample_txid_hex(0xcd),
        "state_hex": "00000000000000000000000000000000",
        "program": [],
        "claim_authority": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
        "recovery_authority": "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk",
        "claim_recipient": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
        "recovery_recipient": "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk",
        "deadline_height": 300_738,
        "max_fee_micronoid": 50_000,
        "max_payout_micronoid": 0,
        "min_retained_micronoid": 0,
        "claim_can_continue": false,
        "claim_can_close": true,
        "recovery_can_continue": false,
        "recovery_can_close": true,
        "unrestricted_payout_recipient": false
    })
}

// ============================================================================
// 1. PREFLIGHT TESTS (B3)
// ============================================================================

#[test]
fn preflight_passes_healthy_node_and_gracefully_handles_optional_methods() {
    // Full healthy node
    let rpc = ScriptedRpc(|method, _params| match method {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(4)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(true, "tip", true)),
        "paranoid_getChainInfo" => Ok(sample_chain_info_json()),
        other => Err(RpcError::Remote {
            code: -32601,
            message: format!("unexpected method {other}"),
        }),
    });
    let report = evaluate_preflight(&rpc, &PreflightOptions::default()).unwrap();
    assert!(report.ok, "{:?}", report.reasons);
    assert!(report.reasons.is_empty());
    assert_eq!(report.protocol.abi_version, 3);
    assert_eq!(report.protocol.classes.len(), 3);
    assert_eq!(report.peer_count, 4);
    assert!(report.node_status.as_ref().unwrap().synced);
    assert_eq!(report.chain_info.as_ref().unwrap().height, 300_500);

    // Older mock without getNodeStatus / getChainInfo (-32601 Method not found)
    let older_rpc = ScriptedRpc(|method, _params| match method {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(2)),
        "paranoid_getNodeStatus" | "paranoid_getChainInfo" => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
        other => Err(RpcError::Fixture(format!("unknown {other}"))),
    });
    let report = evaluate_preflight(&older_rpc, &PreflightOptions::default()).unwrap();
    assert!(report.ok, "{:?}", report.reasons);
    assert!(report.node_status.is_none());
    assert!(report.chain_info.is_none());
}

#[test]
fn preflight_fails_closed_on_runtime_abi_activation_peers_and_sync() {
    // runtime_available = false
    let rpc = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(false, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(3)),
        _ => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
    });
    let r = evaluate_preflight(&rpc, &PreflightOptions::default()).unwrap();
    assert!(!r.ok);
    assert!(r.reasons.iter().any(|s| s.contains("runtime_available")));

    // wrong abi_version (2 instead of 3)
    let rpc = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 2, true)),
        "paranoid_getPeerCount" => Ok(json!(3)),
        _ => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
    });
    let r = evaluate_preflight(&rpc, &PreflightOptions::default()).unwrap();
    assert!(!r.ok);
    assert!(r.reasons.iter().any(|s| s.contains("ABI")));

    // active_at_next_block = false
    let rpc = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, false)),
        "paranoid_getPeerCount" => Ok(json!(3)),
        _ => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
    });
    let r = evaluate_preflight(&rpc, &PreflightOptions::default()).unwrap();
    assert!(!r.ok);
    assert!(r.reasons.iter().any(|s| s.contains("not active")));

    // peer_count == 0 fails closed by default, passes with allow_zero_peers = true
    let zero_peers_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(0)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(true, "tip", true)),
        _ => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
    });
    let strict = evaluate_preflight(&zero_peers_rpc, &PreflightOptions::default()).unwrap();
    assert!(!strict.ok);
    assert!(strict.reasons.iter().any(|s| s.contains("peer count")));

    let allowed = evaluate_preflight(
        &zero_peers_rpc,
        &PreflightOptions {
            allow_zero_peers: true,
            ..PreflightOptions::default()
        },
    )
    .unwrap();
    assert!(allowed.ok, "{:?}", allowed.reasons);

    // node_status syncing (synced = false) fails closed even with allow_zero_peers
    let syncing_rpc = ScriptedRpc(|m, _| match m {
        "paranoid_getContractProtocol" => Ok(sample_protocol_json(true, 3, true)),
        "paranoid_getPeerCount" => Ok(json!(5)),
        "paranoid_getNodeStatus" => Ok(sample_node_status_json(false, "state", true)),
        _ => Err(RpcError::Remote {
            code: -32601,
            message: "Method not found".into(),
        }),
    });
    let r = evaluate_preflight(
        &syncing_rpc,
        &PreflightOptions {
            allow_zero_peers: true,
            ..PreflightOptions::default()
        },
    )
    .unwrap();
    assert!(!r.ok);
    assert!(r.reasons.iter().any(|s| s.contains("syncing")));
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
// 2. CONTRACT RECEIPT TESTS (B2)
// ============================================================================

#[test]
fn receipts_watch_list_export_verify_import_and_canonical_distinction() {
    let opening = sample_opening_hex(0x42);
    let other_opening = sample_opening_hex(0x99);
    let txid = sample_txid_hex(0x11);
    let block_hash = sample_txid_hex(0x22);
    let receipt_hex = "deadbeefcafebabe".repeat(16);

    // watch_object
    let watch_rpc = ScriptedRpc(|m, p| {
        assert_eq!(m, "paranoid_walletWatchObject");
        assert_eq!(p, &json!([opening]));
        Ok(sample_object_info_json(&opening))
    });
    let watched = watch_object(&watch_rpc, &opening).unwrap();
    assert_eq!(watched.opening_hex, opening);

    // list_object_receipts (also verifies limit 1..=64 validation before RPC)
    let list_calls = AtomicUsize::new(0);
    let list_rpc = ScriptedRpc(|m, p| {
        list_calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(m, "paranoid_walletListObjectReceipts");
        assert_eq!(p, &json!([opening, null, 16]));
        Ok(json!({
            "height": 300_510,
            "tip_hash": block_hash,
            "entries": [{
                "height": 300_505,
                "txid": txid,
                "terminal": true,
                "authority": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
                "original": sample_object_info_json(&opening),
                "successor": null,
                "input_micronoid": 10_000_000,
                "fee_micronoid": 50_000,
                "retained_micronoid": 0,
                "payout": {
                    "address": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
                    "amount_micronoid": 9_950_000
                },
                "block_hash": block_hash,
                "canonical": true
            }],
            "next_cursor": "cursor-1"
        }))
    });
    assert!(matches!(
        list_object_receipts(&list_rpc, &opening, None, 0),
        Err(ReceiptError::InvalidInput(_))
    ));
    assert!(matches!(
        list_object_receipts(&list_rpc, &opening, None, 65),
        Err(ReceiptError::InvalidInput(_))
    ));
    assert_eq!(list_calls.load(Ordering::SeqCst), 0);
    let page = list_object_receipts(&list_rpc, &opening, None, 16).unwrap();
    assert_eq!(page.entries.len(), 1);
    assert!(page.entries[0].canonical);
    assert_eq!(page.next_cursor.as_deref(), Some("cursor-1"));

    // export_object_receipt
    let export_rpc = ScriptedRpc(|m, p| {
        assert_eq!(m, "paranoid_exportObjectReceipt");
        assert_eq!(p, &json!([opening, txid]));
        Ok(json!(receipt_hex))
    });
    let exported = export_object_receipt(&export_rpc, &opening, &txid).unwrap();
    assert_eq!(exported, receipt_hex);

    // verify_object_receipt: valid=true, canonical=true vs valid=true, canonical=false vs canonical omitted
    let make_verify_json = |valid: bool, canonical: Option<bool>| {
        let mut obj = json!({
            "valid": valid,
            "height": 300_505,
            "txid": txid,
            "terminal": true,
            "authority": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
            "original": sample_object_info_json(&opening),
            "successor": null,
            "input_micronoid": 10_000_000,
            "fee_micronoid": 50_000,
            "retained_micronoid": 0,
            "payout": {
                "address": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
                "amount_micronoid": 9_950_000
            }
        });
        if let Some(c) = canonical {
            obj.as_object_mut().unwrap().insert("canonical".into(), json!(c));
        }
        obj
    };

    let canonical_rpc = ScriptedRpc(|_, _| Ok(make_verify_json(true, Some(true))));
    let ver_canon = verify_object_receipt(&canonical_rpc, &receipt_hex).unwrap();
    assert!(ver_canon.valid);
    assert_eq!(ver_canon.canonical, Some(true));
    assert!(ver_canon.is_valid_and_canonical());
    assert!(!ver_canon.is_valid_non_canonical());

    let orphan_rpc = ScriptedRpc(|_, _| Ok(make_verify_json(true, Some(false))));
    let ver_orphan = verify_object_receipt(&orphan_rpc, &receipt_hex).unwrap();
    assert!(ver_orphan.valid);
    assert_eq!(ver_orphan.canonical, Some(false));
    assert!(!ver_orphan.is_valid_and_canonical());
    assert!(ver_orphan.is_valid_non_canonical());

    let no_canonical_field_rpc = ScriptedRpc(|_, _| Ok(make_verify_json(true, None)));
    let ver_unspecified = verify_object_receipt(&no_canonical_field_rpc, &receipt_hex).unwrap();
    assert!(ver_unspecified.valid);
    assert_eq!(ver_unspecified.canonical, None);
    assert!(!ver_unspecified.is_valid_and_canonical());

    // import_object_receipt with expected_opening_hex
    let import_rpc = ScriptedRpc(|m, p| {
        assert_eq!(m, "paranoid_walletImportObjectReceipt");
        assert_eq!(p, &json!([receipt_hex, opening]));
        Ok(make_verify_json(true, Some(true)))
    });
    let imported = import_object_receipt(&import_rpc, &receipt_hex, &opening).unwrap();
    assert_eq!(imported.txid, txid);

    // If a misbehaving node returns an unrelated opening on import, fail closed locally!
    let mismatch_import_rpc = ScriptedRpc(|_, _| Ok(make_verify_json(true, Some(true))));
    assert!(matches!(
        import_object_receipt(&mismatch_import_rpc, &receipt_hex, &other_opening),
        Err(ReceiptError::Integrity(_))
    ));
}

#[test]
fn receipts_reject_oversized_malformed_hex_before_rpc_and_detect_archive_tampering() {
    let calls = AtomicUsize::new(0);
    let rpc = ScriptedRpc(|_, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok(json!({}))
    });

    // Empty, odd-length, non-hex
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
    // Exact cap passes local validation
    let exact_cap = "bb".repeat(MAX_CONTRACT_RECEIPT_BYTES);
    assert!(validate_receipt_hex(&exact_cap).is_ok());

    // ZERO RPC calls were made for any invalid/oversized receipt!
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    // Portable archive round-trip & SHA-256 tamper detection
    let opening = sample_opening_hex(0x55);
    let txid = sample_txid_hex(0x77);
    let receipt_hex = "0123456789abcdef".repeat(8);
    let ok_rpc = ScriptedRpc(|_, _| {
        Ok(json!({
            "valid": true,
            "canonical": true,
            "height": 301_000,
            "txid": txid,
            "terminal": true,
            "authority": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
            "original": sample_object_info_json(&opening),
            "successor": null,
            "input_micronoid": 5_000_000,
            "fee_micronoid": 50_000,
            "retained_micronoid": 0,
            "payout": {
                "address": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
                "amount_micronoid": 4_950_000
            }
        }))
    });
    let ver = verify_object_receipt(&ok_rpc, &receipt_hex).unwrap();
    let archive =
        PortableContractReceipt::from_verified(&opening, &receipt_hex, &ver, 1_794_312_000)
            .unwrap();
    assert_eq!(archive.schema, PORTABLE_RECEIPT_SCHEMA);

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("close.noid-receipt.json");
    archive.save(&path).unwrap();
    let loaded = PortableContractReceipt::load(&path).unwrap();
    assert_eq!(loaded, archive);

    // Flip 1 byte in receipt_hex on disk -> SHA-256 tamper detection fails closed!
    let mut raw: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let tampered_hex = format!("ff{}", &receipt_hex[2..]);
    raw["receipt_hex"] = json!(tampered_hex);
    std::fs::write(&path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();
    assert!(matches!(
        PortableContractReceipt::load(&path),
        Err(ReceiptError::Integrity(msg)) if msg.contains("receipt_sha256 mismatch")
    ));
}

// ============================================================================
// 3. PROOF POOL TESTS (B4a)
// ============================================================================

fn valid_input_for(secret_byte: u8, variant: Variant, receipt_byte: u8) -> (Secret, PoolInsertInput) {
    let secret = Secret::from_bytes([secret_byte; 32]);
    let sha = hex::encode(secret.hashlock());
    let addr = hex::encode(secret.authority(variant).0);
    let receipt = hex::encode([receipt_byte; 64]);
    let input = PoolInsertInput::new(variant, secret.stock_import_hex().as_str(), sha, addr, receipt);
    (secret, input)
}

#[test]
fn proof_pool_verifies_crypto_enforces_t9_atomic_burn_and_never_leaks_secret() {
    let dir = tempfile::tempdir().unwrap();
    let pool_dir = dir.path().join("pool");

    // Empty status
    let st0 = pool_status(&pool_dir).unwrap();
    assert_eq!(st0.schema, POOL_SCHEMA);
    assert_eq!((st0.total, st0.available, st0.consumed), (0, 0, 0));

    // Reject public test vectors (all-zero and seq_bytes(0))
    let tv_zero = Secret::from_bytes([0u8; 32]);
    let bad_tv = PoolInsertInput::new(
        Variant::Raw,
        tv_zero.stock_import_hex().as_str(),
        hex::encode(tv_zero.hashlock()),
        hex::encode(tv_zero.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert_eq!(
        insert_entry(&pool_dir, &bad_tv),
        Err(ProofPoolError::PublicTestVector)
    );

    // Reject mismatched sha256_hex
    let (s1, _) = valid_input_for(0x41, Variant::Raw, 0xa1);
    let wrong_hash = PoolInsertInput::new(
        Variant::Raw,
        s1.stock_import_hex().as_str(),
        "00".repeat(32),
        hex::encode(s1.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert!(matches!(
        insert_entry(&pool_dir, &wrong_hash),
        Err(ProofPoolError::HashMismatch { .. })
    ));

    // Reject mismatched addr_hex (e.g., raw addr supplied with stock variant)
    let wrong_addr = PoolInsertInput::new(
        Variant::Stock,
        s1.stock_import_hex().as_str(),
        hex::encode(s1.hashlock()),
        hex::encode(s1.authority(Variant::Raw).0),
        "aa".repeat(32),
    );
    assert!(matches!(
        insert_entry(&pool_dir, &wrong_addr),
        Err(ProofPoolError::AddrMismatch { .. })
    ));

    // Insert valid Raw and Stock entries
    let (s_raw, in_raw) = valid_input_for(0x42, Variant::Raw, 0xb1);
    let (s_stock, in_stock) = valid_input_for(0x43, Variant::Stock, 0xb2);
    let raw_secret_str = s_raw.stock_import_hex();

    // Debug on PoolInsertInput must NEVER leak secret
    let dbg_input = format!("{in_raw:?}");
    assert!(!dbg_input.contains(raw_secret_str.as_str()));
    assert!(dbg_input.contains("<redacted>"));

    let idx_raw = insert_entry(&pool_dir, &in_raw).unwrap();
    let idx_stock = insert_entry(&pool_dir, &in_stock).unwrap();

    // Check file permissions on Unix (0600 on entry file, 0700 on entries dir)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let entry_file = pool_dir.join("entries").join(format!("{}.json", idx_raw.id));
        let mode = std::fs::metadata(&entry_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "sealed entry must be 0600, got {mode:o}");
        let dir_mode = std::fs::metadata(pool_dir.join("entries"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "entries dir must be 0700, got {dir_mode:o}");
    }

    // pool-index.json must NEVER contain secret_hex
    let index_text = std::fs::read_to_string(pool_dir.join(POOL_INDEX_FILE)).unwrap();
    assert!(!index_text.contains(raw_secret_str.as_str()));
    assert!(!index_text.contains(s_stock.stock_import_hex().as_str()));

    // T9: reject duplicate insert while available
    assert!(matches!(
        insert_entry(&pool_dir, &in_raw),
        Err(ProofPoolError::DuplicateHashlock(_))
    ));

    // Check status counts
    let st = pool_status(&pool_dir).unwrap();
    assert_eq!(st.available, 2);
    assert_eq!(st.consumed, 0);
    assert_eq!(st.raw.available, 1);
    assert_eq!(st.stock.available, 1);
    assert!(!format!("{st:?}").contains(raw_secret_str.as_str()));

    // peek_check verifies integrity without burning
    let peeked = peek_check(&pool_dir, Variant::Raw).unwrap();
    assert_eq!(peeked.id, idx_raw.id);
    assert_eq!(pool_status(&pool_dir).unwrap().raw.available, 1);

    // Atomic burn-before-return pop_next
    let popped = pop_next(&pool_dir, Variant::Raw, "swap-btc-001").unwrap();
    assert_eq!(popped.id, idx_raw.id);
    assert_eq!(popped.secret_hex(), raw_secret_str.as_str());
    assert_eq!(popped.swap_tag, "swap-btc-001");
    // Debug of PoppedPoolEntry must NEVER leak secret
    let dbg_popped = format!("{popped:?}");
    assert!(!dbg_popped.contains(raw_secret_str.as_str()));
    assert!(dbg_popped.contains("<redacted>"));

    // Sealed secret file on disk was deleted before return!
    assert!(!pool_dir
        .join("entries")
        .join(format!("{}.json", idx_raw.id))
        .exists());

    // Second pop for Variant::Raw must fail (PoolEmpty)
    assert_eq!(
        pop_next(&pool_dir, Variant::Raw, "swap-btc-002").unwrap_err(),
        ProofPoolError::PoolEmpty {
            variant: Variant::Raw
        }
    );

    // T9: reject re-insert of ALREADY CONSUMED secret/hashlock!
    assert!(matches!(
        insert_entry(&pool_dir, &in_raw),
        Err(ProofPoolError::DuplicateHashlock(_))
    ));

    // Prune retains consumed tombstones and STILL rejects T9 re-insert!
    let orphan = pool_dir.join("entries").join("orphan-stale.json");
    std::fs::write(&orphan, b"{}").unwrap();
    let prune = prune_consumed(&pool_dir).unwrap();
    assert_eq!(prune.removed_entry_files, 1);
    assert_eq!(prune.retained_consumed_tombstones, 1);
    assert_eq!(prune.available_entries, 1);
    assert!(!orphan.exists());
    assert!(matches!(
        insert_entry(&pool_dir, &in_raw),
        Err(ProofPoolError::DuplicateHashlock(_))
    ));

    // Stock entry is still intact and pops cleanly
    let popped_stock = pop_next(&pool_dir, Variant::Stock, "swap-btc-stock-1").unwrap();
    assert_eq!(popped_stock.id, idx_stock.id);
    assert_eq!(popped_stock.secret().unwrap(), s_stock);

    // Tampered sealed entry on disk is rejected on pop_next BEFORE burning!
    let (_s_tamper, in_tamper) = valid_input_for(0x44, Variant::Raw, 0xb3);
    let idx_tamper = insert_entry(&pool_dir, &in_tamper).unwrap();
    let sealed_file = pool_dir.join("entries").join(format!("{}.json", idx_tamper.id));
    let mut sealed_json: Value =
        serde_json::from_slice(&std::fs::read(&sealed_file).unwrap()).unwrap();
    sealed_json["secret_hex"] = json!("45".repeat(32));
    std::fs::write(&sealed_file, serde_json::to_vec_pretty(&sealed_json).unwrap()).unwrap();
    assert!(matches!(
        pop_next(&pool_dir, Variant::Raw, "swap-tampered"),
        Err(ProofPoolError::HashMismatch { .. })
    ));
    // Verify it was NOT burned because validation failed before burn
    assert_eq!(pool_status(&pool_dir).unwrap().raw.available, 1);
}

// ============================================================================
// 4. MEMPOOL DIAGNOSTIC TESTS (B6)
// ============================================================================

#[test]
fn mempool_diag_parses_found_and_not_found_and_rejects_oversized_or_malformed() {
    let target = sample_txid_hex(0x3a);
    let other = sample_txid_hex(0x5b);

    let payload = serde_json::to_vec(&json!({
        "tip_height": 300_612,
        "nodes_m": 7,
        "txs": [
            {
                "txid": other,
                "seen_n": 7,
                "fee_rate": 1200,
                "age_s": 4,
                "valid_through": 300_750,
                "contract_kind": "call"
            },
            {
                "txid": target,
                "seen_n": 6,
                "nodes_m": 7,
                "fee_rate": 2500,
                "age_s": 19,
                "valid_through": 300_756,
                "contract_kind": "close"
            }
        ]
    }))
    .unwrap();

    let found = parse_noidium_contract_mempool(&payload, &target).unwrap();
    assert!(!found.authoritative);
    assert_eq!(found.advisory, MEMPOOL_DIAG_ADVISORY);
    assert!(found.found);
    assert_eq!(found.tip_height, Some(300_612));
    assert_eq!(found.nodes_m, Some(7));
    assert_eq!(found.seen_n, Some(6));
    assert_eq!(found.fee_rate, Some(2500));
    assert_eq!(found.age_s, Some(19));
    assert_eq!(found.valid_through, Some(300_756));
    assert_eq!(found.contract_kind.as_deref(), Some("close"));

    let missing_tx = sample_txid_hex(0xee);
    let not_found = parse_noidium_contract_mempool(&payload, &missing_tx).unwrap();
    assert!(!not_found.authoritative);
    assert_eq!(not_found.advisory, MEMPOOL_DIAG_ADVISORY);
    assert!(!not_found.found);
    assert_eq!(not_found.tip_height, Some(300_612));
    assert_eq!(not_found.nodes_m, Some(7));
    assert_eq!(not_found.seen_n, None);
    assert_eq!(not_found.contract_kind, None);

    // Oversized body (> 512 KiB) rejected fail-closed
    let oversized = vec![b' '; MAX_MEMPOOL_DIAG_BODY_BYTES + 1];
    assert!(matches!(
        parse_noidium_contract_mempool(&oversized, &target),
        Err(MempoolDiagError::ResponseTooLarge { .. })
    ));

    // Malformed payloads rejected without panicking
    for bad in [
        b"not json".as_slice(),
        b"[]".as_slice(),
        b"{}".as_slice(),
        br#"{"txs":"not-an-array"}"#.as_slice(),
        br#"{"tip_height":"abc","txs":[]}"#.as_slice(),
        br#"{"txs":[123]}"#.as_slice(),
        br#"{"txs":[{"txid":"short"}]}"#.as_slice(),
        br#"{"txs":[{"txid":"3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a","fee_rate":-5}]}"#.as_slice(),
    ] {
        assert!(
            matches!(
                parse_noidium_contract_mempool(bad, &target),
                Err(MempoolDiagError::Decode(_))
            ),
            "expected Decode error for {:?}",
            String::from_utf8_lossy(bad)
        );
    }
}

#[test]
fn mempool_diag_isolates_api_key_strictly_to_api_noidium_com_over_https() {
    assert!(should_send_noidium_api_key(
        "https://api.noidium.com/v1/mempool?kind=contract"
    ));
    assert!(should_send_noidium_api_key(
        "HTTPS://API.NOIDIUM.COM:443/v1/mempool?kind=contract"
    ));

    for non_noidium in [
        "https://evil.example/v1/mempool?kind=contract",
        "https://api.noidium.com.evil.example/v1/mempool",
        "https://sub.api.noidium.com/v1/mempool",
        "https://api.noidium.com:8443/v1/mempool",
        "http://api.noidium.com/v1/mempool",
        "https://api.noidium.com@evil.example/v1/mempool",
    ] {
        assert!(!should_send_noidium_api_key(non_noidium), "{non_noidium}");
    }

    // Non-HTTPS URL rejected outright
    assert!(matches!(
        validate_https_url("http://api.noidium.com/v1/mempool"),
        Err(MempoolDiagError::InvalidInput(_))
    ));

    let secret_key = "noidium_super_secret_test_key_9988";

    // Plan for api.noidium.com: attaches auth ONLY via stdin config (never in argv or Debug)
    let plan_ok = build_curl_request_plan(
        "https://api.noidium.com/v1/mempool?kind=contract",
        Some(secret_key),
        DEFAULT_DIAG_TIMEOUT,
    )
    .unwrap();
    assert!(plan_ok.sends_auth_header);
    assert!(plan_ok.has_stdin_auth_config());
    assert!(!plan_ok.args.iter().any(|a| a.contains(secret_key)));
    assert!(!format!("{plan_ok:?}").contains(secret_key));
    assert!(plan_ok.args.contains(&"--max-redirs".to_string()));
    assert!(plan_ok.args.contains(&"=https".to_string()));
    assert!(!plan_ok.args.contains(&"-L".to_string()));

    // Plan for another HTTPS host: NEVER attaches NOIDIUM_API_KEY
    let plan_other = build_curl_request_plan(
        "https://other-explorer.example/v1/mempool?kind=contract",
        Some(secret_key),
        DEFAULT_DIAG_TIMEOUT,
    )
    .unwrap();
    assert!(!plan_other.sends_auth_header);
    assert!(!plan_other.has_stdin_auth_config());
    assert!(!plan_other.args.iter().any(|a| a.contains(secret_key)));
}

#[cfg(unix)]
#[test]
fn mempool_diag_fake_curl_verifies_header_isolation_and_env_scrubbing() {
    use std::os::unix::fs::PermissionsExt as _;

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
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();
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
}

// ============================================================================
// 5. CLI END-TO-END TESTS FOR ALL 4 SUBCOMMANDS
// ============================================================================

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

    // --- noid-receipt export + verify + import ---
    let opening = sample_opening_hex(0x61);
    let txid = sample_txid_hex(0x62);
    let receipt_hex = "aabbccdd".repeat(12);
    let verify_obj = json!({
        "valid": true,
        "canonical": true,
        "height": 300_900,
        "txid": txid,
        "terminal": true,
        "authority": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
        "original": sample_object_info_json(&opening),
        "successor": null,
        "input_micronoid": 8_000_000,
        "fee_micronoid": 50_000,
        "retained_micronoid": 0,
        "payout": {
            "address": "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2",
            "amount_micronoid": 7_950_000
        }
    });
    let fx_receipt = dir.path().join("receipt-fx.json");
    std::fs::write(
        &fx_receipt,
        serde_json::to_vec_pretty(&json!({
            "description": "receipt workflow",
            "calls": [
                {"method": "paranoid_exportObjectReceipt", "result": receipt_hex},
                {"method": "paranoid_verifyObjectReceipt", "result": verify_obj},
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
        &opening,
        "--txid",
        &txid,
        "--out",
        archive_path.to_str().unwrap(),
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(ok, "{err}\n{out}");
    assert!(archive_path.exists());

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
    assert_eq!(v["canonical"], true);
    assert_eq!(v["valid_and_canonical"], true);

    let (ok, _out, err) = run_bin(bin().args([
        "noid-receipt",
        "import",
        "--file",
        archive_path.to_str().unwrap(),
        "--expected-opening-hex",
        &opening,
        "--noid-fixture",
        fx_receipt.to_str().unwrap(),
    ]));
    assert!(ok, "{err}");

    // --- proof-pool add + status + pop-check (never prints secret to stdout!) + prune ---
    let pool_dir = dir.path().join("cli-pool");
    let secret = Secret::from_bytes([0x55; 32]);
    let secret_hex = secret.stock_import_hex();
    let secret_file = dir.path().join("s.hex");
    std::fs::write(&secret_file, secret_hex.as_str()).unwrap();
    let receipt_bin = dir.path().join("equiv.receipt");
    std::fs::write(&receipt_bin, [0x7eu8; 48]).unwrap();

    let (ok, out, err) = run_bin(bin().args([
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
    ]));
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "add printed secret!");

    let (ok, out, err) = run_bin(bin().args([
        "proof-pool",
        "pop-check",
        "--pool-dir",
        pool_dir.to_str().unwrap(),
        "--variant",
        "raw",
    ]));
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "check printed secret!");

    let popped_out = dir.path().join("popped-entry.json");
    let (ok, out, err) = run_bin(bin().args([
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
    ]));
    assert!(ok, "{err}\n{out}");
    assert!(!out.contains(secret_hex.as_str()), "pop printed secret!");
    assert!(popped_out.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&popped_out).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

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
        use std::os::unix::fs::PermissionsExt as _;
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
        std::fs::write(&fake_curl, format!("#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{body}'\n"))
            .unwrap();
        std::fs::set_permissions(&fake_curl, std::fs::Permissions::from_mode(0o755)).unwrap();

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
