//! End-to-end integration tests for `swap-cli mm-vault` (`mm_vault_store` + `mm_vault_cli`),
//! multi-vault shard pool integration with `MakerEngine::tick`, and regression tests for all
//! adversarial audit findings (C1, H1–H4, M1–M2, L1–L6).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use htlc_harness::mm_vault::{verify_mm_vault_call, MIN_CONTINUING_PAYMENT_FEE_BASE};
use noid_gkr::wallet_authorization::WalletAuthorizationBundle;
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectIntent;
use serde_json::{json, Value};
use tempfile::TempDir;

use swap_cli::bundle::CheckedBundle;
use swap_cli::client::{IntentSubmitter, RpcSubmitter};
use swap_cli::maker::config::{
    MakerAsset, MakerChain, MakerConfig, MakerMode, MakerRiskLimits, MarketConfig, MmVaultConfig,
    MAKER_CONFIG_VERSION,
};
use swap_cli::maker::daemon::{
    inspect_shard_pool, ChainHealth, LiveAuthorization, MakerEngine, MakerTickInputs,
};
use swap_cli::maker::pricing::{PricePair, QuoteSide, ReferencePrices};
use swap_cli::maker::state::{MakerState, OpenMakerSwap};
use swap_cli::mm_vault_cli::{
    create_vault, fund_htlc_from_vault, fund_htlc_from_vault_checked,
    fund_htlc_from_vault_classified, fund_htlc_from_vault_classified_with_preprove, fund_vault,
    fund_vault_checked, load_noid_key_file, match_vault_wallets, offline_vault_status,
    recover_vault, recover_vault_checked, run_mm_vault_cmd, sync_vault, sync_vault_checked,
    CreateVaultRequest, FundHtlcRequest, FundVaultRequest, MatchWalletRequest,
    PeriodResetPreproveConfig, RecoverVaultRequest,
};
use swap_cli::mm_vault_store::{
    read_successor_log, successor_log_path, MmVaultState, VaultTxKind, DEFAULT_MAX_EPOCH_WARN_BLOCKS, MAX_RETAINED_HISTORY,
    SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
};
use swap_cli::params::{self, ContractVersion, EthAsset, ProfileName, NOID_FINALITY_DEPTH};
use swap_cli::parano1d_ext::preflight::PreflightOptions;
use swap_cli::secret::{LockKind, Secret, Variant};
use swap_cli::sol_params::{SolAsset, SolProfileName};
use swap_cli::sol_swapfile::SolSwapPublic;
use swap_cli::solkey::pubkey_b58;
use swap_cli::swapfile::{EthParams, SwapPublic};
use swap_cli::wallet::key::{RecoveryAuthority, WalletFile, WalletKey};
use swap_cli::wallet::send::verify_plain_intent_bytes;
use swap_cli::watch::{RpcError, ScriptedRpc};

const START_HEIGHT: u64 = 300_000;
const PERIOD_BLOCKS: u64 = 1_000;
const BUDGET: u64 = 50_000_000;
const MAX_PAYOUT: u64 = 20_000_000;
const MIN_RETAINED: u64 = 1_000_000;
const RECOVER_AT: u64 = START_HEIGHT + 5_000;
const NOW_UNIX: u64 = 1_800_000_000;

#[derive(Clone, Debug)]
struct MockSlot {
    slot_index: u32,
    value: u64,
    creation_id: u64,
    owner: String,
}

#[derive(Clone, Debug)]
struct MockNodeState {
    tip: u64,
    synced: bool,
    testnet: bool,
    isolated_mining: bool,
    peers: u64,
    abi_version: u16,
    fee_1_1: u64,
    fee_1_2: u64,
    epoch_anchor: [u8; 32],
    next_slot_hint: u32,
    /// Optional fixed tip header timestamp (defaults to fresh current wall-clock Unix time).
    tip_timestamp_override: Option<u64>,
    /// Canonical block hash overrides by height (otherwise deterministic hash derived from height).
    block_hashes: HashMap<u64, String>,
    /// Confirmed transactions by lowercase txid -> (inclusion_height, block_hash).
    confirmed_txs: HashMap<String, (u64, String)>,
    /// Map of opening_hex -> live instances at that opening's root.
    object_slots: HashMap<String, Vec<MockSlot>>,
    /// Map of owner bech32 -> live plain UTXOs for `paranoid_getSlotsByOwner`.
    owner_slots: HashMap<String, Vec<MockSlot>>,
    /// Submitted raw intent hexes (in order).
    submitted_intents: Vec<String>,
    /// Optional forced submit error (e.g. simulate network timeout or RPC rejection).
    fail_submit_once: Option<RpcError>,
    /// Optional flag to return `slot: null` alongside `matches_opening: true` (L1 test).
    return_null_status_slot: bool,
    /// Optional countdown of `paranoid_blockCount` calls before auto-bumping `tip += delta` (H1/H-6 post-prove race test).
    bump_tip_on_block_count_call: Option<usize>,
    bump_tip_delta: u64,
    block_count_calls: usize,
    /// Recorded RPC methods called.
    call_log: Vec<String>,
}

fn mock_block_hash_for(height: u64) -> String {
    let mut h = [0xaa_u8; 32];
    h[0..8].copy_from_slice(&height.to_be_bytes());
    hex::encode(h)
}

fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(NOW_UNIX)
}

impl MockNodeState {
    fn new(tip: u64) -> Self {
        Self {
            tip,
            synced: true,
            testnet: false,
            isolated_mining: false,
            peers: 8,
            abi_version: 3,
            fee_1_1: 5_800,
            fee_1_2: 12_000,
            epoch_anchor: [0x42u8; 32],
            next_slot_hint: 500,
            tip_timestamp_override: None,
            block_hashes: HashMap::new(),
            confirmed_txs: HashMap::new(),
            object_slots: HashMap::new(),
            owner_slots: HashMap::new(),
            submitted_intents: Vec::new(),
            fail_submit_once: None,
            return_null_status_slot: false,
            bump_tip_on_block_count_call: None,
            bump_tip_delta: 1,
            block_count_calls: 0,
            call_log: Vec::new(),
        }
    }

    fn canonical_block_hash(&self, height: u64) -> String {
        self.block_hashes
            .get(&height)
            .cloned()
            .unwrap_or_else(|| mock_block_hash_for(height))
    }

    fn confirm_tx(&mut self, txid: &str, height: u64, block_hash: Option<&str>) {
        let bh = block_hash
            .map(str::to_string)
            .unwrap_or_else(|| self.canonical_block_hash(height));
        self.block_hashes.insert(height, bh.clone());
        self.confirmed_txs
            .insert(txid.to_ascii_lowercase(), (height, bh));
    }

    fn unconfirm_tx(&mut self, txid: &str) {
        self.confirmed_txs.remove(&txid.to_ascii_lowercase());
    }

    fn set_object_slot(
        &mut self,
        opening_hex: &str,
        root_addr: &str,
        slot: u32,
        value: u64,
        cid: u64,
    ) {
        self.object_slots.insert(
            opening_hex.to_string(),
            vec![MockSlot {
                slot_index: slot,
                value,
                creation_id: cid,
                owner: root_addr.to_string(),
            }],
        );
    }

    fn add_object_slot(
        &mut self,
        opening_hex: &str,
        root_addr: &str,
        slot: u32,
        value: u64,
        cid: u64,
    ) {
        self.object_slots
            .entry(opening_hex.to_string())
            .or_default()
            .push(MockSlot {
                slot_index: slot,
                value,
                creation_id: cid,
                owner: root_addr.to_string(),
            });
    }

    fn clear_object_slots(&mut self, opening_hex: &str) {
        self.object_slots.remove(opening_hex);
    }
}

fn make_rpc(
    state: Arc<Mutex<MockNodeState>>,
) -> ScriptedRpc<impl Fn(&str, &Value) -> Result<Value, RpcError>> {
    ScriptedRpc(move |method: &str, params: &Value| {
        let mut st = state.lock().unwrap();
        st.call_log.push(method.to_string());
        match method {
            "paranoid_blockCount" => {
                st.block_count_calls += 1;
                if let Some(target_n) = st.bump_tip_on_block_count_call {
                    if st.block_count_calls == target_n {
                        st.tip = st.tip.saturating_add(st.bump_tip_delta);
                    }
                }
                Ok(json!(st.tip))
            }
            "paranoid_getEpochAnchor" => Ok(json!(hex::encode(st.epoch_anchor))),
            "paranoid_getContractProtocol" => Ok(json!({
                "tip_height": st.tip,
                "activation_height": 100_000,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30,
                "abi_version": st.abi_version,
                "instructions": 16,
                "persistent_registers": 2,
                "classes": [{
                    "class": "standard",
                    "pages": 8,
                    "live_inputs": 64,
                    "contract_calls": 4
                }]
            })),
            "paranoid_getPeerCount" => Ok(json!(st.peers)),
            "paranoid_getNodeStatus" => Ok(json!({
                "synced": st.synced,
                "sync_stage": if st.synced { "synced" } else { "headers" },
                "testnet": st.testnet,
                "mining": false,
                "mining_ready": false,
                "isolated_mining": st.isolated_mining,
                "p2p_healthy": st.peers > 0,
                "p2p_connected_peers": st.peers,
                "p2p_dispatchable_peers": st.peers
            })),
            "paranoid_getChainInfo" => Ok(json!({
                "height": st.tip,
                "best_hash": st.canonical_block_hash(st.tip),
                "active_slot_count": 100_000,
                "log_slots": 24
            })),
            "paranoid_getBlockHeader" => {
                let h = params.get(0).and_then(Value::as_u64).unwrap_or(st.tip);
                let ts = st
                    .tip_timestamp_override
                    .unwrap_or_else(|| now_unix_secs().saturating_sub(10));
                Ok(json!({
                    "height": h,
                    "hash": st.canonical_block_hash(h),
                    "timestamp": ts
                }))
            }
            "paranoid_getBlockHash" => {
                let h = params.get(0).and_then(Value::as_u64).unwrap_or(st.tip);
                Ok(json!(st.canonical_block_hash(h)))
            }
            "paranoid_getTx" => {
                let txid = params
                    .get(0)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                match st.confirmed_txs.get(&txid) {
                    Some((height, block_hash)) => Ok(json!({
                        "tx_hash": txid,
                        "height": height,
                        "block_hash": block_hash,
                        "tx_position": 1
                    })),
                    None => Ok(Value::Null),
                }
            }
            "paranoid_estimateFeeDetailed" => {
                let n_in = params.get(0).and_then(Value::as_u64).unwrap_or(1);
                let n_out = params.get(1).and_then(Value::as_u64).unwrap_or(1);
                let fee = if n_in == 1 && n_out == 2 {
                    st.fee_1_2
                } else {
                    st.fee_1_1
                };
                Ok(json!({
                    "fee_micronoid": fee,
                    "n_inputs": n_in,
                    "n_outputs": n_out,
                    "breakdown": {
                        "required_total": fee,
                        "relay_floor": fee
                    }
                }))
            }
            "paranoid_getMempoolStats" => Ok(json!({
                "size": 3,
                "capacity": 4096,
                "fee_floor": 5_800
            })),
            "paranoid_getSlotHintsSalted" => {
                let count = params.get(0).and_then(Value::as_u64).unwrap_or(1) as usize;
                let mut out = Vec::with_capacity(count);
                for _ in 0..count {
                    out.push(st.next_slot_hint);
                    st.next_slot_hint += 1;
                }
                Ok(json!(out))
            }
            "paranoid_getSlotsByOwner" => {
                let owner = params.get(0).and_then(Value::as_str).unwrap_or("");
                let slots = st.owner_slots.get(owner).cloned().unwrap_or_default();
                let wire: Vec<Value> = slots
                    .iter()
                    .map(|s| {
                        json!({
                            "slot_index": s.slot_index,
                            "value": s.value,
                            "creation_id": s.creation_id,
                            "owner": s.owner,
                            "empty": false
                        })
                    })
                    .collect();
                Ok(json!(wire))
            }
            "paranoid_getObjectInstances" => {
                let opening_hex = params.get(0).and_then(Value::as_str).unwrap_or("");
                let slots = st.object_slots.get(opening_hex).cloned().unwrap_or_default();
                let wire: Vec<Value> = slots
                    .iter()
                    .map(|s| {
                        json!({
                            "slot_index": s.slot_index,
                            "value": s.value,
                            "creation_id": s.creation_id,
                            "owner": s.owner,
                            "empty": false
                        })
                    })
                    .collect();
                Ok(json!({
                    "address": slots.first().map(|s| s.owner.as_str()).unwrap_or(""),
                    "height": st.tip,
                    "tip_hash": "aa".repeat(32),
                    "slots": wire,
                    "next_slot": Value::Null
                }))
            }
            "paranoid_getObjectStatus" => {
                let opening_hex = params.get(0).and_then(Value::as_str).unwrap_or("");
                let slot_idx = params.get(1).and_then(Value::as_u64).unwrap_or(0) as u32;
                let found = st
                    .object_slots
                    .get(opening_hex)
                    .and_then(|v| v.iter().find(|s| s.slot_index == slot_idx))
                    .cloned();
                match found {
                    Some(s) if st.return_null_status_slot => Ok(json!({
                        "matches_opening": true,
                        "active_authority": s.owner,
                        "tip_height": st.tip,
                        "slot": Value::Null
                    })),
                    Some(s) => Ok(json!({
                        "matches_opening": true,
                        "active_authority": s.owner,
                        "tip_height": st.tip,
                        "slot": {
                            "slot_index": s.slot_index,
                            "value": s.value,
                            "creation_id": s.creation_id,
                            "owner": s.owner,
                            "empty": false
                        }
                    })),
                    None => Ok(json!({
                        "matches_opening": false,
                        "tip_height": st.tip,
                        "slot": Value::Null
                    })),
                }
            }
            "paranoid_submitTxIntent" => {
                if let Some(err) = st.fail_submit_once.take() {
                    return Err(err);
                }
                let intent_hex = params
                    .get(0)
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::Decode("expected intent hex".into()))?;
                let bytes = hex::decode(intent_hex)
                    .map_err(|e| RpcError::Decode(format!("intent hex: {e}")))?;

                let txid_hex = if let Ok(obj_intent) = ObjectIntent::from_bytes(&bytes) {
                    let page = obj_intent
                        .spend
                        .pages
                        .first()
                        .ok_or_else(|| RpcError::Decode("missing page".into()))?;
                    let bundle = WalletAuthorizationBundle::from_bytes(
                        &obj_intent.spend.authorization_bytes,
                    )
                    .map_err(|e| RpcError::Decode(format!("bad auth bundle: {e:?}")))?;
                    let call_height = st.tip + 1;
                    verify_mm_vault_call(page, &obj_intent.opening, call_height, &bundle)
                        .map_err(|e| RpcError::Remote {
                            code: -32000,
                            message: format!("vault proof rejected: {e}"),
                        })?;
                    let txid = noid_tx::hash_paged_spend(&obj_intent.spend.pages)
                        .map_err(|e| RpcError::Decode(format!("txid: {e:?}")))?;
                    hex::encode(txid.0)
                } else {
                    let (_, txid) = verify_plain_intent_bytes(&bytes, st.tip + 1).map_err(|e| {
                        RpcError::Remote {
                            code: -32000,
                            message: format!("plain proof rejected: {e}"),
                        }
                    })?;
                    hex::encode(txid)
                };

                st.submitted_intents.push(intent_hex.to_string());
                Ok(json!(txid_hex))
            }
            other => Err(RpcError::Fixture(format!("unhandled RPC method: {other}"))),
        }
    })
}

fn test_wallet_key(seed: u8) -> WalletKey {
    WalletKey::from_secret(Secret::from_bytes(htlc_harness::seq_bytes(seed)))
}

fn write_alice_bundle_at(
    dir: &Path,
    name: &str,
    alice_recovery: &Address,
    bob_noid: &Address,
    amount_micronoid: u64,
    h_create: u64,
    secret_seed: u8,
) -> (PathBuf, SwapPublic) {
    let secret = Secret::from_bytes(htlc_harness::seq_bytes(secret_seed));
    let public = SwapPublic::build_with_options(
        &secret,
        Variant::Raw,
        ProfileName::Production,
        ContractVersion::V2,
        alice_recovery,
        bob_noid,
        amount_micronoid,
        5_800,
        h_create,
        EthParams {
            chain_id: 1,
            contract: params::MAINNET_HTLC_POSEIDON_V2,
            code_hash: Some(params::code_hash_for(LockKind::Poseidon)),
            lock_kind: LockKind::Poseidon,
            asset: EthAsset::Eth,
            token: None,
            amount_wei: 10u128.pow(16),
            alice_receiver: [0xa1; 20],
            bob_sender: [0xb0; 20],
        },
    )
    .expect("valid SwapPublic");
    let checked = CheckedBundle::new(&public).expect("checked bundle");
    let path = dir.join(name);
    std::fs::write(&path, checked.to_pretty_json().unwrap()).unwrap();
    (path, public)
}

fn write_alice_bundle(
    dir: &Path,
    name: &str,
    alice_recovery: &Address,
    bob_noid: &Address,
    amount_micronoid: u64,
    secret_seed: u8,
) -> (PathBuf, SwapPublic) {
    write_alice_bundle_at(
        dir,
        name,
        alice_recovery,
        bob_noid,
        amount_micronoid,
        START_HEIGHT,
        secret_seed,
    )
}

fn default_create_req(
    out_path: PathBuf,
    vault_id: &str,
    spending: &Address,
    recovery: &Address,
) -> CreateVaultRequest {
    CreateVaultRequest {
        out_path,
        vault_id: vault_id.to_string(),
        spending_key: spending.to_bech32(),
        recovery_key: recovery.to_bech32(),
        payout_recipient: None,
        start_height: START_HEIGHT,
        period_blocks: PERIOD_BLOCKS,
        budget_micronoid: BUDGET,
        max_payout_micronoid: MAX_PAYOUT,
        max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        min_retained_micronoid: MIN_RETAINED,
        recover_at: RECOVER_AT,
        expected_claim_fee_micronoid: Some(SAFE_OCCUPANCY_MAX_FEE_MICRONOID),
        allow_low_occupancy_fee: false,
    }
}

#[test]
fn full_lifecycle_create_fund_sync_htlc_retry_18conf_reorg_boundary_expired_and_recover() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("shard-0.mm-vault.json");
    let spending_key = test_wallet_key(0x21);
    let recovery_key = test_wallet_key(0x42);
    let funder_key = test_wallet_key(0x63);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0x84));

    // 1. Create vault shard.
    let create_rep = create_vault(&default_create_req(
        vault_path.clone(),
        "shard-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .expect("create_vault");
    assert!(create_rep.ok);
    assert_eq!(create_rep.vault_id, "shard-0");
    assert_eq!(create_rep.next_boundary_height, START_HEIGHT + PERIOD_BLOCKS);
    assert_eq!(create_rep.rpc_definition_json["kind"], "period_budget_wallet");
    assert!(create_rep.warnings.is_empty());

    // Prepare mock Parano1d node + MakerState parity mirror.
    let initial_vault_balance = 120_000_000u64;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 10)));
    {
        let mut ns = node_state.lock().unwrap();
        ns.owner_slots.insert(
            funder_key.address().to_bech32(),
            vec![MockSlot {
                slot_index: 10,
                value: 150_000_000,
                creation_id: 1,
                owner: funder_key.address().to_bech32(),
            }],
        );
    }
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock-node", &submitter)];

    // 2. Fund vault from standard WalletKey (persists SendRecord BEFORE submit).
    let fund_rep = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: initial_vault_balance,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .expect("fund_vault");
    assert!(fund_rep.ok);
    assert!(!fund_rep.resent_existing);
    assert_eq!(fund_rep.target_root, create_rep.root_address);
    assert_eq!(fund_rep.submit.as_ref().unwrap().verdict, "sent");
    let expected_change = 150_000_000 - initial_vault_balance - fund_rep.fee_micronoid;
    assert_eq!(fund_rep.change_micronoid, expected_change);
    assert!(Path::new(&fund_rep.record_path).exists());

    // L6: Calling fund_vault again while funder's coin is unspent resends exact same txid AND preserves accurate change_micronoid!
    let fund_resend = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: initial_vault_balance,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX + 5,
    )
    .expect("idempotent fund_vault resend");
    assert!(fund_resend.resent_existing);
    assert_eq!(fund_resend.txid, fund_rep.txid);
    assert_eq!(fund_resend.change_micronoid, expected_change);

    // 3. Simulate funding confirmed on chain and run `sync_vault` -> observes balance AND archives `.vault-fund.json` (M1).
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 20;
        ns.set_object_slot(
            &create_rep.initial_opening_hex,
            &create_rep.root_address,
            77,
            initial_vault_balance,
            101,
        );
    }
    let sync1 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).expect("sync funded");
    assert_eq!(sync1.balance_micronoid, initial_vault_balance);
    assert_eq!(sync1.current_slot, Some(77));
    assert_eq!(sync1.remaining_budget_micronoid, BUDGET);
    assert!(!sync1.busy_pending_tx);
    assert!(!sync1.in_recovery_phase);
    assert!(
        !Path::new(&fund_rep.record_path).exists(),
        ".vault-fund.json must be archived once live funding is synced"
    );

    // Initialize parallel MakerState to verify 1-to-1 accounting parity!
    let loaded_v = MmVaultState::load(&vault_path).unwrap();
    let mm_params = loaded_v.params.validate().unwrap();
    let mut maker_state = MakerState::new(&mm_params, initial_vault_balance).unwrap();

    // 4. Fund HTLC #1 with simulated crash/timeout on first submit, then idempotent --retry-pending!
    let (bundle1_path, bundle1) = write_alice_bundle(
        dir.path(),
        "alice1.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        15_000_000,
        0x31,
    );
    {
        let mut ns = node_state.lock().unwrap();
        ns.fail_submit_once = Some(RpcError::Transport("read timed out after write".into()));
    }
    let htlc1_first = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle1_path.clone()),
            to_override: Some(bundle1.contract_root.clone()),
            amount_override: Some(15_000_000),
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("first fund_htlc persists pending_tx before submit");
    assert_eq!(htlc1_first.submit.as_ref().unwrap().verdict, "maybe_sent");
    assert!(htlc1_first.ok);
    assert!(!htlc1_first.retried_pending);
    assert_eq!(htlc1_first.fee_micronoid, 12_000);

    // Pending tx MUST already be persisted on disk despite submit timeout!
    let after_crash = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(
        after_crash.pending_tx.as_ref().unwrap().txid,
        htlc1_first.txid
    );

    // Idempotent retry-pending resends the exact same bytes & succeeds!
    let htlc1_retry = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: None,
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: true,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        None,
        &rpc,
        &nodes,
    )
    .expect("retry_pending resends identical tx");
    assert!(htlc1_retry.retried_pending);
    assert_eq!(htlc1_retry.txid, htlc1_first.txid);
    assert_eq!(htlc1_retry.submit.as_ref().unwrap().verdict, "sent");

    // 5. C1: 0-conf confirmation does NOT advance state; wrong slot ignored; reorg resets finality; +18 finalizes!
    let pending1 = after_crash.pending_tx.unwrap();
    let bal_after_1 = initial_vault_balance - 15_000_000 - 12_000;
    let succ1_slot = pending1.expected_successor_slot.unwrap();
    let succ1_hex = pending1.expected_successor_opening_hex.as_deref().unwrap();
    let succ1_root = pending1.expected_successor_root.as_deref().unwrap();

    // 5a. Successor placed at WRONG slot -> MUST NOT match (arbitrary-slot fallback removed).
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 24;
        ns.clear_object_slots(&create_rep.initial_opening_hex);
        ns.set_object_slot(succ1_hex, succ1_root, succ1_slot + 99, bal_after_1, 202);
    }
    let sync_wrong_slot = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_wrong_slot.reconciled_action.as_deref(),
        Some("pending_input_spent_awaiting_successor")
    );
    assert!(sync_wrong_slot.busy_pending_tx);
    assert_eq!(sync_wrong_slot.history_len, 0);

    // 5b. Successor at exact slot + canonical tx inclusion -> first sighting records observed_*, does NOT advance yet!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 25;
        ns.set_object_slot(succ1_hex, succ1_root, succ1_slot, bal_after_1, 202);
        ns.confirm_tx(&pending1.txid, START_HEIGHT + 25, None);
    }
    let sync_obs = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_obs.reconciled_action.as_deref(),
        Some("observed_fund_htlc_awaiting_finality")
    );
    assert!(sync_obs.busy_pending_tx);
    assert!(sync_obs.pending_observed_confirmed);
    assert_eq!(sync_obs.pending_inclusion_height, Some(START_HEIGHT + 25));
    assert_eq!(sync_obs.history_len, 0);
    let st_obs = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(
        st_obs.pending_tx.as_ref().unwrap().observed_confirmed_tip,
        Some(START_HEIGHT + 25)
    );
    assert_eq!(
        st_obs.pending_tx.as_ref().unwrap().observed_inclusion_height,
        Some(START_HEIGHT + 25)
    );
    assert_eq!(
        st_obs
            .pending_tx
            .as_ref()
            .unwrap()
            .observed_successor_creation_id
            .as_deref(),
        Some("202")
    );

    // H1 + C-5: --retry-pending while observed_confirmed_tip is Some MUST NOT rebroadcast, and returns clean awaiting_finality status!
    let intents_before_retry = node_state.lock().unwrap().submitted_intents.len();
    let retry_obs = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: None,
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: true,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        None,
        &rpc,
        &nodes,
    )
    .expect("structured awaiting_finality response");
    assert!(retry_obs.ok);
    assert!(!retry_obs.retried_pending);
    assert_eq!(retry_obs.pending, Some(true));
    assert_eq!(retry_obs.status.as_deref(), Some("awaiting_finality"));
    assert!(retry_obs.submit.is_none());
    assert_eq!(
        node_state.lock().unwrap().submitted_intents.len(),
        intents_before_retry,
        "must never rebroadcast once observed on chain"
    );
    assert!(retry_obs
        .warnings
        .iter()
        .any(|w| w.contains("already observed on chain")));

    // 5c. Simulate shallow reorg at +5 blocks: original UTXO reappears, successor vanishes -> clears observed_*, keeps pending_tx!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 30;
        ns.clear_object_slots(succ1_hex);
        ns.unconfirm_tx(&pending1.txid);
        ns.set_object_slot(
            &create_rep.initial_opening_hex,
            &create_rep.root_address,
            77,
            initial_vault_balance,
            101,
        );
    }
    let sync_reorg = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert!(sync_reorg.busy_pending_tx);
    assert_eq!(sync_reorg.history_len, 0);
    assert!(sync_reorg.warnings.iter().any(|w| w.contains("reorg")));
    let st_reorg = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(
        st_reorg.pending_tx.as_ref().unwrap().observed_confirmed_tip,
        None
    );
    assert_eq!(
        st_reorg.pending_tx.as_ref().unwrap().observed_inclusion_height,
        None
    );

    // 5d. Tx re-included at START_HEIGHT + 31 -> +17 blocks still awaiting, +18 finalizes!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 31;
        ns.clear_object_slots(&create_rep.initial_opening_hex);
        ns.set_object_slot(succ1_hex, succ1_root, succ1_slot, bal_after_1, 203);
        ns.confirm_tx(&pending1.txid, START_HEIGHT + 31, None);
    }
    let sync_obs2 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_obs2.reconciled_action.as_deref(),
        Some("observed_fund_htlc_awaiting_finality")
    );
    {
        node_state.lock().unwrap().tip = START_HEIGHT + 31 + NOID_FINALITY_DEPTH - 1;
    }
    let sync_17 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_17.reconciled_action.as_deref(),
        Some("awaiting_fund_htlc_finality")
    );
    assert!(sync_17.busy_pending_tx);
    assert_eq!(sync_17.confirmed_txid, None);
    assert_eq!(sync_17.confirmed_payout_recipient, None);
    assert_eq!(sync_17.confirmed_payout_micronoid, None);
    let sync_17_json = serde_json::to_value(&sync_17).unwrap();
    assert!(sync_17_json.get("confirmed_txid").is_none());
    assert!(sync_17_json.get("confirmed_payout_recipient").is_none());
    assert!(sync_17_json.get("confirmed_payout_micronoid").is_none());
    assert_eq!(sync_17.history_len, 0);

    // +18 blocks -> FINALIZED!
    {
        node_state.lock().unwrap().tip = START_HEIGHT + 31 + NOID_FINALITY_DEPTH;
    }
    let sync2 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).expect("sync finalized");
    assert_eq!(sync2.reconciled_action.as_deref(), Some("confirmed_fund_htlc"));
    assert_eq!(sync2.confirmed_txid.as_deref(), Some(pending1.txid.as_str()));
    assert_eq!(
        sync2.confirmed_payout_recipient.as_deref(),
        Some(bundle1.contract_root.as_str())
    );
    assert_eq!(sync2.confirmed_payout_micronoid, Some(15_000_000));
    let sync2_json = serde_json::to_value(&sync2).unwrap();
    assert_eq!(sync2_json["confirmed_txid"], pending1.txid);
    assert_eq!(sync2_json["confirmed_payout_recipient"], bundle1.contract_root);
    assert_eq!(sync2_json["confirmed_payout_micronoid"], 15_000_000);
    assert!(!sync2.busy_pending_tx);
    assert_eq!(sync2.balance_micronoid, bal_after_1);
    assert_eq!(sync2.spent_in_period_micronoid, 15_000_000 + 12_000);
    assert_eq!(sync2.remaining_budget_micronoid, BUDGET - 15_000_000 - 12_000);
    assert_eq!(sync2.next_boundary_height, START_HEIGHT + PERIOD_BLOCKS);
    assert_eq!(sync2.history_len, 1);

    // Parity check with MakerState::record_vault_spend!
    maker_state
        .record_vault_spend(htlc1_first.call_height, 15_000_000, 12_000, &mm_params)
        .unwrap();
    let v_after_1 = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(
        v_after_1.accounting.next_boundary_height,
        maker_state.vault_state.next_boundary_height
    );
    assert_eq!(
        v_after_1.accounting.spent_in_period_micronoid,
        maker_state.vault_state.spent_in_period_micronoid
    );
    assert_eq!(
        v_after_1.accounting.vault_balance_micronoid,
        maker_state.vault_state.vault_balance_micronoid
    );

    // 6. Approach period boundary -> 2x boundary-straddle warning fires!
    {
        node_state.lock().unwrap().tip = START_HEIGHT + PERIOD_BLOCKS - 50;
    }
    let sync_warn = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).unwrap();
    assert!(
        sync_warn
            .warnings
            .iter()
            .any(|w| w.contains("2x boundary-straddle")),
        "{:?}",
        sync_warn.warnings
    );

    // 7. Cross period boundary -> remaining budget resets, spend #2 advances next_boundary_height!
    let tip_boundary = START_HEIGHT + PERIOD_BLOCKS + 10;
    {
        node_state.lock().unwrap().tip = tip_boundary;
    }
    let sync_reset = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(sync_reset.remaining_budget_micronoid, BUDGET);

    let (bundle2_path, bundle2) = write_alice_bundle_at(
        dir.path(),
        "alice2.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        18_000_000,
        tip_boundary,
        0x32,
    );
    let htlc2 = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle2_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("spend #2 across boundary");
    let v_pending2 = MmVaultState::load(&vault_path).unwrap();
    let pending2 = v_pending2.pending_tx.as_ref().unwrap();
    // H1: Period-boundary resetting spend is valid ONLY at call_height!
    assert_eq!(
        pending2.effective_last_valid_height(&v_pending2),
        htlc2.call_height
    );

    let bal_after_2 = bal_after_1 - 18_000_000 - 12_000;
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = tip_boundary + 5;
        ns.clear_object_slots(&v_after_1.current_opening_hex);
        ns.set_object_slot(
            pending2.expected_successor_opening_hex.as_deref().unwrap(),
            pending2.expected_successor_root.as_deref().unwrap(),
            pending2.expected_successor_slot.unwrap(),
            bal_after_2,
            303,
        );
        ns.confirm_tx(&pending2.txid, tip_boundary + 5, None);
    }
    // First observation -> then +18 blocks finality!
    let _ = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    node_state.lock().unwrap().tip = tip_boundary + 5 + NOID_FINALITY_DEPTH;
    let sync3 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(sync3.reconciled_action.as_deref(), Some("confirmed_fund_htlc"));
    assert_eq!(sync3.confirmed_txid.as_deref(), Some(pending2.txid.as_str()));
    assert_eq!(
        sync3.confirmed_payout_recipient.as_deref(),
        Some(bundle2.contract_root.as_str())
    );
    assert_eq!(sync3.confirmed_payout_micronoid, Some(18_000_000));
    assert_eq!(sync3.cleared_pending_txid, None);
    assert_eq!(sync3.cleared_pending_kind, None);
    assert_eq!(sync3.next_boundary_height, htlc2.call_height + PERIOD_BLOCKS);
    assert_eq!(sync3.spent_in_period_micronoid, 18_000_000 + 12_000);
    assert_eq!(sync3.history_len, 2);

    // Exact MakerState boundary rollover parity!
    maker_state
        .record_vault_spend(htlc2.call_height, 18_000_000, 12_000, &mm_params)
        .unwrap();
    let v_after_2 = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(
        v_after_2.accounting.next_boundary_height,
        maker_state.vault_state.next_boundary_height
    );
    assert_eq!(
        v_after_2.accounting.spent_in_period_micronoid,
        maker_state.vault_state.spent_in_period_micronoid
    );

    // 8. C1 + H1: Expired pending tx NOT cleared at anchor_height + 145 (must wait until effective_final_after_tip = eff_last + 18)!
    let tip3 = tip_boundary + 5 + NOID_FINALITY_DEPTH;
    let (bundle3_path, _) = write_alice_bundle_at(
        dir.path(),
        "alice3.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip3,
        0x33,
    );
    let _htlc3 = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle3_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("htlc3 submitted");
    let v_p3 = MmVaultState::load(&vault_path).unwrap();
    let p3 = v_p3.pending_tx.as_ref().unwrap();
    let eff_last_3 = p3.effective_last_valid_height(&v_p3);
    let eff_final_3 = p3.effective_final_after_tip(&v_p3);
    assert_eq!(eff_final_3, eff_last_3 + NOID_FINALITY_DEPTH);

    // At eff_last_3 (next block eff_last_3 + 1 > eff_last_3): --retry-pending refused (H1 off-by-one fixed!),
    // AND sync MUST NOT clear pending_tx yet (still < eff_final_3)!
    node_state.lock().unwrap().tip = eff_last_3;
    let retry_exp_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: None,
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: true,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        None,
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        retry_exp_err.contains("validity window expired"),
        "{retry_exp_err}"
    );

    node_state.lock().unwrap().tip = eff_final_3 - 1;
    let sync_too_early_clear = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert!(
        sync_too_early_clear.busy_pending_tx,
        "must NOT clear pending_tx before effective_final_after_tip"
    );
    assert_eq!(sync_too_early_clear.cleared_pending_txid, None);
    assert_eq!(sync_too_early_clear.cleared_pending_kind, None);

    // At eff_final_3 -> safe to clear stale pending_tx!
    node_state.lock().unwrap().tip = eff_final_3;
    let sync_exp = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_exp.reconciled_action.as_deref(),
        Some("cleared_expired_pending_tx")
    );
    assert_eq!(
        sync_exp.cleared_pending_txid.as_deref(),
        Some(p3.txid.as_str())
    );
    assert_eq!(sync_exp.cleared_pending_kind.as_deref(), Some("fund_htlc"));
    assert!(!sync_exp.busy_pending_tx);
    assert_eq!(sync_exp.balance_micronoid, bal_after_2);

    // 9. Recovery refused before recover_at with exact remaining blocks, then succeeds at recover_at + 18-block finality!
    node_state.lock().unwrap().tip = RECOVER_AT - 3;
    let early_err = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        early_err.contains("3 block(s) remaining"),
        "expected exact remaining blocks, got: {early_err}"
    );

    // Advance tip to recover_at -> sync detects recovery phase and STILL surfaces crash-durable cleared_pending_txid while idle!
    node_state.lock().unwrap().tip = RECOVER_AT;
    let sync_rec_phase = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert!(sync_rec_phase.in_recovery_phase);
    assert_eq!(sync_rec_phase.blocks_until_recover, 0);
    assert_eq!(sync_rec_phase.remaining_budget_micronoid, 0);
    assert_eq!(
        sync_rec_phase.cleared_pending_txid.as_deref(),
        Some(p3.txid.as_str()),
        "subsequent idle sync must keep surfacing crash-durable cleared_pending_txid"
    );
    assert_eq!(
        sync_rec_phase.cleared_pending_kind.as_deref(),
        Some("fund_htlc")
    );

    let rec_rep = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .expect("recover at recover_at");
    assert!(rec_rep.ok);
    assert_eq!(rec_rep.recovery_recipient, recovery_key.address().to_bech32());
    assert_eq!(rec_rep.fee_micronoid, 5_800);
    assert_eq!(rec_rep.swept_micronoid, bal_after_2 - 5_800);
    assert_eq!(rec_rep.submit.as_ref().unwrap().verdict, "sent");
    // Persisting a new pending_tx clears last_cleared_pending_*.
    let state_with_rec = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(state_with_rec.last_cleared_pending_txid, None);
    assert_eq!(state_with_rec.last_cleared_pending_kind, None);

    // C1 + C-7: Recover also requires canonical getTx + getBlockHash + 18-block finality before closed = true!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = RECOVER_AT + 5;
        ns.clear_object_slots(&v_after_2.current_opening_hex);
        ns.confirm_tx(&rec_rep.txid, RECOVER_AT + 5, None);
    }
    let sync_rec_obs = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        sync_rec_obs.reconciled_action.as_deref(),
        Some("observed_recover_awaiting_finality")
    );
    assert!(!sync_rec_obs.closed);
    assert!(sync_rec_obs.busy_pending_tx);

    node_state.lock().unwrap().tip = RECOVER_AT + 5 + NOID_FINALITY_DEPTH;
    let sync_closed = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(sync_closed.reconciled_action.as_deref(), Some("confirmed_recover"));
    assert!(sync_closed.closed);
    assert_eq!(sync_closed.balance_micronoid, 0);
    assert!(!sync_closed.busy_pending_tx);
    assert_eq!(sync_closed.history_len, 3);
    let final_state = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(final_state.history.last().unwrap().kind, VaultTxKind::Recover);
}

#[test]
fn audit_h1_post_prove_tip_advance_on_rollover_aborts_without_persisting_dead_pending_tx() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("rollover-race.json");
    let spending_key = test_wallet_key(0x61);
    let recovery_key = test_wallet_key(0x62);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0x63));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "rollover-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    // Tip is past next_boundary (START_HEIGHT + PERIOD_BLOCKS + 5), so continuing spend resets State1 = call_height + period_blocks!
    let tip_rollover = START_HEIGHT + PERIOD_BLOCKS + 5;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip_rollover)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        70,
        80_000_000,
        11,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "rollover.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip_rollover,
        0x64,
    );

    // During fund_htlc_from_vault: read_height_and_anchor calls blockCount twice (calls 1 & 2),
    // then post-prove tip check is call 3 -> bump tip += 1 on call 3!
    {
        let mut ns = node_state.lock().unwrap();
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(3);
    }

    let err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        err.contains("chain advanced during proving") && err.contains("dead pending_tx"),
        "{err}"
    );
    // Crucially, NOTHING was persisted or submitted!
    let st = MmVaultState::load(&vault_path).unwrap();
    assert!(st.pending_tx.is_none());
    assert!(node_state.lock().unwrap().submitted_intents.is_empty());
}

#[test]
fn audit_h2_h3_h4_m1_l1_to_l5_regressions() {
    let dir = TempDir::new().unwrap();
    let spending_key = test_wallet_key(0x51);
    let recovery_key = test_wallet_key(0x52);
    let hot_attacker_key = test_wallet_key(0x53);
    let funder_key = test_wallet_key(0x55);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0x54));

    // Low occupancy fee refused without --allow-low-occupancy-fee.
    let low_fee_path = dir.path().join("low-fee.json");
    let mut req = default_create_req(
        low_fee_path,
        "low-fee",
        &spending_key.address(),
        &recovery_key.address(),
    );
    req.max_fee_micronoid = MIN_CONTINUING_PAYMENT_FEE_BASE;
    req.expected_claim_fee_micronoid = Some(MIN_CONTINUING_PAYMENT_FEE_BASE);
    let err = create_vault(&req).unwrap_err();
    assert!(err.contains("26500") && err.contains("--allow-low-occupancy-fee"), "{err}");

    req.allow_low_occupancy_fee = true;
    req.recover_at = START_HEIGHT + DEFAULT_MAX_EPOCH_WARN_BLOCKS + 100;
    let rep_low = create_vault(&req).expect("override succeeds");
    assert!(rep_low.warnings.iter().any(|w| w.contains("allow-low-occupancy-fee")));
    assert!(rep_low.warnings.iter().any(|w| w.contains("20160")));

    // Vault setup for guard tests.
    let vault_path = dir.path().join("guard-vault.json");
    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "guard-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 50)));
    node_state.lock().unwrap().owner_slots.insert(
        funder_key.address().to_bech32(),
        vec![MockSlot {
            slot_index: 5,
            value: 150_000_000,
            creation_id: 2,
            owner: funder_key.address().to_bech32(),
        }],
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];

    // M1: fund_vault refuses amount <= min_retained_micronoid and tip >= recover_at!
    let dust_err = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: MIN_RETAINED,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .unwrap_err();
    assert!(dust_err.contains("min_retained_micronoid"), "{dust_err}");

    node_state.lock().unwrap().tip = RECOVER_AT;
    let expired_fund_err = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: 10_000_000,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .unwrap_err();
    assert!(expired_fund_err.contains("recover_at"), "{expired_fund_err}");
    node_state.lock().unwrap().tip = START_HEIGHT + 50;

    // Put funded UTXO on chain & sync.
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        88,
        100_000_000,
        10,
    );

    // L1: paranoid_getObjectStatus returning `slot: null` MUST fail closed!
    node_state.lock().unwrap().return_null_status_slot = true;
    let null_slot_err = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).unwrap_err();
    assert!(null_slot_err.contains("null slot"), "{null_slot_err}");
    node_state.lock().unwrap().return_null_status_slot = false;

    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // M1: fund_vault refuses already-funded vault!
    let already_funded_err = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: 10_000_000,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .unwrap_err();
    assert!(already_funded_err.contains("already funded"), "{already_funded_err}");

    // H3: Real Solana SolSwapPublic bundle (nested `sol.program_id`) parses & dry-runs cleanly!
    let sol_secret = Secret::from_bytes(htlc_harness::seq_bytes(0x77));
    let sol_public = SolSwapPublic::build_alice(
        &sol_secret,
        SolProfileName::SolDevnet,
        SolAsset::Sol,
        50_000_000,
        &pubkey_b58(&[0x11; 32]),
        &pubkey_b58(&[0x22; 32]),
        &pubkey_b58(&[0x33; 32]),
        None,
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        5_800,
        START_HEIGHT + 50,
    )
    .expect("valid SolSwapPublic");
    let sol_bundle_path = dir.path().join("sol-alice.bundle.json");
    std::fs::write(
        &sol_bundle_path,
        serde_json::to_string_pretty(&sol_public).unwrap(),
    )
    .unwrap();
    let sol_dry = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(sol_bundle_path.clone()),
            to_override: Some(sol_public.contract_root.clone()),
            amount_override: Some(10_000_000),
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("Solana SolSwapPublic bundle accepted cleanly");
    assert!(sol_dry.ok && sol_dry.dry_run);

    // H3: Duplicate JSON key in Solana bundle MUST be rejected!
    let dup_sol_text = std::fs::read_to_string(&sol_bundle_path)
        .unwrap()
        .replacen('{', "{\n  \"amount_micronoid\": 1,", 1);
    let dup_sol_path = dir.path().join("dup-sol.bundle.json");
    std::fs::write(&dup_sol_path, dup_sol_text).unwrap();
    let dup_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(dup_sol_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(dup_err.contains("duplicate JSON key"), "{dup_err}");

    // H4: Expired HTLC lock_by_height refused fail-closed!
    let (stale_bundle_path, stale_pub) = write_alice_bundle_at(
        dir.path(),
        "stale.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        START_HEIGHT,
        0x79,
    );
    let old_tip = node_state.lock().unwrap().tip;
    node_state.lock().unwrap().tip = stale_pub.params.lock_by_height + 1;
    let lock_by_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(stale_bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(lock_by_err.contains("lock_by_height"), "{lock_by_err}");
    node_state.lock().unwrap().tip = old_tip;

    // Hot HTLC refund recipient refused without flag, allowed with --allow-hot-htlc-refund.
    let (hot_bundle_path, _) = write_alice_bundle(
        dir.path(),
        "hot-refund.bundle.json",
        &hot_attacker_key.address(),
        &bob_addr,
        10_000_000,
        0x71,
    );
    let hot_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(hot_bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        hot_err.contains("HTLC recovery_recipient") && hot_err.contains("--allow-hot-htlc-refund"),
        "{hot_err}"
    );

    // Preflight failure halts fund-htlc.
    let (cold_bundle_path, cold_pub) = write_alice_bundle(
        dir.path(),
        "cold-refund.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        0x72,
    );
    node_state.lock().unwrap().isolated_mining = true;
    let pf_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(cold_bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(pf_err.contains("preflight failed") && pf_err.contains("isolated_mining"), "{pf_err}");
    node_state.lock().unwrap().isolated_mining = false;

    // L3: --retry-pending combined with --alice-bundle refused!
    let l3_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(cold_bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: true,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        None,
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(l3_err.contains("cannot be combined"), "{l3_err}");

    // L2: When node rejects submission (`not_sent`), report.ok MUST be false!
    node_state.lock().unwrap().fail_submit_once = Some(RpcError::Remote {
        code: -32000,
        message: "SlotConflict".into(),
    });
    let rejected_rep = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(cold_bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("returns structured report");
    assert_eq!(rejected_rep.submit.as_ref().unwrap().verdict, "not_sent");
    assert!(!rejected_rep.ok, "not_sent must set report.ok = false (L2)");

    // Busy shard refuses second fund-htlc.
    let busy_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(cold_bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(busy_err.contains("busy") && busy_err.contains("SlotConflict"), "{busy_err}");

    // H2: MmVaultState::validate() catches tampered pending_tx payout/fee/slot/kind via check_call!
    let base_st = MmVaultState::load(&vault_path).unwrap();
    let mut bad_fee = base_st.clone();
    bad_fee.pending_tx.as_mut().unwrap().fee_micronoid += 1;
    assert!(bad_fee.validate().unwrap_err().contains("intent fee"));

    let mut bad_payout = base_st.clone();
    bad_payout.pending_tx.as_mut().unwrap().payout_micronoid += 1;
    assert!(bad_payout.validate().unwrap_err().contains("outputs[1].amount"));

    let mut bad_recip = base_st.clone();
    bad_recip.pending_tx.as_mut().unwrap().payout_recipient = bob_addr.to_bech32();
    assert!(bad_recip.validate().unwrap_err().contains("outputs[1].owner"));

    let mut bad_slot = base_st.clone();
    bad_slot.pending_tx.as_mut().unwrap().expected_successor_slot = Some(999_999);
    assert!(bad_slot.validate().unwrap_err().contains("outputs[0].slot_index"));

    // Confirm this HTLC after 18 blocks, then test H4 T9 duplicate-funding refusal AND L5 history replay tamper check AND L4 recover tip regression!
    let p_cur = base_st.pending_tx.clone().unwrap();
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 55;
        ns.clear_object_slots(&created.initial_opening_hex);
        ns.set_object_slot(
            p_cur.expected_successor_opening_hex.as_deref().unwrap(),
            p_cur.expected_successor_root.as_deref().unwrap(),
            p_cur.expected_successor_slot.unwrap(),
            100_000_000 - 10_000_000 - 12_000,
            555,
        );
        ns.confirm_tx(&p_cur.txid, START_HEIGHT + 55, None);
    }
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    node_state.lock().unwrap().tip = START_HEIGHT + 55 + NOID_FINALITY_DEPTH;
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // H4: Attempting to fund the exact same HTLC root a second time MUST be refused (T9)!
    let dup_htlc_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(cold_bundle_path),
            to_override: Some(cold_pub.contract_root),
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        dup_htlc_err.contains("T9 duplicate-funding refusal"),
        "{dup_htlc_err}"
    );

    // L5: Tampering history[0].payout_micronoid fails transition replay in validate()!
    let mut bad_hist = MmVaultState::load(&vault_path).unwrap();
    bad_hist.history[0].payout_micronoid = 1_000_000;
    assert!(bad_hist.validate().unwrap_err().contains("replayed transition"));

    // L4: recover_vault refuses tip regression below last_noid_tip!
    node_state.lock().unwrap().tip = START_HEIGHT + 10;
    let reg_err = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(reg_err.contains("regressed"), "{reg_err}");
}

#[test]
fn audit_m2_multi_vault_shard_pool_heterogeneous_sizing_fixed_recipient_tip_edge_and_template_window() {
    let dir = TempDir::new().unwrap();
    let recov = test_wallet_key(0x90);
    let spend0 = test_wallet_key(0x91);
    let spend1 = test_wallet_key(0x92);
    let spend2 = test_wallet_key(0x93);
    let spend_fixed = test_wallet_key(0x96);
    let bob = htlc_harness::addr(htlc_harness::seq_bytes(0x94));

    let shard0_path = dir.path().join("shard-0.json");
    let shard1_path = dir.path().join("shard-1.json");
    let shard2_path = dir.path().join("shard-2.json");
    let fixed_path = dir.path().join("shard-fixed.json");

    // Create 3 flexible shards + 1 fixed-recipient shard (which must be excluded from HTLC-capable idle shards!).
    for (p, id, sp) in [
        (&shard0_path, "shard-0", &spend0),
        (&shard1_path, "shard-1", &spend1),
        (&shard2_path, "shard-2", &spend2),
    ] {
        create_vault(&default_create_req(
            p.clone(),
            id,
            &sp.address(),
            &recov.address(),
        ))
        .unwrap();
    }
    let mut fixed_req = default_create_req(
        fixed_path.clone(),
        "shard-fixed",
        &spend_fixed.address(),
        &recov.address(),
    );
    fixed_req.payout_recipient = Some(bob.to_bech32());
    create_vault(&fixed_req).unwrap();

    let set_balance = |path: &Path, bal: u64, slot: u64, tip: u64| {
        let mut st = MmVaultState::load(path).unwrap();
        st.current_slot = Some(slot);
        st.current_creation_id = Some(slot + 10);
        st.current_balance_micronoid = bal;
        st.accounting.vault_balance_micronoid = bal;
        st.accounting.last_noid_tip = tip;
        st.save(path).unwrap();
    };
    // Heterogeneous idle shards: shard-0 can sell ~5M (balance 6M - 1M - 26.5k), shard-1 can sell 20M!
    set_balance(&shard0_path, 6_000_000, 10, START_HEIGHT + 50);
    set_balance(&shard1_path, 25_000_000, 20, START_HEIGHT + 50);
    set_balance(&shard2_path, 20_000_000, 30, START_HEIGHT + 50);
    set_balance(&fixed_path, 25_000_000, 40, START_HEIGHT + 50);

    // Put shard-2 into busy state.
    let s2_state = MmVaultState::load(&shard2_path).unwrap();
    let ns = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 100)));
    ns.lock().unwrap().set_object_slot(
        &s2_state.current_opening_hex,
        &s2_state.current_root_address,
        30,
        20_000_000,
        40,
    );
    let rpc = make_rpc(Arc::clone(&ns));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "shard2.bundle.json",
        &recov.address(),
        &bob,
        5_000_000,
        START_HEIGHT + 100,
        0x95,
    );
    fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: shard2_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spend2),
        &rpc,
        &nodes,
    )
    .expect("shard2 busy pending_tx");

    // 1. M2: Fixed-recipient shard excluded from idle HTLC shards; descending idle capacities recorded!
    let shard_paths = vec![
        shard0_path.clone(),
        shard1_path.clone(),
        shard2_path.clone(),
        fixed_path.clone(),
    ];
    let pool = inspect_shard_pool(&shard_paths, START_HEIGHT + 100);
    assert!(pool.is_valid(), "{:?}", pool.errors);
    assert_eq!(pool.total_shards, 4);
    assert_eq!(pool.idle_shards, 2);
    assert_eq!(pool.busy_shards, 1);
    assert_eq!(pool.inactive_or_depleted_shards, 1); // fixed_path excluded!
    let s0_cap = 6_000_000 - MIN_RETAINED - SAFE_OCCUPANCY_MAX_FEE_MICRONOID;
    let s1_cap = MAX_PAYOUT;
    assert_eq!(pool.idle_shard_sell_capacities, vec![s1_cap, s0_cap]);

    // 2. M2: tip == recover_at - 1 -> next call height == recover_at -> NOT idle/active!
    let pool_edge = inspect_shard_pool(&[shard0_path.clone()], RECOVER_AT - 1);
    assert!(pool_edge.is_valid());
    assert_eq!(pool_edge.idle_shards, 0);
    assert_eq!(pool_edge.active_window_shards, 0);

    // 3. M2: tip < shard.last_noid_tip -> FAILS CLOSED!
    let pool_reg = inspect_shard_pool(&[shard0_path.clone()], START_HEIGHT + 10);
    assert!(!pool_reg.is_valid());
    assert!(pool_reg.errors[0].contains("regressed"));

    // 4. M2: Duplicate canonical path -> FAILS CLOSED!
    let alias_path = dir.path().join("./shard-0.json");
    let pool_dup = inspect_shard_pool(&[shard0_path.clone(), alias_path], START_HEIGHT + 100);
    assert!(!pool_dup.is_valid());
    assert!(pool_dup.errors[0].contains("duplicate"));

    // 5. M2: Heterogeneous shard conservative sizing + template config.mm_vault.recover_at expired does NOT halt active shards!
    let mut template_vault = MmVaultConfig {
        spending_key_hex: spend0.address().to_bech32(),
        recovery_key_hex: recov.address().to_bech32(),
        payout_recipient_hex: None,
        start_height: START_HEIGHT,
        period_blocks: PERIOD_BLOCKS,
        budget_micronoid: BUDGET,
        max_payout_micronoid: MAX_PAYOUT,
        max_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
        min_retained_micronoid: MIN_RETAINED,
        recover_at: START_HEIGHT + 80, // ALREADY EXPIRED relative to tip START_HEIGHT + 100!
        expected_claim_fee_micronoid: SAFE_OCCUPANCY_MAX_FEE_MICRONOID,
    };
    template_vault.recover_at = START_HEIGHT + 80;
    let mut risk = MakerRiskLimits::default_for_vault(&template_vault, false);
    risk.max_open_swaps = 4;
    let mut mkt = MarketConfig::default_for(MakerChain::EthSepolia, MakerAsset::Eth, 60_000_000);
    // Use $100 tier (~100 NOID at $1/NOID -> clamped by single-shard sell cap!).
    mkt.tiers_usd_cents = vec![10_000];
    let cfg = MakerConfig {
        version: MAKER_CONFIG_VERSION,
        mode: MakerMode::DryRun,
        mm_vault: template_vault,
        risk,
        markets: vec![mkt],
        quote_ttl_secs: 300,
        max_consecutive_errors: 5,
        btc_pubkey: None,
        btc_address: None,
        mm_vault_shards: vec![shard0_path.clone(), shard1_path.clone()],
    };
    let mm_params = cfg.validate().unwrap();
    let mut maker_state = MakerState::new(&mm_params, 60_000_000).unwrap();

    let prices = ReferencePrices {
        observed_at: NOW_UNIX - 10,
        max_observed_at: NOW_UNIX - 10,
        venue: "safetrade".to_string(),
        noid_usd: PricePair::new(100_000_000, 100_200_000).unwrap(),
        eth_usd: Some(PricePair::new(250_000_000_000, 250_500_000_000).unwrap()),
        sol_usd: None,
        btc_usd: None,
        usdt_usd: PricePair::usd_peg(),
        usdc_usd: PricePair::usd_peg(),
        usdt_usd_observed: true,
        usdc_usd_observed: true,
        usdt_quoted_without_usd_peg: false,
    };
    let inputs = MakerTickInputs {
        now_unix: NOW_UNIX,
        noid_tip: START_HEIGHT + 100, // > template recover_at (START_HEIGHT + 80), inside shard0/shard1 recover_at!
        noid_dual_ok: true,
        noid_dual_issues: Vec::new(),
        preflight_ok: true,
        preflight_issues: Vec::new(),
        t21_top_producer_share_bps: Some(2_000),
        t21_producer_marker_tripped: false,
        chain_health: vec![ChainHealth {
            chain: MakerChain::EthSepolia,
            dual_rpc_ok: true,
            program_immutable_ok: true,
            issues: Vec::new(),
        }],
        price_result: Ok(prices),
        kill_switch_active: false,
        proof_pool_ready_count: Some(2),
        // v0.8.0 P1-5: a fresh gas price (0.01 gwei); only live ticks read it
        eth_gas: Some(swap_cli::maker::pricing::GasQuote { gas_price_wei: 10_000_000, observed_at: NOW_UNIX - 5, l1_data_fee_wei: None }),
    };

    // Even though template config.mm_vault.recover_at passed, active shards keep MakerEngine NOT halted!
    // With 0 open sell swaps -> max sell quote uses idle_caps[0] = s1_cap (20M).
    let rep0 = MakerEngine::tick(&cfg, &mut maker_state, &inputs, LiveAuthorization::dry_run());
    assert!(!rep0.halted, "{:?}", rep0.halt_reasons);
    let sell0 = rep0
        .planned_quotes
        .iter()
        .find(|q| q.side == QuoteSide::SellNoid)
        .expect("sell quote present");
    assert_eq!(sell0.noid_micro, s1_cap);

    // With 1 open sell swap -> conservative sizing uses idle_caps[1] = s0_cap (~4.97M), NEVER over-quoting 20M!
    maker_state
        .register_open_swap(OpenMakerSwap {
            swap_id: "sell-0".to_string(),
            side: QuoteSide::SellNoid,
            chain: MakerChain::EthSepolia,
            asset: MakerAsset::Eth,
            noid_micro: 1_000_000,
            quote_units: 1_000_000_000_000_000,
            hashlock_hex: hex::encode([0x11u8; 32]),
            created_at: NOW_UNIX,
            phase: "created".to_string(),
            swap_file: None,
        })
        .unwrap();
    let rep1 = MakerEngine::tick(&cfg, &mut maker_state, &inputs, LiveAuthorization::dry_run());
    assert!(!rep1.halted, "{:?}", rep1.halt_reasons);
    let sell1 = rep1
        .planned_quotes
        .iter()
        .find(|q| q.side == QuoteSide::SellNoid)
        .expect("second sell quote present");
    assert_eq!(
        sell1.noid_micro, s0_cap,
        "conservative heterogeneous sizing must cap at idle_caps[1] = {s0_cap}"
    );
}

#[test]
fn cli_dispatch_create_offline_status_and_secret_flag_refusal() {
    let dir = TempDir::new().unwrap();
    let out_path = dir.path().join("cli-shard.json");
    let spend = test_wallet_key(0xa1).address().to_bech32();
    let recov = test_wallet_key(0xa2).address().to_bech32();

    let args: Vec<String> = vec![
        "create",
        "--out",
        out_path.to_str().unwrap(),
        "--vault-id",
        "cli-shard-0",
        "--spending-key",
        &spend,
        "--recovery-key",
        &recov,
        "--start-height",
        "300000",
        "--period-blocks",
        "1000",
        "--budget-micronoid",
        "50000000",
        "--max-payout-micronoid",
        "20000000",
        "--max-fee-micronoid",
        "26500",
        "--min-retained-micronoid",
        "1000000",
        "--recover-at",
        "305000",
        "--json",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    run_mm_vault_cmd(&args).expect("mm-vault create via CLI");
    assert!(out_path.exists());

    let status = offline_vault_status(&out_path).unwrap();
    assert_eq!(status.vault_id, "cli-shard-0");
    assert!(!status.synced_live);

    let bad_args: Vec<String> = vec!["fund-htlc", "--passphrase", "leak"]
        .into_iter()
        .map(String::from)
        .collect();
    let err = run_mm_vault_cmd(&bad_args).unwrap_err();
    assert!(err.contains("secrets are never accepted"), "{err}");
}

#[test]
fn audit_store_m2_m3_l1_l2_l4_regressions() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("audit-store.mm-vault.json");
    let spending_key = test_wallet_key(0xb1);
    let recovery_key = test_wallet_key(0xb2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xb3));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "audit-store-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 40)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        66,
        90_000_000,
        12,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // Build a real in-flight pending_tx via fund_htlc_from_vault so we can tamper every field cleanly.
    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "audit-store.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        START_HEIGHT + 40,
        0xb4,
    );
    fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("create pending_tx");

    let base_st = MmVaultState::load(&vault_path).expect("real pending_tx passes verify_mm_vault_call");
    let call_h = base_st.pending_tx.as_ref().unwrap().call_height;

    // M2: observed_confirmed_tip = 0 (finality bypass!) and < call_height MUST be rejected!
    let mut obs_zero = base_st.clone();
    obs_zero.pending_tx.as_mut().unwrap().observed_confirmed_tip = Some(0);
    let err_zero = obs_zero.validate().unwrap_err();
    assert!(
        err_zero.contains("observed_confirmed_tip") && err_zero.contains("precedes"),
        "{err_zero}"
    );

    let mut obs_before = base_st.clone();
    obs_before.pending_tx.as_mut().unwrap().observed_confirmed_tip = Some(call_h - 1);
    assert!(obs_before.validate().unwrap_err().contains("precedes"));

    // M2: observed_confirmed_tip > accounting.last_noid_tip MUST be rejected!
    let mut obs_future = base_st.clone();
    obs_future.accounting.last_noid_tip = call_h + 1;
    obs_future.pending_tx.as_mut().unwrap().observed_confirmed_tip = Some(call_h + 5);
    assert!(obs_future
        .validate()
        .unwrap_err()
        .contains("exceeds accounting.last_noid_tip"));

    // M2: accounting.last_noid_tip == u64::MAX MUST be rejected!
    let mut tip_max = base_st.clone();
    tip_max.accounting.last_noid_tip = u64::MAX;
    assert!(tip_max
        .validate()
        .unwrap_err()
        .contains("exceeds maximum valid tip"));

    // M3: pending_tx fee < MIN_CONTINUING_PAYMENT_FEE_BASE (9_000) MUST be rejected!
    let mut low_fee = base_st.clone();
    low_fee.pending_tx.as_mut().unwrap().fee_micronoid = MIN_CONTINUING_PAYMENT_FEE_BASE - 1;
    let err_low_fee = low_fee.validate().unwrap_err();
    assert!(
        err_low_fee.contains("fee_micronoid") && err_low_fee.contains("outside"),
        "{err_low_fee}"
    );

    // M3: pending_tx call_height < start_height and >= recover_at MUST be rejected!
    let mut early_h = base_st.clone();
    early_h.pending_tx.as_mut().unwrap().call_height = START_HEIGHT - 1;
    early_h.pending_tx.as_mut().unwrap().anchor_height =
        params::epoch_anchor_height_for_child(START_HEIGHT - 1);
    let err_early_h = early_h.validate().unwrap_err();
    assert!(err_early_h.contains("outside active window"), "{err_early_h}");

    let mut late_h = base_st.clone();
    late_h.pending_tx.as_mut().unwrap().call_height = RECOVER_AT;
    late_h.pending_tx.as_mut().unwrap().anchor_height =
        params::epoch_anchor_height_for_child(RECOVER_AT);
    let err_late_h = late_h.validate().unwrap_err();
    assert!(err_late_h.contains("outside active window"), "{err_late_h}");

    // M3: Forged / tampered WalletAuthorizationBundle inside pending_tx.intent_hex MUST be
    // caught by real `verify_mm_vault_call` inside `MmVaultState::validate()`!
    let mut forged = base_st.clone();
    let orig_bytes = hex::decode(&forged.pending_tx.as_ref().unwrap().intent_hex).unwrap();
    let mut forged_intent = ObjectIntent::from_bytes(&orig_bytes).unwrap();
    // Corrupt the last byte of the real GKR proof inside WalletAuthorizationBundle while keeping
    // the exact TxPage, txid, opening, fee, payout, and slots intact!
    let mut bad_auth_bytes = forged_intent.spend.authorization_bytes.clone();
    let last_idx = bad_auth_bytes.len() - 1;
    bad_auth_bytes[last_idx] ^= 0x01;
    // Ensure it still parses as a WalletAuthorizationBundle (or fails either decode or GKR verify).
    forged_intent.spend.authorization_bytes = bad_auth_bytes;
    let forged_encoded = forged_intent.to_bytes().unwrap();
    forged.pending_tx.as_mut().unwrap().intent_hex = hex::encode(&forged_encoded);
    let forged_err = forged.validate().unwrap_err();
    assert!(
        forged_err.contains("verify_mm_vault_call")
            || forged_err.contains("WalletAuthorizationBundle"),
        "expected forged proof rejection, got: {forged_err}"
    );

    // Also test a structurally valid WalletAuthorizationBundle proved for a DIFFERENT output slot
    // (so WalletAuthorizationBundle::from_bytes AND check_call both succeed, and ONLY cryptographic
    // `verify_mm_vault_call` catches the mismatched GKR proof!).
    let orig_intent = ObjectIntent::from_bytes(&orig_bytes).unwrap();
    let orig_page = orig_intent.spend.pages[0].clone();
    let mut mismatched_sec = spending_key.spend_secret();
    let mismatched_bundle = htlc_harness::mm_vault::prove_continuing_spend(
        &base_st.current_opening().unwrap(),
        orig_page.body.inputs[0],
        orig_page.body.outputs[0].slot_index,
        orig_page.body.outputs[1].slot_index + 1,
        orig_page.body.outputs[1].owner,
        orig_page.body.outputs[1].amount,
        orig_page.body.fee,
        orig_page.body.epoch_anchor,
        call_h,
        &mut *mismatched_sec,
        0,
    )
    .expect("prove for different payout slot produces structurally valid bundle")
    .bundle;
    assert_eq!(*mismatched_sec, [0u8; 32], "spending secret must be wiped in place");
    let mut wrong_proof_intent = orig_intent;
    wrong_proof_intent.spend.authorization_bytes = mismatched_bundle.to_bytes().unwrap();
    // Confirm the grafted bundle decodes cleanly as WalletAuthorizationBundle:
    assert!(
        WalletAuthorizationBundle::from_bytes(&wrong_proof_intent.spend.authorization_bytes)
            .is_ok()
    );
    let wk_encoded = wrong_proof_intent.to_bytes().unwrap();
    let mut wrong_proof_state = base_st.clone();
    wrong_proof_state.pending_tx.as_mut().unwrap().intent_hex = hex::encode(&wk_encoded);
    let wk_err = wrong_proof_state.validate().unwrap_err();
    assert!(
        wk_err.contains("verify_mm_vault_call"),
        "grafted structurally valid bundle must fail verify_mm_vault_call, got: {wk_err}"
    );

    // L4: sync_vault refuses u64::MAX tip fail-closed!
    node_state.lock().unwrap().tip = u64::MAX;
    let max_tip_err = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).unwrap_err();
    assert!(max_tip_err.contains("out-of-range tip"), "{max_tip_err}");

    // L4: sync_vault warns on huge single-node tip jump (> 20,160 blocks).
    node_state.lock().unwrap().tip = START_HEIGHT + 40 + DEFAULT_MAX_EPOCH_WARN_BLOCKS + 100;
    let jump_rep = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).unwrap();
    assert!(
        jump_rep
            .warnings
            .iter()
            .any(|w| w.contains("large single-node tip jump")),
        "expected tip-jump warning, got: {:?}",
        jump_rep.warnings
    );

    // L2: sync_vault / load refuses 0644 and 0640 vault files on Unix!
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&vault_path, std::fs::Permissions::from_mode(0o640)).unwrap();
        let perm_err = MmVaultState::load(&vault_path).unwrap_err();
        assert!(perm_err.contains("too permissive"), "{perm_err}");
        std::fs::set_permissions(&vault_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

#[test]
fn wave1_c7_empty_block_fork_same_creation_id_never_finalizes_at_0conf_fund_htlc_and_recover() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("c7-fork.mm-vault.json");
    let spending_key = test_wallet_key(0xc1);
    let recovery_key = test_wallet_key(0xc2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xc3));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "c7-fork-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 20)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        77,
        100_000_000,
        101,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // Submit FundHtlc #1
    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "c7.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        START_HEIGHT + 20,
        0xc4,
    );
    let htlc_rep = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap();
    let p = MmVaultState::load(&vault_path).unwrap().pending_tx.unwrap();
    let succ_hex = p.expected_successor_opening_hex.as_deref().unwrap();
    let succ_root = p.expected_successor_root.as_deref().unwrap();
    let succ_slot = p.expected_successor_slot.unwrap();
    let bal_after = 100_000_000 - 10_000_000 - htlc_rep.fee_micronoid;

    // 1. Confirmed at H in block hash_H with successor creation_id = 777.
    let h = START_HEIGHT + 25;
    let hash_h = "11".repeat(32);
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = h;
        ns.clear_object_slots(&created.initial_opening_hex);
        ns.set_object_slot(succ_hex, succ_root, succ_slot, bal_after, 777);
        ns.confirm_tx(&p.txid, h, Some(&hash_h));
    }
    let s1 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        s1.reconciled_action.as_deref(),
        Some("observed_fund_htlc_awaiting_finality")
    );
    assert!(s1.busy_pending_tx);
    assert_eq!(s1.pending_inclusion_height, Some(h));
    assert_eq!(s1.pending_block_hash.as_deref(), Some(hash_h.as_str()));

    // 2. Empty-block fork orphans H and re-includes the EXACT SAME tx at H + 18 in block hash_H18
    //    with the EXACT SAME successor creation_id = 777 (0 confirmations!).
    let h18 = h + NOID_FINALITY_DEPTH;
    let hash_h18 = "22".repeat(32);
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = h18;
        ns.set_object_slot(succ_hex, succ_root, succ_slot, bal_after, 777); // identical creation_id!
        ns.confirm_tx(&p.txid, h18, Some(&hash_h18));
    }
    let s_fork = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        s_fork.reconciled_action.as_deref(),
        Some("reorg_observed_fund_htlc_reset_finality"),
        "empty-block fork re-inclusion at H+18 with identical creation_id MUST NOT finalize at 0-conf!"
    );
    assert!(s_fork.busy_pending_tx);
    assert_eq!(s_fork.history_len, 0);
    assert_eq!(s_fork.pending_inclusion_height, Some(h18));
    assert_eq!(s_fork.pending_block_hash.as_deref(), Some(hash_h18.as_str()));
    assert!(s_fork.warnings.iter().any(|w| w.contains("reorg")));

    // 3. At H + 18 + 17: still awaiting finality!
    node_state.lock().unwrap().tip = h18 + NOID_FINALITY_DEPTH - 1;
    let s_17 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        s_17.reconciled_action.as_deref(),
        Some("awaiting_fund_htlc_finality")
    );
    assert!(s_17.busy_pending_tx);

    // 4. At H + 18 + 18, if paranoid_getBlockHash(h18) disagrees with getTx.block_hash (orphaned block):
    //    MUST NOT finalize!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = h18 + NOID_FINALITY_DEPTH;
        ns.block_hashes.insert(h18, "33".repeat(32)); // canonical chain has different hash at h18
    }
    let s_orphan = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).unwrap();
    assert_eq!(
        s_orphan.reconciled_action.as_deref(),
        Some("pending_input_spent_awaiting_tx_confirmation")
    );
    assert!(s_orphan.busy_pending_tx);

    // 5. Restore canonical hash at h18 -> now genuinely 18 blocks deep and finalizes!
    node_state
        .lock()
        .unwrap()
        .block_hashes
        .insert(h18, hash_h18.clone());
    let s_fin = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(s_fin.reconciled_action.as_deref(), Some("confirmed_fund_htlc"));
    assert!(!s_fin.busy_pending_tx);
    assert_eq!(s_fin.history_len, 1);

    // 6. Now test the exact same empty-block fork for Recover at R -> R + 18!
    node_state.lock().unwrap().tip = RECOVER_AT;
    let rec_rep = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap();

    let r_h = RECOVER_AT + 3;
    let hash_r = "44".repeat(32);
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = r_h;
        ns.clear_object_slots(succ_hex);
        ns.confirm_tx(&rec_rep.txid, r_h, Some(&hash_r));
    }
    let r_obs = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        r_obs.reconciled_action.as_deref(),
        Some("observed_recover_awaiting_finality")
    );
    assert!(!r_obs.closed);

    // Empty-block fork re-includes Recover at R + 18 in hash_r18 (0-conf!) -> MUST NOT close!
    let r18 = r_h + NOID_FINALITY_DEPTH;
    let hash_r18 = "55".repeat(32);
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = r18;
        ns.confirm_tx(&rec_rep.txid, r18, Some(&hash_r18));
    }
    let r_fork = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        r_fork.reconciled_action.as_deref(),
        Some("reorg_observed_recover_reset_finality"),
        "empty-block fork re-inclusion of Recover at R+18 MUST NOT close vault at 0-conf!"
    );
    assert!(!r_fork.closed);
    assert!(r_fork.busy_pending_tx);
    assert_eq!(r_fork.pending_inclusion_height, Some(r18));

    // At R + 18 + 17 -> still open; at R + 18 + 18 -> closed!
    node_state.lock().unwrap().tip = r18 + NOID_FINALITY_DEPTH - 1;
    let r_17 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert!(!r_17.closed);
    node_state.lock().unwrap().tip = r18 + NOID_FINALITY_DEPTH;
    let r_fin = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(r_fin.reconciled_action.as_deref(), Some("confirmed_recover"));
    assert!(r_fin.closed);
    assert!(!r_fin.busy_pending_tx);
}

#[test]
fn wave1_c8_f5_dual_node_preflight_and_header_timestamp_freshness() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("c8-f5.mm-vault.json");
    let spending_key = test_wallet_key(0xd1);
    let recovery_key = test_wallet_key(0xd2);
    let funder_key = test_wallet_key(0xd3);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xd4));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "c8-f5-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let n1 = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 30)));
    let n2 = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 30)));
    n1.lock().unwrap().owner_slots.insert(
        funder_key.address().to_bech32(),
        vec![MockSlot {
            slot_index: 5,
            value: 150_000_000,
            creation_id: 1,
            owner: funder_key.address().to_bech32(),
        }],
    );
    let rpc1 = make_rpc(Arc::clone(&n1));
    let rpc2 = make_rpc(Arc::clone(&n2));
    let sub1 = RpcSubmitter(&rpc1);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("n1", &sub1)];

    // 1. Stale tip block header timestamp (> 300s behind clock) fails closed in fund_vault & sync_vault!
    n1.lock().unwrap().tip_timestamp_override = Some(now_unix_secs().saturating_sub(600));
    let stale_fund = fund_vault_checked(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: 100_000_000,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        &nodes,
        NOW_UNIX,
    )
    .unwrap_err();
    assert!(stale_fund.contains("trails wall clock"), "{stale_fund}");

    let stale_sync = sync_vault_checked(
        &vault_path,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        false,
        Duration::from_secs(5),
    )
    .unwrap_err();
    assert!(stale_sync.contains("trails wall clock"), "{stale_sync}");
    n1.lock().unwrap().tip_timestamp_override = None;

    // 2. Unsynced / isolated_mining / testnet fail closed on sync_vault!
    n1.lock().unwrap().synced = false;
    assert!(sync_vault(&vault_path, &rpc1, false, Duration::from_secs(5))
        .unwrap_err()
        .contains("syncing"));
    n1.lock().unwrap().synced = true;

    n1.lock().unwrap().testnet = true;
    assert!(sync_vault(&vault_path, &rpc1, false, Duration::from_secs(5))
        .unwrap_err()
        .contains("testnet=true"));
    n1.lock().unwrap().testnet = false;

    // 3. Put vault UTXO on node 1 ONLY -> dual-node sync_vault_checked MUST fail closed on object mismatch!
    n1.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        77,
        100_000_000,
        10,
    );
    let obj_mismatch = sync_vault_checked(
        &vault_path,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        false,
        Duration::from_secs(5),
    )
    .unwrap_err();
    assert!(
        obj_mismatch.contains("F5 dual-node object state mismatch"),
        "{obj_mismatch}"
    );

    // Put matching UTXO on node 2 -> dual-node sync succeeds!
    n2.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        77,
        100_000_000,
        10,
    );
    let ok_sync = sync_vault_checked(
        &vault_path,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        true,
        Duration::from_secs(5),
    )
    .expect("matching dual-node sync succeeds");
    assert_eq!(ok_sync.balance_micronoid, 100_000_000);

    // 4. Tip skew > 2 between node 1 and node 2 fails closed!
    n2.lock().unwrap().tip = START_HEIGHT + 27; // skew = 3 > 2
    let skew_err = sync_vault_checked(
        &vault_path,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        false,
        Duration::from_secs(5),
    )
    .unwrap_err();
    assert!(skew_err.contains("F5 dual-node tip skew"), "{skew_err}");
    n2.lock().unwrap().tip = START_HEIGHT + 30;

    // 5. Chain fork (different block hash at common height or finalized height) fails closed!
    n2.lock()
        .unwrap()
        .block_hashes
        .insert(START_HEIGHT + 30 - NOID_FINALITY_DEPTH, "ff".repeat(32));
    let fork_err = sync_vault_checked(
        &vault_path,
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        false,
        Duration::from_secs(5),
    )
    .unwrap_err();
    assert!(fork_err.contains("F5 dual-node chain fork"), "{fork_err}");
    n2.lock().unwrap().block_hashes.clear();

    // 6. Dual-node fund_htlc_from_vault_checked succeeds when both nodes agree, fails on stale header!
    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "c8.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        START_HEIGHT + 30,
        0xd5,
    );
    n2.lock().unwrap().tip_timestamp_override = Some(now_unix_secs().saturating_sub(600));
    let stale_n2 = fund_htlc_from_vault_checked(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc1,
        Some(&rpc2),
        &nodes,
    )
    .unwrap_err();
    assert!(stale_n2.contains("F5 second node tip block header"), "{stale_n2}");
    n2.lock().unwrap().tip_timestamp_override = None;

    let ok_htlc = fund_htlc_from_vault_checked(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc1,
        Some(&rpc2),
        &nodes,
    )
    .expect("dual-node dry-run fund-htlc succeeds");
    assert!(ok_htlc.ok && ok_htlc.dry_run);

    // 7. Recover preflight + stale header check!
    n1.lock().unwrap().tip = RECOVER_AT;
    n2.lock().unwrap().tip = RECOVER_AT;
    n1.lock().unwrap().isolated_mining = true;
    let rec_iso = recover_vault_checked(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&RecoveryAuthority::from_wallet_key(&recovery_key)),
        &rpc1,
        Some(&rpc2),
        &PreflightOptions::default(),
        &nodes,
    )
    .unwrap_err();
    assert!(rec_iso.contains("isolated_mining"), "{rec_iso}");
    n1.lock().unwrap().isolated_mining = false;

    // 8. CLI F5 guards + H-8 URL credential scrubbing!
    let secret_remote = "https://rpc1.example.com/v1/TOP_SECRET_API_KEY_111";
    let err_no_second = run_mm_vault_cmd(
        &[
            "sync",
            "--vault",
            vault_path.to_str().unwrap(),
            "--noid-rpc",
            secret_remote,
            "--transport",
            "curl",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>(),
    )
    .unwrap_err();
    assert!(
        err_no_second.contains("--noid-rpc-2") && err_no_second.contains("--single-node-ok"),
        "{err_no_second}"
    );
    assert!(
        !err_no_second.contains("TOP_SECRET_API_KEY_111"),
        "URL secret leaked in CLI error: {err_no_second}"
    );

    let err_same_origin = run_mm_vault_cmd(
        &[
            "sync",
            "--vault",
            vault_path.to_str().unwrap(),
            "--noid-rpc",
            secret_remote,
            "--noid-rpc-2",
            "https://rpc1.example.com/v2/OTHER_SECRET_KEY_222",
            "--transport",
            "curl",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>(),
    )
    .unwrap_err();
    assert!(err_same_origin.contains("distinct endpoint"), "{err_same_origin}");
    assert!(!err_same_origin.contains("TOP_SECRET_API_KEY_111"), "{err_same_origin}");
    assert!(!err_same_origin.contains("OTHER_SECRET_KEY_222"), "{err_same_origin}");

    let err_same_host = run_mm_vault_cmd(
        &[
            "sync",
            "--vault",
            vault_path.to_str().unwrap(),
            "--noid-rpc",
            secret_remote,
            "--noid-rpc-2",
            "https://rpc1.example.com:8443/v2/OTHER_SECRET_KEY_222",
            "--transport",
            "curl",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>(),
    )
    .unwrap_err();
    assert!(err_same_host.contains("different host"), "{err_same_host}");
    assert!(!err_same_host.contains("TOP_SECRET_API_KEY_111"), "{err_same_host}");
    assert!(!err_same_host.contains("OTHER_SECRET_KEY_222"), "{err_same_host}");

    let err_req_dual = run_mm_vault_cmd(
        &[
            "sync",
            "--vault",
            vault_path.to_str().unwrap(),
            "--noid-rpc",
            "http://127.0.0.1:9601",
            "--require-dual-node",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>(),
    )
    .unwrap_err();
    assert!(err_req_dual.contains("--require-dual-node requires"), "{err_req_dual}");
}

#[test]
fn wave1_h1_dust_attack_never_deadlocks_recover_and_tracked_slot_direct_lookup() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("h1-dust.mm-vault.json");
    let spending_key = test_wallet_key(0xe1);
    let recovery_key = test_wallet_key(0xe2);
    let funder_key = test_wallet_key(0xe3);

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "h1-dust-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 10)));
    node_state.lock().unwrap().owner_slots.insert(
        funder_key.address().to_bech32(),
        vec![MockSlot {
            slot_index: 12,
            value: 150_000_000,
            creation_id: 1,
            owner: funder_key.address().to_bech32(),
        }],
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];

    // 1. Fund vault -> creates `.vault-fund.json` recording `output_slot` (slot 500 from MockNodeState).
    let fund_rep = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: 100_000_000,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .unwrap();
    assert!(fund_rep.ok);
    let funded_slot = 500u32;

    // 2. Attacker floods initial_root_address with 50 dust UTXOs BEFORE first sync!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = START_HEIGHT + 20;
        for i in 0..50u32 {
            ns.add_object_slot(
                &created.initial_opening_hex,
                &created.root_address,
                1000 + i,
                100, // 100 μNOID dust
                200 + u64::from(i),
            );
        }
        ns.add_object_slot(
            &created.initial_opening_hex,
            &created.root_address,
            funded_slot,
            100_000_000,
            50,
        );
        ns.call_log.clear();
    }

    // First sync MUST seed `tracked_slot` from `.vault-fund.json` and hit `paranoid_getObjectStatus`
    // directly in 1 call WITHOUT calling `paranoid_getObjectInstances` or scanning the 50 dust UTXOs!
    let sync1 = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(sync1.current_slot, Some(u64::from(funded_slot)));
    assert_eq!(sync1.balance_micronoid, 100_000_000);
    {
        let log = &node_state.lock().unwrap().call_log;
        let instances_calls = log.iter().filter(|m| m.as_str() == "paranoid_getObjectInstances").count();
        let status_calls = log.iter().filter(|m| m.as_str() == "paranoid_getObjectStatus").count();
        assert_eq!(instances_calls, 0, "seeded tracked_slot must skip getObjectInstances pagination");
        assert_eq!(status_calls, 1, "seeded tracked_slot must issue exactly 1 getObjectStatus call");
    }

    // 3. Advance to RECOVER_AT and execute recovery while 1 dust UTXO sits at `current_root_address`!
    node_state.lock().unwrap().tip = RECOVER_AT;
    let rec_rep = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap();
    assert!(rec_rep.ok);

    // Spend the main vault UTXO (slot 500), leaving 1 attacker dust UTXO (1_000 μNOID <= MIN_CLOSE_FEE)
    // sitting at `current_root_address`!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = RECOVER_AT + 4;
        ns.set_object_slot(
            &created.initial_opening_hex,
            &created.root_address,
            9999,
            1_000, // dust <= MIN_CLOSE_FEE (5,800)
            888,
        );
        ns.confirm_tx(&rec_rep.txid, RECOVER_AT + 4, None);
    }
    let rec_obs = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        rec_obs.reconciled_action.as_deref(),
        Some("observed_recover_awaiting_finality")
    );
    assert!(!rec_obs.closed);

    // After 18 blocks -> MUST finalize cleanly and close vault despite the 1 dust UTXO!
    node_state.lock().unwrap().tip = RECOVER_AT + 4 + NOID_FINALITY_DEPTH;
    let rec_fin = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(rec_fin.reconciled_action.as_deref(), Some("confirmed_recover"));
    assert!(rec_fin.closed, "1 dust UTXO MUST NOT deadlock recover!");
    assert!(!rec_fin.busy_pending_tx);
    assert!(
        rec_fin.warnings.iter().any(|w| w.contains("dust UTXO")),
        "expected dust warning, got {:?}",
        rec_fin.warnings
    );

    // 4. Second vault: if an extra SPENDABLE UTXO (> MIN_CLOSE_FEE) sits at root during Recover #1,
    //    Recover #1 finalizes cleanly, keeps `closed == false` so Recover #2 can sweep it, then closes!
    let vault2_path = dir.path().join("h1-extra-spendable.mm-vault.json");
    let created2 = create_vault(&default_create_req(
        vault2_path.clone(),
        "h1-spendable-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();
    let ns2 = Arc::new(Mutex::new(MockNodeState::new(RECOVER_AT)));
    {
        let mut s = ns2.lock().unwrap();
        s.set_object_slot(&created2.initial_opening_hex, &created2.root_address, 40, 50_000_000, 1);
        s.add_object_slot(&created2.initial_opening_hex, &created2.root_address, 41, 2_000_000, 2);
        s.add_object_slot(&created2.initial_opening_hex, &created2.root_address, 42, 500, 3);
    }
    let rpc2 = make_rpc(Arc::clone(&ns2));
    let sub2 = RpcSubmitter(&rpc2);
    let nodes2: [(&str, &dyn IntentSubmitter); 1] = [("mock", &sub2)];
    sync_vault(&vault2_path, &rpc2, true, Duration::from_secs(5)).unwrap();

    let rec2_a = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault2_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc2,
        &nodes2,
    )
    .unwrap();
    {
        let mut s = ns2.lock().unwrap();
        s.tip = RECOVER_AT + 2;
        // Slot 40 spent; slot 41 (spendable 2M) + slot 42 (500 dust) remain.
        s.set_object_slot(&created2.initial_opening_hex, &created2.root_address, 41, 2_000_000, 2);
        s.add_object_slot(&created2.initial_opening_hex, &created2.root_address, 42, 500, 3);
        s.confirm_tx(&rec2_a.txid, RECOVER_AT + 2, None);
    }
    sync_vault(&vault2_path, &rpc2, true, Duration::from_secs(5)).unwrap();
    ns2.lock().unwrap().tip = RECOVER_AT + 2 + NOID_FINALITY_DEPTH;
    let after_a = sync_vault(&vault2_path, &rpc2, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        after_a.reconciled_action.as_deref(),
        Some("confirmed_recover_remaining_spendable")
    );
    assert!(!after_a.closed);
    assert!(!after_a.busy_pending_tx);
    assert_eq!(after_a.current_slot, Some(41));
    assert_eq!(after_a.balance_micronoid, 2_000_000);

    // Follow-up recover sweeps slot 41, leaving only dust slot 42 -> vault closes!
    let rec2_b = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault2_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc2,
        &nodes2,
    )
    .unwrap();
    let b_h = RECOVER_AT + 2 + NOID_FINALITY_DEPTH + 2;
    {
        let mut s = ns2.lock().unwrap();
        s.tip = b_h;
        s.set_object_slot(&created2.initial_opening_hex, &created2.root_address, 42, 500, 3);
        s.confirm_tx(&rec2_b.txid, b_h, None);
    }
    sync_vault(&vault2_path, &rpc2, true, Duration::from_secs(5)).unwrap();
    ns2.lock().unwrap().tip = b_h + NOID_FINALITY_DEPTH;
    let after_b = sync_vault(&vault2_path, &rpc2, true, Duration::from_secs(5)).unwrap();
    assert_eq!(after_b.reconciled_action.as_deref(), Some("confirmed_recover"));
    assert!(after_b.closed);
    assert_eq!(after_b.history_len, 2);
}

#[test]
fn wave1_h6_t6_rotation_guard_post_prove_lock_by_and_local_notsent_rollback() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("h6.mm-vault.json");
    let spending_key = test_wallet_key(0xf1);
    let recovery_key = test_wallet_key(0xf2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xf3));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "h6-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    // Pick a height right before epoch rotation: 300_096 is divisible by 144 (2084 * 144 = 300_096),
    // so call_height = 300_093 has blocks_until_rotation(300_093) == 4 <= ROTATION_GUARD_BLOCKS (4)!
    let rot_tip = 300_092u64;
    assert_eq!(params::blocks_until_rotation(rot_tip + 1), 4);
    let node_state = Arc::new(Mutex::new(MockNodeState::new(rot_tip)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        55,
        100_000_000,
        10,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, bundle_pub) = write_alice_bundle_at(
        dir.path(),
        "h6.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        rot_tip,
        0xf4,
    );

    // 1. T6 rotation guard refuses fund_htlc_from_vault when blocks_until_rotation <= 4!
    let t6_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(t6_err.contains("T6 epoch rotation guard"), "{t6_err}");

    // 2. Post-prove lock_by_height advance aborts BEFORE persisting pending_tx!
    let lock_by = bundle_pub.params.lock_by_height;
    // Ensure lock_by + 1 isn't in T6 rotation guard; adjust bundle if needed.
    assert!(
        params::blocks_until_rotation(lock_by + 1) > params::ROTATION_GUARD_BLOCKS,
        "test setup expects lock_by+1 outside T6 guard"
    );
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = lock_by;
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(3); // bump tip to lock_by + 1 post-prove!
        ns.bump_tip_delta = 1;
    }
    let post_lock_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        post_lock_err.contains("lock_by_height") && post_lock_err.contains("during proving"),
        "{post_lock_err}"
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());

    // 3. Provably-local pre-transmission error (`connect ...`) rolls back pending_tx = None!
    let (bundle2_path, _) = write_alice_bundle_at(
        dir.path(),
        "h6-local.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        lock_by + 10,
        0xf5,
    );
    {
        let mut ns = node_state.lock().unwrap();
        ns.bump_tip_on_block_count_call = None;
        ns.tip = lock_by + 10;
        ns.fail_submit_once = Some(RpcError::NotSent(
            "connect 127.0.0.1:9601: connection refused".into(),
        ));
    }
    let local_fail = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle2_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .expect("returns structured report on local connect error");
    assert!(!local_fail.ok);
    assert_eq!(local_fail.pending, Some(false));
    assert_eq!(local_fail.status.as_deref(), Some("rolled_back_not_sent"));
    assert!(
        MmVaultState::load(&vault_path).unwrap().pending_tx.is_none(),
        "provably local pre-transmission failure MUST clear pending_tx so shard is not locked for 81m!"
    );

    // 4. T6 rotation guard on recover_vault! (305_136 = 2119 * 144 -> tip = 305_134 => call_height = 305_135 => 2 blocks left <= 4)
    let rec_rot_tip = 305_134u64;
    assert!(rec_rot_tip >= RECOVER_AT);
    assert!(params::blocks_until_rotation(rec_rot_tip + 1) <= params::ROTATION_GUARD_BLOCKS);
    node_state.lock().unwrap().tip = rec_rot_tip;
    let rec_t6 = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(rec_t6.contains("T6 epoch rotation guard"), "{rec_t6}");

    // 5. Provably-local connect failure on recover_vault rolls back pending_tx!
    node_state.lock().unwrap().tip = 305_150;
    node_state.lock().unwrap().fail_submit_once = Some(RpcError::NotSent(
        "connect 127.0.0.1:9601: connection refused".into(),
    ));
    let rec_local = recover_vault(
        &RecoverVaultRequest {
            vault_path: vault_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&recovery_key),
        &rpc,
        &nodes,
    )
    .unwrap();
    assert!(!rec_local.ok);
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
}

#[test]
fn wave1_h7_h8_m6_m9_c5_hardening_hygiene_t9_and_retry_pending_contract() {
    use swap_cli::swapfile::{KdfParams, Passphrase};
    use swap_cli::wallet::key::WalletFile;
    use swap_cli::wallet::persist::SendRecord;

    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("wave1-misc.mm-vault.json");
    let spending_key = test_wallet_key(0x11);
    let recovery_key = test_wallet_key(0x12);
    let funder_key = test_wallet_key(0x13);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0x14));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "wave1-misc-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    // [H-7] Concurrent atomic save() + load() must NEVER falsely fail with TOCTOU inode race!
    {
        let p_writer = vault_path.clone();
        let p_reader = vault_path.clone();
        let writer = std::thread::spawn(move || {
            let mut st = MmVaultState::load(&p_writer).unwrap();
            for i in 0..40u64 {
                st.accounting.last_noid_tip = START_HEIGHT + i;
                st.save(&p_writer).unwrap();
            }
        });
        let reader = std::thread::spawn(move || {
            for _ in 0..80 {
                let loaded = MmVaultState::load(&p_reader)
                    .expect("concurrent load during atomic rename must never false-fail");
                assert_eq!(loaded.vault_id, "wave1-misc-0");
            }
        });
        writer.join().unwrap();
        reader.join().unwrap();
    }

    // [H-7] WalletFile::load & SendRecord::load reject 0644 and symlinks on Unix!
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt as _};
        let wf_path = dir.path().join("w.json");
        let wf = WalletFile::create(
            &spending_key,
            &Passphrase::new("test-pass-wave1"),
            &KdfParams::fast_for_tests(),
        )
        .unwrap();
        wf.save_new(&wf_path).unwrap();
        assert!(WalletFile::load(&wf_path).is_ok());

        std::fs::set_permissions(&wf_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let wf_perm_err = WalletFile::load(&wf_path).unwrap_err().to_string();
        assert!(wf_perm_err.contains("too permissive"), "{wf_perm_err}");
        std::fs::set_permissions(&wf_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let wf_sym = dir.path().join("w-sym.json");
        symlink(&wf_path, &wf_sym).unwrap();
        let wf_sym_err = WalletFile::load(&wf_sym).unwrap_err().to_string();
        assert!(wf_sym_err.contains("symlink"), "{wf_sym_err}");

        let rec_path = dir.path().join("bad-rec.json");
        std::fs::write(&rec_path, b"{}").unwrap();
        std::fs::set_permissions(&rec_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let rec_perm_err = SendRecord::load(&rec_path, &[0u8; 32]).unwrap_err().to_string();
        assert!(rec_perm_err.contains("too permissive"), "{rec_perm_err}");
    }

    let node_state = Arc::new(Mutex::new(MockNodeState::new(START_HEIGHT + 50)));
    node_state.lock().unwrap().owner_slots.insert(
        funder_key.address().to_bech32(),
        vec![MockSlot {
            slot_index: 5,
            value: 150_000_000,
            creation_id: 1,
            owner: funder_key.address().to_bech32(),
        }],
    );
    // [M-6] Live vault instance already on chain BEFORE local sync -> fund_vault MUST refuse!
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        80,
        100_000_000,
        10,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];

    let dup_vault_fund = fund_vault(
        &FundVaultRequest {
            vault_path: vault_path.clone(),
            amount_micronoid: 100_000_000,
            dry_run: true,
            lock_timeout: Duration::from_secs(5),
        },
        &funder_key,
        &rpc,
        &nodes,
        NOW_UNIX,
    )
    .unwrap_err();
    assert!(
        dup_vault_fund.contains("already has 1 live verified instance"),
        "{dup_vault_fund}"
    );

    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // [C-5] --retry-pending when NO pending_tx exists returns clean exit-0 JSON (`pending: false, status: "no_pending_tx"`)!
    let no_pend = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: None,
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: true,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        None,
        &rpc,
        &nodes,
    )
    .expect("no_pending_tx must return structured Ok report");
    assert!(no_pend.ok);
    assert!(!no_pend.retried_pending);
    assert_eq!(no_pend.pending, Some(false));
    assert_eq!(no_pend.status.as_deref(), Some("no_pending_tx"));
    assert!(no_pend.submit.is_none());

    // [M-6] Cross-shard / post-512 T9 protection: if HTLC already has a live instance on chain,
    //       fund_htlc_from_vault refuses EVEN THOUGH this vault's history is empty!
    let (bundle_path, bundle_pub) = write_alice_bundle_at(
        dir.path(),
        "m6-t9.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        START_HEIGHT + 50,
        0x15,
    );
    let htlc_opening_hex = hex::encode(bundle_pub.opening().unwrap().to_bytes().unwrap());
    node_state.lock().unwrap().set_object_slot(
        &htlc_opening_hex,
        &bundle_pub.contract_root,
        900,
        10_000_000,
        77,
    );
    let onchain_t9_err = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path.clone()),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: true,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap_err();
    assert!(
        onchain_t9_err.contains("T9 duplicate-funding refusal") && onchain_t9_err.contains("on chain"),
        "{onchain_t9_err}"
    );
    node_state.lock().unwrap().clear_object_slots(&htlc_opening_hex);

    // [M-9] MmVaultState::validate() rejects observed_confirmed_tip.is_some() when last_noid_tip == 0!
    let _rep = fund_htlc_from_vault(
        &FundHtlcRequest {
            vault_path: vault_path.clone(),
            alice_bundle_path: Some(bundle_path),
            to_override: None,
            amount_override: None,
            allow_hot_htlc_refund: false,
            allow_unchecked_bundle: false,
            retry_pending: false,
            dry_run: false,
            preflight_opts: PreflightOptions::default(),
            lock_timeout: Duration::from_secs(5),
        },
        Some(&spending_key),
        &rpc,
        &nodes,
    )
    .unwrap();
    let mut m9_st = MmVaultState::load(&vault_path).unwrap();
    let call_h = m9_st.pending_tx.as_ref().unwrap().call_height;
    m9_st.accounting.last_noid_tip = 0;
    m9_st.pending_tx.as_mut().unwrap().observed_confirmed_tip = Some(call_h);
    let m9_err = m9_st.validate().unwrap_err();
    assert!(
        m9_err.contains("last_noid_tip == 0"),
        "expected M-9 last_noid_tip == 0 refusal, got: {m9_err}"
    );

    // Unpaired observed_inclusion_height without observed_block_hash MUST be rejected!
    let mut unpaired = MmVaultState::load(&vault_path).unwrap();
    unpaired.accounting.last_noid_tip = call_h + 1;
    unpaired.pending_tx.as_mut().unwrap().observed_confirmed_tip = Some(call_h);
    unpaired.pending_tx.as_mut().unwrap().observed_inclusion_height = Some(call_h);
    unpaired.pending_tx.as_mut().unwrap().observed_block_hash = None;
    assert!(unpaired.validate().unwrap_err().contains("must both be set"));

    // [H-7] Unpruned >512-entry history is automatically pruned during sync_vault(..., write=true)!
    let prune_path = dir.path().join("h7-unpruned.mm-vault.json");
    let mut big_req = default_create_req(
        prune_path.clone(),
        "h7-prune-0",
        &spending_key.address(),
        &recovery_key.address(),
    );
    big_req.budget_micronoid = 5_000_000_000;
    create_vault(&big_req).unwrap();
    let mut big_st = MmVaultState::load(&prune_path).unwrap();
    big_st.current_slot = Some(10);
    big_st.current_creation_id = Some(1);
    big_st.current_balance_micronoid = 5_000_000_000;
    big_st.accounting.vault_balance_micronoid = 5_000_000_000;
    let mut cur_op = big_st.current_opening().unwrap();
    let fee = SAFE_OCCUPANCY_MAX_FEE_MICRONOID;
    let payout = 1_000u64;
    for i in 0..(MAX_RETAINED_HISTORY as u64 + 20) {
        let ch = START_HEIGHT + 1 + (i % 500);
        let [rem, nb] = htlc_harness::mm_vault::state_counters(&cur_op);
        let succ = cur_op.successor(noid_tx::experimental_object::integer_program::pack_state([
            rem - (payout + fee),
            nb,
        ]));
        let succ_hex = hex::encode(succ.to_bytes().unwrap());
        let succ_root = succ.root().to_bech32();
        let mut txid = [0u8; 32];
        txid[0..8].copy_from_slice(&(i + 1).to_be_bytes());
        big_st
            .history
            .push(swap_cli::mm_vault_store::VaultTransitionRecord {
                txid: hex::encode(txid),
                kind: VaultTxKind::FundHtlc,
                call_height: ch,
                payout_recipient: bob_addr.to_bech32(),
                payout_micronoid: payout,
                fee_micronoid: fee,
                successor_root: Some(succ_root.clone()),
                successor_opening_hex: Some(succ_hex.clone()),
            });
        cur_op = succ;
        big_st.current_opening_hex = succ_hex;
        big_st.current_root_address = succ_root;
        big_st.accounting.spent_in_period_micronoid += payout + fee;
        big_st.current_balance_micronoid -= payout + fee;
        big_st.accounting.vault_balance_micronoid = big_st.current_balance_micronoid;
    }
    big_st.save(&prune_path).unwrap();
    assert_eq!(MmVaultState::load(&prune_path).unwrap().history.len(), MAX_RETAINED_HISTORY + 20);
    node_state.lock().unwrap().set_object_slot(
        &big_st.current_opening_hex,
        &big_st.current_root_address,
        10,
        big_st.current_balance_micronoid,
        1,
    );
    sync_vault(&prune_path, &rpc, true, Duration::from_secs(5)).unwrap();
    let pruned_loaded = MmVaultState::load(&prune_path).unwrap();
    assert_eq!(pruned_loaded.history.len(), MAX_RETAINED_HISTORY);
    assert_eq!(pruned_loaded.history_pruned_count, 20);
}


fn n_wave_fund_req(vault: &Path, bundle: &Path, dry_run: bool) -> FundHtlcRequest {
    FundHtlcRequest {
        vault_path: vault.to_path_buf(),
        alice_bundle_path: Some(bundle.to_path_buf()),
        to_override: None,
        amount_override: None,
        allow_hot_htlc_refund: false,
        allow_unchecked_bundle: false,
        retry_pending: false,
        dry_run,
        preflight_opts: PreflightOptions::default(),
        lock_timeout: Duration::from_secs(5),
    }
}

/// N-1 regression: a reset AFTER `write_all` ("connection closed before any reply") must NEVER roll `pending_tx` back, and the
/// successor opening reaches the durable successor log BEFORE the broadcast. A typed `NotSent` still rolls back, and the log
/// keeps the opening even then.
#[test]
fn n1_post_write_reset_never_rolls_back_pending_tx_and_successor_opening_is_logged_before_broadcast() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("n1.mm-vault.json");
    let spending_key = test_wallet_key(0xe1);
    let recovery_key = test_wallet_key(0xe2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xe3));
    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "n1-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();
    let tip = START_HEIGHT + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state
        .lock()
        .unwrap()
        .set_object_slot(&created.initial_opening_hex, &created.root_address, 55, 100_000_000, 10);
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) =
        write_alice_bundle_at(dir.path(), "n1.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xe4);

    // (a) reset after the bytes were written: pending_tx stays, verdict maybe_sent, the log holds the opening.
    node_state.lock().unwrap().fail_submit_once =
        Some(RpcError::Transport("connection closed before any reply".into()));
    let rep = fund_htlc_from_vault(&n_wave_fund_req(&vault_path, &bundle_path, false), Some(&spending_key), &rpc, &nodes)
        .expect("a maybe-sent submit is a structured report, not an error");
    assert_eq!(rep.status.as_deref(), Some("submitted"), "must NOT be rolled_back_not_sent");
    assert_eq!(rep.pending, Some(true));
    assert_eq!(rep.submit.as_ref().unwrap().verdict, "maybe_sent");
    let st = MmVaultState::load(&vault_path).unwrap();
    let pending = st.pending_tx.clone().expect("pending_tx MUST survive a possible send");
    let log = read_successor_log(&vault_path).unwrap();
    assert_eq!(log.len(), 1, "{log:?}");
    assert_eq!(log[0].event, "pre_broadcast");
    assert_eq!(log[0].txid, pending.txid);
    assert_eq!(log[0].expected_successor_opening_hex, pending.expected_successor_opening_hex);
    assert!(log[0].expected_successor_opening_hex.as_deref().is_some_and(|h| !h.is_empty()));
    assert_eq!(log[0].expected_successor_root, pending.expected_successor_root);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(successor_log_path(&vault_path)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // (b) the shard is busy for any new funding, and a pre-persist refusal is classified as such (N-3).
    let (bundle2, _) =
        write_alice_bundle_at(dir.path(), "n1b.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xe5);
    let busy = fund_htlc_from_vault_classified(
        &n_wave_fund_req(&vault_path, &bundle2, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
    )
    .unwrap_err();
    assert!(busy.message.contains("busy"), "{}", busy.message);
    assert!(!busy.persisted_pending, "a busy-shard refusal changed no state");
    assert_eq!(read_successor_log(&vault_path).unwrap().len(), 1, "a refusal appends nothing");

    // (c) resend the SAME bytes with --retry-pending; the node takes it this time.
    let mut retry = n_wave_fund_req(&vault_path, &bundle_path, false);
    retry.alice_bundle_path = None;
    retry.retry_pending = true;
    let resent = fund_htlc_from_vault(&retry, Some(&spending_key), &rpc, &nodes).unwrap();
    assert_eq!(resent.submit.as_ref().unwrap().verdict, "sent");
    assert_eq!(resent.txid, pending.txid);

    // (d) a typed NotSent on a SECOND vault rolls back, and the log still keeps the opening.
    let vault2 = dir.path().join("n1-second.mm-vault.json");
    let created2 = create_vault(&default_create_req(
        vault2.clone(),
        "n1-1",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();
    node_state
        .lock()
        .unwrap()
        .set_object_slot(&created2.initial_opening_hex, &created2.root_address, 56, 100_000_000, 11);
    sync_vault(&vault2, &rpc, true, Duration::from_secs(5)).unwrap();
    let (bundle3, _) =
        write_alice_bundle_at(dir.path(), "n1c.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xe6);
    node_state.lock().unwrap().fail_submit_once = Some(RpcError::NotSent("connect 127.0.0.1:9: refused".into()));
    let rolled = fund_htlc_from_vault(&n_wave_fund_req(&vault2, &bundle3, false), Some(&spending_key), &rpc, &nodes).unwrap();
    assert_eq!(rolled.status.as_deref(), Some("rolled_back_not_sent"));
    assert!(MmVaultState::load(&vault2).unwrap().pending_tx.is_none());
    let log2 = read_successor_log(&vault2).unwrap();
    assert_eq!(log2.iter().map(|e| e.event.as_str()).collect::<Vec<_>>(), ["pre_broadcast", "rolled_back_not_sent"]);
    assert_eq!(log2[0].expected_successor_opening_hex, log2[1].expected_successor_opening_hex);
    assert!(log2[0].expected_successor_opening_hex.is_some());
}

/// Chaos-suite finding (ui/app/test/maker-chaos-soak.test.js, CHAOS-3). A successor log whose last line is torn (a crash in the middle of an
/// append) or garbage used to be appended to: `O_APPEND` glued the next `pre_broadcast` record onto the fragment, the one unparseable line
/// swallowed it, and the successor opening it carried was lost without a sound while the funding went out. The failing trace, before the fix:
///   log = [pre_broadcast, rolled_back_not_sent(torn: 41 bytes cut)]  ->  `fund-htlc` persisted pending_tx, appended to the fragment
///   and broadcast; `read_successor_log` then failed on the glued line and the new opening was unrecoverable.
/// Now both the append and every mutating `sync` refuse (nothing persisted, nothing sent, the file untouched) with an operator error, and an
/// intact log (or a repaired one) works again.
#[test]
fn chaos_damaged_successor_log_fails_closed_before_anything_is_persisted_sent_or_appended() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("chaos.mm-vault.json");
    let spending_key = test_wallet_key(0xf1);
    let recovery_key = test_wallet_key(0xf2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xf3));
    let created = create_vault(&default_create_req(vault_path.clone(), "chaos-0", &spending_key.address(), &recovery_key.address())).unwrap();
    let tip = START_HEIGHT + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state.lock().unwrap().set_object_slot(&created.initial_opening_hex, &created.root_address, 57, 100_000_000, 12);
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    // A healthy history: one funding that a typed NotSent rolled back leaves an idle vault and a two-line log.
    let (bundle_a, _) = write_alice_bundle_at(dir.path(), "chaos-a.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xf4);
    node_state.lock().unwrap().fail_submit_once = Some(RpcError::NotSent("connect 127.0.0.1:9: refused".into()));
    let rolled = fund_htlc_from_vault(&n_wave_fund_req(&vault_path, &bundle_a, false), Some(&spending_key), &rpc, &nodes).unwrap();
    assert_eq!(rolled.status.as_deref(), Some("rolled_back_not_sent"));
    let log_path = successor_log_path(&vault_path);
    let intact = std::fs::read(&log_path).unwrap();
    assert_eq!(read_successor_log(&vault_path).unwrap().len(), 2);
    swap_cli::mm_vault_store::verify_successor_log_intact(&vault_path).expect("a healthy log verifies");
    let state_before = std::fs::read(&vault_path).unwrap();
    let submitted_before = node_state.lock().unwrap().submitted_intents.len();

    let assert_refused_everywhere = |why: &str, damaged: &[u8], expect: &str| {
        std::fs::write(&log_path, damaged).unwrap();
        let (bundle_b, _) = write_alice_bundle_at(dir.path(), "chaos-b.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xf5);
        let err = fund_htlc_from_vault_classified(&n_wave_fund_req(&vault_path, &bundle_b, false), Some(&spending_key), &rpc, None, &nodes)
            .expect_err(&format!("{why}: the funding must be refused"));
        assert!(err.message.contains("successor log") && err.message.contains(expect), "{why}: {}", err.message);
        assert!(!err.persisted_pending, "{why}: refused strictly before pending_tx was persisted");
        assert_eq!(std::fs::read(&vault_path).unwrap(), state_before, "{why}: the vault state file is untouched");
        assert_eq!(std::fs::read(&log_path).unwrap(), damaged, "{why}: nothing was appended onto the damaged log");
        assert_eq!(node_state.lock().unwrap().submitted_intents.len(), submitted_before, "{why}: nothing was sent");
        let sync_err = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).expect_err(&format!("{why}: a mutating sync stops too"));
        assert!(sync_err.contains("successor log") && sync_err.contains(expect), "{why}: {sync_err}");
        assert_eq!(std::fs::read(&vault_path).unwrap(), state_before, "{why}: the refused sync wrote nothing");
        // a read-only sync (no `--write`) is not a mutation and still answers
        sync_vault(&vault_path, &rpc, false, Duration::from_secs(5)).expect("a read-only sync is unaffected");
    };

    // (a) the last line torn in the middle (what a crash during an append leaves)
    assert_refused_everywhere("torn last line", &intact[..intact.len() - 41], "truncated");
    // (b) a complete line that is not a successor record
    let mut garbage = intact.clone();
    garbage.extend_from_slice(b"this is not a record\n");
    assert_refused_everywhere("garbage line", &garbage, "line 3");
    // (c) an unterminated but otherwise well-formed last line is just as unsafe to append to
    assert_refused_everywhere("no trailing newline", &intact[..intact.len() - 1], "truncated");

    // The operator restores the file: the same funding goes through and the log grows by exactly its record.
    std::fs::write(&log_path, &intact).unwrap();
    let (bundle_c, _) = write_alice_bundle_at(dir.path(), "chaos-c.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xf6);
    let ok = fund_htlc_from_vault(&n_wave_fund_req(&vault_path, &bundle_c, false), Some(&spending_key), &rpc, &nodes).unwrap();
    assert_eq!(ok.submit.as_ref().unwrap().verdict, "sent");
    let log = read_successor_log(&vault_path).unwrap();
    assert_eq!(log.iter().map(|e| e.event.as_str()).collect::<Vec<_>>(), ["pre_broadcast", "rolled_back_not_sent", "pre_broadcast"]);
}

/// N-5: a block that lands between `paranoid_blockCount` and `paranoid_getTx` must not make an honest inclusion height
/// "inconsistent": the tip is re-read instead.
#[test]
fn n5_sync_rereads_the_tip_when_a_block_lands_between_blockcount_and_gettx() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("n5.mm-vault.json");
    let spending_key = test_wallet_key(0xd1);
    let recovery_key = test_wallet_key(0xd2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xd3));
    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "n5-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();
    let tip = START_HEIGHT + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state
        .lock()
        .unwrap()
        .set_object_slot(&created.initial_opening_hex, &created.root_address, 55, 100_000_000, 10);
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    let (bundle_path, _) =
        write_alice_bundle_at(dir.path(), "n5.bundle.json", &recovery_key.address(), &bob_addr, 10_000_000, tip, 0xd4);
    let rep = fund_htlc_from_vault(&n_wave_fund_req(&vault_path, &bundle_path, false), Some(&spending_key), &rpc, &nodes).unwrap();
    let pending = MmVaultState::load(&vault_path).unwrap().pending_tx.unwrap();
    // The chain includes the transaction in the NEXT block (tip + 1): the original input is spent, the successor exists.
    let incl = tip + 1;
    {
        let mut ns = node_state.lock().unwrap();
        ns.confirm_tx(&rep.txid, incl, None);
        ns.clear_object_slots(&created.initial_opening_hex);
        ns.set_object_slot(
            pending.expected_successor_opening_hex.as_deref().unwrap(),
            pending.expected_successor_root.as_deref().unwrap(),
            pending.expected_successor_slot.unwrap(),
            100_000_000 - pending.payout_micronoid - pending.fee_micronoid,
            77,
        );
        // The FIRST paranoid_blockCount of the sync still answers the old tip; every later one answers tip + 1.
        ns.tip = tip;
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(2);
        ns.bump_tip_delta = 1;
    }
    // Prime: make the very first blockCount of this sync return `tip` and bump right after.
    let first = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5));
    let report = first.expect("a block arriving between getChainInfo/blockCount and getTx must not be an inconsistency error");
    assert!(
        report.reconciled_action.as_deref().is_some_and(|a| a.contains("awaiting") || a.contains("observed")),
        "{:?}",
        report.reconciled_action
    );
    assert!(report.tip_height >= incl, "tip re-read: {}", report.tip_height);
}


#[cfg(unix)]
#[test]
fn track3b_low1_verify_successor_log_intact_hardens_open_symlink_hardlink_and_mode() {
    use std::os::unix::fs::PermissionsExt as _;
    use swap_cli::mm_vault_store::verify_successor_log_intact;

    let dir = tempfile::tempdir().unwrap();
    let vault_path = dir.path().join("low1-vault.json");
    let log_path = successor_log_path(&vault_path);

    // 1. Missing successor log is allowed.
    assert!(verify_successor_log_intact(&vault_path).is_ok());

    // 2. Valid owner-only (0600) empty successor log is accepted.
    std::fs::write(&log_path, b"").unwrap();
    std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(verify_successor_log_intact(&vault_path).is_ok());

    // 3. Group/world-readable (0640 / 0644) successor log is refused fail-closed.
    for bad_mode in [0o640, 0o644, 0o660] {
        std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(bad_mode)).unwrap();
        let err = verify_successor_log_intact(&vault_path).unwrap_err();
        assert!(err.contains("too permissive"), "mode {bad_mode:o}: {err}");
    }
    std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    // 4. Hardlinked successor log (nlink == 2) is refused fail-closed.
    let hardlink_path = dir.path().join("hardlink.jsonl");
    std::fs::hard_link(&log_path, &hardlink_path).unwrap();
    let err = verify_successor_log_intact(&vault_path).unwrap_err();
    assert!(err.contains("hardlinked"), "{err}");
    std::fs::remove_file(&hardlink_path).unwrap();

    // 5. Symlinked successor log is refused fail-closed (via O_NOFOLLOW).
    std::fs::remove_file(&log_path).unwrap();
    let target = dir.path().join("target.jsonl");
    std::fs::write(&target, b"").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&target, &log_path).unwrap();
    let err = verify_successor_log_intact(&vault_path).unwrap_err();
    assert!(err.contains("symlink"), "{err}");
}

#[test]
fn period_reset_preprove_waits_for_tip_plus_one_and_submits_at_exact_next_block() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("preprove-ok.mm-vault.json");
    let spending_key = test_wallet_key(0xe1);
    let recovery_key = test_wallet_key(0xe2);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xe3));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "preprove-ok",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    // Vault next_boundary_height = START_HEIGHT + PERIOD_BLOCKS = 301_000.
    // Choose tip past boundary and safely away from 144-block epoch rotation:
    // 301_010 -> next_block = 301_011 >= 301_000 -> preprove call_height = 301_013.
    let tip = START_HEIGHT + PERIOD_BLOCKS + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        81,
        80_000_000,
        501,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "preprove-ok.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip,
        0xe4,
    );

    // read_height_and_anchor calls paranoid_blockCount twice (calls 1 & 2, returning `tip`).
    // Post-prove wait loop polls calls 3 & 4 (still `tip`, observing pre-boundary), then on call 5 tip ticks to `tip + 2`.
    {
        let mut ns = node_state.lock().unwrap();
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(5);
        ns.bump_tip_delta = 2;
    }

    let preprove = PeriodResetPreproveConfig {
        poll_interval: Duration::from_millis(10),
        max_wait: Duration::from_secs(5),
    };
    let rep = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(preprove),
    )
    .expect("period-reset pre-prove must wait for tip + 2 and submit cleanly");

    assert!(rep.ok);
    assert_eq!(rep.status.as_deref(), Some("submitted"));
    assert_eq!(rep.call_height, tip + 3);
    assert_eq!(rep.anchor_height, params::epoch_anchor_height_for_child(tip + 3));
    assert!(
        rep.warnings.iter().any(|w| w.contains("period-reset pre-prove")),
        "{:?}",
        rep.warnings
    );

    let (calls_made, submitted_hex) = {
        let ns = node_state.lock().unwrap();
        assert_eq!(ns.tip, tip + 2);
        assert_eq!(ns.submitted_intents.len(), 1);
        (ns.block_count_calls, ns.submitted_intents[0].clone())
    };
    assert!(calls_made >= 5, "expected wait polls before tip ticked, got {calls_made}");

    // Verify submitted ObjectIntent validates ONLY at exact call_height = tip + 3 (= post_prove_tip + 1).
    let raw_bytes = hex::decode(&submitted_hex).unwrap();
    let decoded = ObjectIntent::from_bytes(&raw_bytes).unwrap();
    let auth_bundle =
        WalletAuthorizationBundle::from_bytes(&decoded.spend.authorization_bytes).unwrap();
    let st = MmVaultState::load(&vault_path).unwrap();
    let cur_opening = st.current_opening().unwrap();
    verify_mm_vault_call(&decoded.spend.pages[0], &cur_opening, tip + 3, &auth_bundle)
        .expect("proof must verify at exact call_height = tip + 3");
    assert!(
        verify_mm_vault_call(&decoded.spend.pages[0], &cur_opening, tip + 2, &auth_bundle).is_err(),
        "period-reset proof must NOT verify at tip + 2"
    );
    assert!(
        verify_mm_vault_call(&decoded.spend.pages[0], &cur_opening, tip + 4, &auth_bundle).is_err(),
        "period-reset proof must NOT verify at tip + 4"
    );

    // Persisted vault state & pending_tx are 100% consistent.
    assert_eq!(st.accounting.last_noid_tip, tip + 2);
    let pending = st.pending_tx.as_ref().unwrap();
    assert_eq!(pending.call_height, tip + 3);
    assert_eq!(pending.effective_last_valid_height(&st), tip + 3);

    // Confirm at call_height = tip + 3 and finalize after 18 blocks -> next_boundary advances!
    let bal_after = 80_000_000 - pending.payout_micronoid - pending.fee_micronoid;
    {
        let mut ns = node_state.lock().unwrap();
        ns.bump_tip_on_block_count_call = None;
        ns.tip = tip + 3;
        ns.clear_object_slots(&st.current_opening_hex);
        ns.set_object_slot(
            pending.expected_successor_opening_hex.as_deref().unwrap(),
            pending.expected_successor_root.as_deref().unwrap(),
            pending.expected_successor_slot.unwrap(),
            bal_after,
            502,
        );
        ns.confirm_tx(&pending.txid, tip + 3, None);
    }
    let obs = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(
        obs.reconciled_action.as_deref(),
        Some("observed_fund_htlc_awaiting_finality")
    );
    node_state.lock().unwrap().tip = tip + 3 + NOID_FINALITY_DEPTH;
    let fin = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
    assert_eq!(fin.reconciled_action.as_deref(), Some("confirmed_fund_htlc"));
    assert_eq!(fin.next_boundary_height, (tip + 3) + PERIOD_BLOCKS);
}

#[test]
fn period_reset_preprove_aborts_before_persist_on_two_block_jump_timeout_and_epoch_boundary() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("preprove-abort.mm-vault.json");
    let spending_key = test_wallet_key(0xe5);
    let recovery_key = test_wallet_key(0xe6);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xe7));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "preprove-abort",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let tip = START_HEIGHT + PERIOD_BLOCKS + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        82,
        80_000_000,
        510,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "preprove-abort.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip,
        0xe8,
    );

    // 1a. Two blocks land during proving (`post_prove_tip = tip + 2 == call_height - 1` on poll #1,
    //     so boundary age is unknown): must abort cleanly BEFORE persisting pending_tx or submitting!
    {
        let mut ns = node_state.lock().unwrap();
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(3);
        ns.bump_tip_delta = 2;
    }
    let stale_boundary_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(10),
            max_wait: Duration::from_secs(5),
        }),
    )
    .unwrap_err();
    assert!(!stale_boundary_err.persisted_pending);
    assert!(
        stale_boundary_err.message.contains("already reached period-reset boundary during proving")
            && stale_boundary_err.message.contains("aborted before persisting pending_tx"),
        "{}",
        stale_boundary_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(node_state.lock().unwrap().submitted_intents.is_empty());

    // 1b. Three blocks land during proving (`post_prove_tip = tip + 3`, so `next_block = tip + 4 > call_height = tip + 3`):
    //     must abort cleanly BEFORE persisting pending_tx or submitting!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = tip;
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = Some(3);
        ns.bump_tip_delta = 3;
    }
    let jump_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(10),
            max_wait: Duration::from_secs(5),
        }),
    )
    .unwrap_err();
    assert!(!jump_err.persisted_pending);
    assert!(
        jump_err.message.contains("advanced past period-reset pre-prove target")
            && jump_err.message.contains("aborted before persisting dead pending_tx"),
        "{}",
        jump_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(node_state.lock().unwrap().submitted_intents.is_empty());

    // 2. Bounded tip-wait timeout when tip never advances:
    //    must abort cleanly BEFORE persisting pending_tx or submitting!
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = tip;
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = None;
    }
    let timeout_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(10),
            max_wait: Duration::from_millis(60),
        }),
    )
    .unwrap_err();
    assert!(!timeout_err.persisted_pending);
    assert!(
        timeout_err.message.contains("timed out")
            && timeout_err.message.contains("aborted before persisting pending_tx"),
        "{}",
        timeout_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(node_state.lock().unwrap().submitted_intents.is_empty());

    // 3. Epoch-boundary block guard: when tip = 144 * k - 1 (301_103, since 301_104 = 2091 * 144),
    //    call_height = 301_106 requires epoch anchor at height 301_104 > tip (not mined yet):
    //    must refuse fail-closed BEFORE proving, persisting, or submitting!
    let epoch_edge_tip = 2091 * params::B_EPOCH - 1;
    assert_eq!(params::epoch_anchor_height_for_child(epoch_edge_tip + 3), epoch_edge_tip + 1);
    {
        let mut ns = node_state.lock().unwrap();
        ns.tip = epoch_edge_tip;
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = None;
    }
    let (bundle_edge_path, _) = write_alice_bundle_at(
        dir.path(),
        "preprove-edge.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        epoch_edge_tip,
        0xe9,
    );
    let edge_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_edge_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(10),
            max_wait: Duration::from_secs(5),
        }),
    )
    .unwrap_err();
    assert!(!edge_err.persisted_pending);
    assert!(
        edge_err.message.contains("epoch anchor for call_height")
            && edge_err.message.contains("not mined yet"),
        "{}",
        edge_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(node_state.lock().unwrap().submitted_intents.is_empty());
}

#[test]
fn non_period_reset_uses_tip_plus_one_with_zero_wait_even_when_preprove_enabled() {
    let dir = TempDir::new().unwrap();
    let vault_path = dir.path().join("in-period-no-wait.mm-vault.json");
    let spending_key = test_wallet_key(0xeb);
    let recovery_key = test_wallet_key(0xec);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xed));

    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "in-period-0",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    // tip + 1 = 300_011 < next_boundary_height (301_000): normal in-period spend.
    let tip = START_HEIGHT + 10;
    let node_state = Arc::new(Mutex::new(MockNodeState::new(tip)));
    node_state.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        83,
        80_000_000,
        520,
    );
    let rpc = make_rpc(Arc::clone(&node_state));
    let submitter = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &submitter)];
    sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "in-period.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip,
        0xee,
    );

    // Static tip that never advances + default 90s preprove config: MUST NOT wait at all!
    {
        let mut ns = node_state.lock().unwrap();
        ns.block_count_calls = 0;
        ns.bump_tip_on_block_count_call = None;
    }
    let rep = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc,
        None,
        &nodes,
        Some(PeriodResetPreproveConfig::default()),
    )
    .expect("in-period spend must succeed immediately with zero wait");

    assert!(rep.ok);
    assert_eq!(rep.status.as_deref(), Some("submitted"));
    assert_eq!(rep.call_height, tip + 1);
    assert!(
        !rep.warnings.iter().any(|w| w.contains("period-reset pre-prove")),
        "{:?}",
        rep.warnings
    );

    let ns = node_state.lock().unwrap();
    // Exactly 3 blockCount calls: 2 in read_height_and_anchor + 1 single post-prove check (zero wait polls).
    assert_eq!(ns.block_count_calls, 3);
    assert_eq!(ns.submitted_intents.len(), 1);
    let st = MmVaultState::load(&vault_path).unwrap();
    assert_eq!(st.accounting.last_noid_tip, tip);
    assert_eq!(st.pending_tx.as_ref().unwrap().call_height, tip + 1);
}

#[test]
fn v080_m1_post_recover_remaining_utxo_drop_to_zero_or_dust_closes_cleanly() {
    let dir = TempDir::new().unwrap();
    let spending_key = test_wallet_key(0xf5);
    let recovery_key = test_wallet_key(0xf6);

    // Helper: create a vault with two spendable UTXOs (50M + 2M) + optional 500 dust, finalize Recover #1
    // so history contains Recover with closed == false, then drop slot 41 and verify sync closes cleanly.
    for (label, leave_dust) in [("m1-zero", false), ("m1-dust", true)] {
        let vault_path = dir.path().join(format!("{label}.mm-vault.json"));
        let created = create_vault(&default_create_req(
            vault_path.clone(),
            label,
            &spending_key.address(),
            &recovery_key.address(),
        ))
        .unwrap();

        let ns = Arc::new(Mutex::new(MockNodeState::new(RECOVER_AT)));
        {
            let mut s = ns.lock().unwrap();
            s.set_object_slot(&created.initial_opening_hex, &created.root_address, 40, 50_000_000, 1);
            s.add_object_slot(&created.initial_opening_hex, &created.root_address, 41, 2_000_000, 2);
            if leave_dust {
                s.add_object_slot(&created.initial_opening_hex, &created.root_address, 42, 500, 3);
            }
        }
        let rpc = make_rpc(Arc::clone(&ns));
        let sub = RpcSubmitter(&rpc);
        let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &sub)];
        sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();

        let rec = recover_vault(
            &RecoverVaultRequest {
                vault_path: vault_path.clone(),
                retry_pending: false,
                dry_run: false,
                lock_timeout: Duration::from_secs(5),
            },
            Some(&recovery_key),
            &rpc,
            &nodes,
        )
        .unwrap();
        {
            let mut s = ns.lock().unwrap();
            s.tip = RECOVER_AT + 2;
            s.set_object_slot(&created.initial_opening_hex, &created.root_address, 41, 2_000_000, 2);
            if leave_dust {
                s.add_object_slot(&created.initial_opening_hex, &created.root_address, 42, 500, 3);
            }
            s.confirm_tx(&rec.txid, RECOVER_AT + 2, None);
        }
        sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        ns.lock().unwrap().tip = RECOVER_AT + 2 + NOID_FINALITY_DEPTH;
        let after_rec = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5)).unwrap();
        assert_eq!(
            after_rec.reconciled_action.as_deref(),
            Some("confirmed_recover_remaining_spendable")
        );
        assert!(!after_rec.closed);
        assert_eq!(after_rec.balance_micronoid, 2_000_000);

        // Now slot 41 disappears externally (leaving either 0 UTXOs or only 500 μNOID dust <= MIN_CLOSE_FEE).
        {
            let mut s = ns.lock().unwrap();
            s.tip += 1;
            if leave_dust {
                s.set_object_slot(&created.initial_opening_hex, &created.root_address, 42, 500, 3);
            } else {
                s.clear_object_slots(&created.initial_opening_hex);
            }
        }

        // Read-only status/sync AND write sync must both succeed and close cleanly instead of failing validate()!
        let ro = sync_vault(&vault_path, &rpc, false, Duration::from_secs(5))
            .unwrap_or_else(|e| panic!("{label} read-only sync bricked: {e}"));
        assert!(ro.closed, "{label} read-only sync must report closed");
        assert_eq!(ro.balance_micronoid, 0);

        let wr = sync_vault(&vault_path, &rpc, true, Duration::from_secs(5))
            .unwrap_or_else(|e| panic!("{label} write sync bricked: {e}"));
        assert!(wr.closed, "{label} write sync must close cleanly");
        assert_eq!(wr.balance_micronoid, 0);
        assert_eq!(wr.current_slot, None);
        assert_eq!(
            wr.reconciled_action.as_deref(),
            Some(if leave_dust {
                "closed_post_recover_dust_only"
            } else {
                "closed_post_recover_no_utxo"
            })
        );

        let persisted = MmVaultState::load(&vault_path).unwrap();
        assert!(persisted.closed);
        assert_eq!(persisted.current_balance_micronoid, 0);
        assert_eq!(persisted.accounting.vault_balance_micronoid, 0);
        assert_eq!(persisted.current_slot, None);
        persisted.validate().unwrap();
    }
}

#[test]
fn v080_m2_post_wait_and_post_prove_f5_divergence_aborts_before_persisting_pending_tx() {
    let dir = TempDir::new().unwrap();
    let spending_key = test_wallet_key(0xf7);
    let recovery_key = test_wallet_key(0xf8);
    let bob_addr = htlc_harness::addr(htlc_harness::seq_bytes(0xf9));

    // --- Part A: Period-reset pre-prove wait loop ---
    let vault_path = dir.path().join("m2-preprove.mm-vault.json");
    let created = create_vault(&default_create_req(
        vault_path.clone(),
        "m2-preprove",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();

    let tip = START_HEIGHT + PERIOD_BLOCKS + 10;
    let ns1 = Arc::new(Mutex::new(MockNodeState::new(tip)));
    ns1.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        90,
        80_000_000,
        600,
    );
    let ns2 = Arc::new(Mutex::new(MockNodeState::new(tip)));
    ns2.lock().unwrap().set_object_slot(
        &created.initial_opening_hex,
        &created.root_address,
        90,
        80_000_000,
        600,
    );
    let rpc1 = make_rpc(Arc::clone(&ns1));
    let rpc2 = make_rpc(Arc::clone(&ns2));
    let sub = RpcSubmitter(&rpc1);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &sub)];
    sync_vault(&vault_path, &rpc1, true, Duration::from_secs(5)).unwrap();

    let (bundle_path, _) = write_alice_bundle_at(
        dir.path(),
        "m2-preprove.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip,
        0xfa,
    );

    // Case A1: Primary advances to `tip + 2` (call_height - 1) on a minority fork whose hash at `tip + 2`
    // disagrees with secondary `rpc2`. Pre-prove F5 at `tip` succeeds; post-wait F5 MUST fail closed!
    {
        let mut s1 = ns1.lock().unwrap();
        s1.tip = tip;
        s1.block_count_calls = 0;
        // Calls 1 & 2 = read_height_and_anchor, call 3 = pre-boundary poll, call 4 = advances to tip + 2
        s1.bump_tip_on_block_count_call = Some(4);
        s1.bump_tip_delta = 2;
        s1.block_hashes.insert(tip + 2, hex::encode([0x11_u8; 32]));
    }
    {
        let mut s2 = ns2.lock().unwrap();
        s2.tip = tip;
        s2.block_count_calls = 0;
        // Call 1 = pre-prove F5 at tip (agrees), call 2 = post-wait F5 at tip + 2 (divergent hash!)
        s2.bump_tip_on_block_count_call = Some(2);
        s2.bump_tip_delta = 2;
        s2.block_hashes.insert(tip + 2, hex::encode([0x22_u8; 32]));
    }
    let fork_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc1,
        Some(&rpc2),
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(5),
            max_wait: Duration::from_secs(5),
        }),
    )
    .unwrap_err();
    assert!(!fork_err.persisted_pending, "must abort before persisting pending_tx");
    assert!(
        fork_err.message.contains("post-wait") && fork_err.message.contains("aborted before persisting pending_tx"),
        "unexpected error: {}",
        fork_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(ns1.lock().unwrap().submitted_intents.is_empty());

    // Case A2: Secondary `rpc2` advances to `tip + 3` so `tip2 + 1 > call_height (tip + 3)`
    // (still within skew <= 2 of primary's `tip + 2`). Post-wait F5 MUST reject!
    {
        let mut s1 = ns1.lock().unwrap();
        s1.tip = tip;
        s1.block_count_calls = 0;
        s1.bump_tip_on_block_count_call = Some(4);
        s1.bump_tip_delta = 2;
        s1.block_hashes.clear();
    }
    {
        let mut s2 = ns2.lock().unwrap();
        s2.tip = tip;
        s2.block_count_calls = 0;
        s2.bump_tip_on_block_count_call = Some(2);
        s2.bump_tip_delta = 3; // tip2 = tip + 3 => tip2 + 1 > call_height (tip + 3)
        s2.block_hashes.clear();
    }
    let past_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault_path, &bundle_path, false),
        Some(&spending_key),
        &rpc1,
        Some(&rpc2),
        &nodes,
        Some(PeriodResetPreproveConfig {
            poll_interval: Duration::from_millis(5),
            max_wait: Duration::from_secs(5),
        }),
    )
    .unwrap_err();
    assert!(!past_err.persisted_pending);
    assert!(
        past_err.message.contains("already past period-reset pre-prove call_height")
            && past_err.message.contains("aborted before persisting pending_tx"),
        "unexpected error: {}",
        past_err.message
    );
    assert!(MmVaultState::load(&vault_path).unwrap().pending_tx.is_none());
    assert!(ns1.lock().unwrap().submitted_intents.is_empty());

    // --- Part B: Non-preprove branch post-prove F5 divergence ---
    let vault2_path = dir.path().join("m2-nonpreprove.mm-vault.json");
    let created2 = create_vault(&default_create_req(
        vault2_path.clone(),
        "m2-nonpreprove",
        &spending_key.address(),
        &recovery_key.address(),
    ))
    .unwrap();
    let tip_in = START_HEIGHT + 10;
    let ns3 = Arc::new(Mutex::new(MockNodeState::new(tip_in)));
    ns3.lock().unwrap().set_object_slot(
        &created2.initial_opening_hex,
        &created2.root_address,
        91,
        80_000_000,
        601,
    );
    let ns4 = Arc::new(Mutex::new(MockNodeState::new(tip_in)));
    ns4.lock().unwrap().set_object_slot(
        &created2.initial_opening_hex,
        &created2.root_address,
        91,
        80_000_000,
        601,
    );
    let rpc3 = make_rpc(Arc::clone(&ns3));
    let rpc4 = make_rpc(Arc::clone(&ns4));
    let sub3 = RpcSubmitter(&rpc3);
    let nodes3: [(&str, &dyn IntentSubmitter); 1] = [("mock", &sub3)];
    sync_vault(&vault2_path, &rpc3, true, Duration::from_secs(5)).unwrap();

    let (bundle2_path, _) = write_alice_bundle_at(
        dir.path(),
        "m2-nonpreprove.bundle.json",
        &recovery_key.address(),
        &bob_addr,
        10_000_000,
        tip_in,
        0xfb,
    );

    // Secondary `rpc4` agrees pre-prove (call 1), then skews by +3 blocks post-prove (call 2) -> fail closed!
    {
        let mut s4 = ns4.lock().unwrap();
        s4.block_count_calls = 0;
        s4.bump_tip_on_block_count_call = Some(2);
        s4.bump_tip_delta = 3;
    }
    let non_pre_err = fund_htlc_from_vault_classified_with_preprove(
        &n_wave_fund_req(&vault2_path, &bundle2_path, false),
        Some(&spending_key),
        &rpc3,
        Some(&rpc4),
        &nodes3,
        None,
    )
    .unwrap_err();
    assert!(!non_pre_err.persisted_pending);
    assert!(
        non_pre_err.message.contains("post-prove")
            && non_pre_err.message.contains("tip skew")
            && non_pre_err.message.contains("aborted before persisting pending_tx"),
        "unexpected error: {}",
        non_pre_err.message
    );
    assert!(MmVaultState::load(&vault2_path).unwrap().pending_tx.is_none());
    assert!(ns3.lock().unwrap().submitted_intents.is_empty());
}

fn write_0600_file(path: &Path, bytes: &[u8]) {
    use std::io::Write as _;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    let mut f = opts.open(path).unwrap();
    f.write_all(bytes).unwrap();
    f.sync_all().unwrap();
}

fn write_noid_wallet_key_file(path: &Path, master: &[u8; 32]) {
    let mut raw = Vec::with_capacity(48);
    raw.extend_from_slice(b"noid_plain_key_1");
    raw.extend_from_slice(master);
    write_0600_file(path, &raw);
}

fn write_recover_fixture(
    path: &Path,
    tip: u64,
    opening_hex: &str,
    owner_addr: &str,
    slot: u32,
    balance: u64,
    creation_id: u64,
) {
    let ts = now_unix_secs().saturating_sub(5);
    let best_hash = mock_block_hash_for(tip);
    let fixture = json!({
        "description": "mm-vault recover dry-run fixture",
        "calls": [
            { "method": "paranoid_blockCount", "result": tip },
            { "method": "paranoid_getEpochAnchor", "result": hex::encode([0x42u8; 32]) },
            {
                "method": "paranoid_getContractProtocol",
                "result": {
                    "tip_height": tip,
                    "activation_height": 100_000,
                    "active_at_next_block": true,
                    "runtime_available": true,
                    "next_block_time_seconds": 30,
                    "abi_version": 3,
                    "instructions": 16,
                    "persistent_registers": 2,
                    "classes": [{
                        "class": "standard",
                        "pages": 8,
                        "live_inputs": 64,
                        "contract_calls": 4
                    }]
                }
            },
            { "method": "paranoid_getPeerCount", "result": 8 },
            {
                "method": "paranoid_getNodeStatus",
                "result": {
                    "synced": true,
                    "sync_stage": "synced",
                    "testnet": false,
                    "mining": false,
                    "mining_ready": false,
                    "isolated_mining": false,
                    "p2p_healthy": true,
                    "p2p_connected_peers": 8,
                    "p2p_dispatchable_peers": 8
                }
            },
            {
                "method": "paranoid_getChainInfo",
                "result": {
                    "height": tip,
                    "best_hash": best_hash,
                    "active_slot_count": 100_000,
                    "log_slots": 24
                }
            },
            {
                "method": "paranoid_getBlockHeader",
                "result": {
                    "height": tip,
                    "hash": best_hash,
                    "timestamp": ts
                }
            },
            {
                "method": "paranoid_getObjectStatus",
                "result": {
                    "matches_opening": true,
                    "active_authority": owner_addr,
                    "tip_height": tip,
                    "slot": {
                        "slot_index": slot,
                        "value": balance,
                        "creation_id": creation_id,
                        "owner": owner_addr,
                        "empty": false
                    }
                }
            },
            {
                "method": "paranoid_getObjectInstances",
                "result": {
                    "address": owner_addr,
                    "height": tip,
                    "tip_hash": best_hash,
                    "slots": [{
                        "slot_index": slot,
                        "value": balance,
                        "creation_id": creation_id,
                        "owner": owner_addr,
                        "empty": false
                    }],
                    "next_slot": Value::Null
                }
            },
            {
                "method": "paranoid_estimateFeeDetailed",
                "result": {
                    "fee_micronoid": 5_800,
                    "n_inputs": 1,
                    "n_outputs": 1,
                    "breakdown": { "required_total": 5_800, "relay_floor": 5_800 }
                }
            },
            { "method": "paranoid_getSlotHintsSalted", "result": [900, 901] },
            { "method": "paranoid_getMempoolStats", "result": { "size": 0, "capacity": 4096, "fee_floor": 5_800 } }
        ]
    });
    let _ = opening_hex;
    std::fs::write(path, serde_json::to_vec_pretty(&fixture).unwrap()).unwrap();
}

#[test]
fn m1_load_noid_key_file_validates_format_perms_and_test_vectors() {
    let dir = TempDir::new().unwrap();
    let master = htlc_harness::seq_bytes(0x5a);
    let good = dir.path().join("wallet.key");
    write_noid_wallet_key_file(&good, &master);

    let loaded = load_noid_key_file(&good).unwrap();
    assert_eq!(*loaded.master().bytes(), master);

    // Wrong magic
    let bad_magic = dir.path().join("bad-magic.key");
    let mut bad = Vec::from(&b"wrong_magic_1234"[..]);
    bad.extend_from_slice(&master);
    write_0600_file(&bad_magic, &bad);
    assert!(load_noid_key_file(&bad_magic)
        .unwrap_err()
        .contains("invalid Parano1d wallet.key format"));

    // Wrong length (47 bytes)
    let short = dir.path().join("short.key");
    write_0600_file(&short, &bad[..47]);
    assert!(load_noid_key_file(&short)
        .unwrap_err()
        .contains("invalid Parano1d wallet.key format"));

    // Oversize (> 48 bytes)
    let long = dir.path().join("long.key");
    let mut over = Vec::from(&b"noid_plain_key_1"[..]);
    over.extend_from_slice(&master);
    over.push(0);
    write_0600_file(&long, &over);
    assert!(load_noid_key_file(&long)
        .unwrap_err()
        .contains("exceeds limit"));

    // Public test vector and all-zero refused
    let vec_key = dir.path().join("vec.key");
    write_noid_wallet_key_file(&vec_key, &htlc_harness::seq_bytes(0));
    assert!(load_noid_key_file(&vec_key)
        .unwrap_err()
        .contains("public test vector"));

    let zero_key = dir.path().join("zero.key");
    write_noid_wallet_key_file(&zero_key, &[0u8; 32]);
    assert!(load_noid_key_file(&zero_key)
        .unwrap_err()
        .contains("public test vector"));

    // Permissive mode 0644 refused on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let open_mode = dir.path().join("perm644.key");
        write_noid_wallet_key_file(&open_mode, &master);
        std::fs::set_permissions(&open_mode, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load_noid_key_file(&open_mode)
            .unwrap_err()
            .contains("permissions"));

        let link = dir.path().join("link.key");
        std::os::unix::fs::symlink(&good, &link).unwrap();
        assert!(load_noid_key_file(&link)
            .unwrap_err()
            .contains("symlink"));
    }
}

#[test]
fn m1_match_wallet_matches_noid_key_indices_wallet_files_multi_symlinks_and_no_path_leaks() {
    use swap_cli::swapfile::{KdfParams, Passphrase};

    let dir = TempDir::new().unwrap();
    let vault_dir = TempDir::new().unwrap();
    let scan_dir = TempDir::new().unwrap();

    let spending_key = test_wallet_key(0x21);
    let master_bytes = htlc_harness::seq_bytes(0x73);
    let recov_master = WalletKey::from_secret(Secret::from_bytes(master_bytes));

    // 1. Vault with recovery_key at index 0 -> matches wallet.key at index 0.
    let vault0_path = vault_dir.path().join("v0.mm-vault.json");
    create_vault(&default_create_req(
        vault0_path.clone(),
        "v0",
        &spending_key.address(),
        &recov_master.address_at(0),
    ))
    .unwrap();
    write_noid_wallet_key_file(&scan_dir.path().join("wallet.key"), &master_bytes);

    let rep0 = match_vault_wallets(&MatchWalletRequest {
        vault_path: vault0_path.clone(),
        dir: scan_dir.path().to_path_buf(),
        max_index: 20,
    })
    .unwrap();
    assert!(rep0.ok);
    assert!(rep0.unique);
    assert_eq!(rep0.recovery_address, recov_master.address_at(0).to_bech32());
    assert_eq!(rep0.matches.len(), 1);
    assert_eq!(rep0.matches[0].kind, "noid-key");
    assert_eq!(rep0.matches[0].filename, "wallet.key");
    assert_eq!(rep0.matches[0].index, Some(0));

    // 2. Non-zero active_index in wallet.meta (index 5) -> matches index 5.
    let vault5_path = vault_dir.path().join("v5.mm-vault.json");
    create_vault(&default_create_req(
        vault5_path.clone(),
        "v5",
        &spending_key.address(),
        &recov_master.address_at(5),
    ))
    .unwrap();
    std::fs::write(
        scan_dir.path().join("wallet.meta"),
        serde_json::to_vec(&json!({ "active_index": 5, "next_index": 6 })).unwrap(),
    )
    .unwrap();

    let rep5 = match_vault_wallets(&MatchWalletRequest {
        vault_path: vault5_path.clone(),
        dir: scan_dir.path().to_path_buf(),
        max_index: 20,
    })
    .unwrap();
    assert!(rep5.unique);
    assert_eq!(rep5.matches.len(), 1);
    assert_eq!(rep5.matches[0].kind, "noid-key");
    assert_eq!(rep5.matches[0].filename, "wallet.key");
    assert_eq!(rep5.matches[0].index, Some(5));

    // Even with --max-index 2, wallet.meta active_index=5 (<= 100_000) is always checked directly and matches.
    let rep_active_direct = match_vault_wallets(&MatchWalletRequest {
        vault_path: vault5_path.clone(),
        dir: scan_dir.path().to_path_buf(),
        max_index: 2,
    })
    .unwrap();
    assert!(rep_active_direct.unique);
    assert_eq!(rep_active_direct.matches.len(), 1);
    assert_eq!(rep_active_direct.matches[0].index, Some(5));

    // Without active_index pointing to 5, --max-index 2 does NOT scan past index 2.
    std::fs::write(
        scan_dir.path().join("wallet.meta"),
        r#"{"active_index": 0, "next_index": 6}"#,
    )
    .unwrap();
    let rep_capped = match_vault_wallets(&MatchWalletRequest {
        vault_path: vault5_path.clone(),
        dir: scan_dir.path().to_path_buf(),
        max_index: 2,
    })
    .unwrap();
    assert!(!rep_capped.unique);
    assert!(rep_capped.matches.is_empty());
    assert!(!rep_capped.warnings.is_empty());

    // 3. Encrypted .wallet WalletFile matches with index: null; combined with wallet.key gives unique: false.
    let derived5_wallet = WalletKey::from_secret(Secret::from_bytes(*recov_master.spend_secret_at(5)));
    // Wait: WalletFile::open checks key.address() == Addr(Derive(m, 0)); for encrypted WalletFile match,
    // use a WalletKey whose index 0 equals vault0 recovery_address.
    let _ = derived5_wallet;
    let pass = Passphrase::new("correct horse battery staple");
    let wf0 = WalletFile::create(&recov_master, &pass, &KdfParams::fast_for_tests()).unwrap();
    wf0.save_new(&scan_dir.path().join("cold-backup.wallet")).unwrap();

    // Another unrelated .json WalletFile should not match.
    let other_key = test_wallet_key(0x88);
    let wf_other = WalletFile::create(&other_key, &pass, &KdfParams::fast_for_tests()).unwrap();
    wf_other.save_new(&scan_dir.path().join("unrelated.json")).unwrap();

    let rep_multi = match_vault_wallets(&MatchWalletRequest {
        vault_path: vault0_path.clone(),
        dir: scan_dir.path().to_path_buf(),
        max_index: 20,
    })
    .unwrap();
    assert!(rep_multi.ok);
    assert!(!rep_multi.unique);
    assert_eq!(rep_multi.matches.len(), 2);
    assert_eq!(rep_multi.matches[0].kind, "noid-key");
    assert_eq!(rep_multi.matches[0].filename, "wallet.key");
    assert_eq!(rep_multi.matches[0].index, Some(0));
    assert_eq!(rep_multi.matches[1].kind, "wallet-file");
    assert_eq!(rep_multi.matches[1].filename, "cold-backup.wallet");
    assert_eq!(rep_multi.matches[1].index, None);

    // Symlinked .wallet and symlinked wallet.key / directory are refused/skipped without leaking OS paths!
    #[cfg(unix)]
    {
        let evil_link = scan_dir.path().join("symlink.wallet");
        std::os::unix::fs::symlink(scan_dir.path().join("cold-backup.wallet"), &evil_link).unwrap();

        let rep_sym = match_vault_wallets(&MatchWalletRequest {
            vault_path: vault0_path.clone(),
            dir: scan_dir.path().to_path_buf(),
            max_index: 20,
        })
        .unwrap();
        assert_eq!(rep_sym.matches.len(), 2, "symlink.wallet must not match");
        assert!(rep_sym
            .warnings
            .iter()
            .any(|w| w.contains("symlink.wallet") && w.contains("symlink")));

        let sym_dir = dir.path().join("sym-scan-dir");
        std::os::unix::fs::symlink(scan_dir.path(), &sym_dir).unwrap();
        let err_dir = match_vault_wallets(&MatchWalletRequest {
            vault_path: vault0_path.clone(),
            dir: sym_dir,
            max_index: 20,
        })
        .unwrap_err();
        assert!(err_dir.contains("symlink"));

        // Subdirectory with symlinked wallet.key alone -> skips wallet.key, matches nothing.
        let key_sym_dir = TempDir::new().unwrap();
        std::os::unix::fs::symlink(scan_dir.path().join("wallet.key"), key_sym_dir.path().join("wallet.key"))
            .unwrap();
        let rep_key_sym = match_vault_wallets(&MatchWalletRequest {
            vault_path: vault0_path.clone(),
            dir: key_sym_dir.path().to_path_buf(),
            max_index: 20,
        })
        .unwrap();
        assert!(rep_key_sym.matches.is_empty());
        assert!(rep_key_sym
            .warnings
            .iter()
            .any(|w| w.contains("wallet.key") && w.contains("symlink")));
    }

    // Verify full paths and secret bytes never appear in serialized MatchWalletReport or CLI JSON output!
    let json_text = serde_json::to_string_pretty(&rep_multi).unwrap();
    assert!(!json_text.contains(scan_dir.path().to_str().unwrap()));
    assert!(!json_text.contains(vault_dir.path().to_str().unwrap()));
    assert!(!json_text.contains(&hex::encode(master_bytes)));
    assert!(json_text.contains("\"index\": null"));

    // End-to-end CLI invocation of `swap-cli mm-vault match-wallet --json`
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_swap-cli"))
        .args([
            "mm-vault",
            "match-wallet",
            "--vault",
            vault0_path.to_str().unwrap(),
            "--dir",
            scan_dir.path().to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("spawn swap-cli match-wallet");
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["unique"], false);
    assert_eq!(parsed["matches"].as_array().unwrap().len(), 2);
    assert!(!stdout.contains(scan_dir.path().to_str().unwrap()));
    assert!(!stdout.contains(&hex::encode(master_bytes)));
}

#[test]
fn m1_recover_supports_key_file_and_secret_stdin_with_non_zero_indices_and_strict_rejections() {
    use std::io::Write as _;
    use std::process::{Command, Stdio};

    let dir = TempDir::new().unwrap();
    let spending_key = test_wallet_key(0x21);
    let master0_bytes = htlc_harness::seq_bytes(0x61);
    let master0 = WalletKey::from_secret(Secret::from_bytes(master0_bytes));
    let master3_bytes = htlc_harness::seq_bytes(0x62);
    let master3 = WalletKey::from_secret(Secret::from_bytes(master3_bytes));
    let wrong_bytes = htlc_harness::seq_bytes(0x63);

    let key0_path = dir.path().join("recov0.key");
    write_noid_wallet_key_file(&key0_path, &master0_bytes);
    let key3_path = dir.path().join("recov3.key");
    write_noid_wallet_key_file(&key3_path, &master3_bytes);
    let wrong_key_path = dir.path().join("wrong.key");
    write_noid_wallet_key_file(&wrong_key_path, &wrong_bytes);

    let pass_file = dir.path().join("pass.txt");
    write_0600_file(&pass_file, b"unused-passphrase\n");

    let bin = env!("CARGO_BIN_EXE_swap-cli");

    // Helper to create a funded vault at RECOVER_AT + 1 with matching fixture.
    let setup_vault = |name: &str, recov_addr: &Address| -> (PathBuf, PathBuf) {
        let vp = dir.path().join(format!("{name}.mm-vault.json"));
        let created = create_vault(&default_create_req(
            vp.clone(),
            name,
            &spending_key.address(),
            recov_addr,
        ))
        .unwrap();
        let mut st = MmVaultState::load(&vp).unwrap();
        st.current_slot = Some(77);
        st.current_creation_id = Some(101);
        st.current_balance_micronoid = 50_000_000;
        st.accounting.vault_balance_micronoid = 50_000_000;
        st.accounting.last_noid_tip = RECOVER_AT;
        st.save(&vp).unwrap();
        let fp = dir.path().join(format!("{name}.fixture.json"));
        write_recover_fixture(
            &fp,
            RECOVER_AT + 1,
            &created.initial_opening_hex,
            &created.root_address,
            77,
            50_000_000,
            101,
        );
        (vp, fp)
    };

    let (v0_path, f0_path) = setup_vault("recov-idx0", &master0.address_at(0));
    let (v3_path, f3_path) = setup_vault("recov-idx3", &master3.address_at(3));

    // 1. CLI --recovery-key-file succeeds at index 0 (dry-run via fixture).
    let args0: Vec<String> = [
        "recover",
        "--vault",
        v0_path.to_str().unwrap(),
        "--recovery-key-file",
        key0_path.to_str().unwrap(),
        "--noid-fixture",
        f0_path.to_str().unwrap(),
        "--dry-run",
        "--json",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    run_mm_vault_cmd(&args0).expect("recover with --recovery-key-file index 0");

    // 2. CLI --recovery-key-file succeeds at non-zero index 3 (both with --recovery-index 3 and scan).
    let args3_hint: Vec<String> = [
        "recover",
        "--vault",
        v3_path.to_str().unwrap(),
        "--recovery-key-file",
        key3_path.to_str().unwrap(),
        "--recovery-index",
        "3",
        "--noid-fixture",
        f3_path.to_str().unwrap(),
        "--dry-run",
        "--json",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    run_mm_vault_cmd(&args3_hint).expect("recover with --recovery-key-file --recovery-index 3");

    let args3_scan: Vec<String> = [
        "recover",
        "--vault",
        v3_path.to_str().unwrap(),
        "--recovery-key-file",
        key3_path.to_str().unwrap(),
        "--noid-fixture",
        f3_path.to_str().unwrap(),
        "--dry-run",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    run_mm_vault_cmd(&args3_scan).expect("recover with --recovery-key-file scanning index 3");

    // 3. Direct recover_vault_checked with non-zero RecoveryAuthority submits & verifies live proof!
    let ns = Arc::new(Mutex::new(MockNodeState::new(RECOVER_AT + 1)));
    let st3 = MmVaultState::load(&v3_path).unwrap();
    ns.lock().unwrap().set_object_slot(
        &st3.current_opening_hex,
        &st3.current_root_address,
        77,
        50_000_000,
        101,
    );
    let rpc = make_rpc(Arc::clone(&ns));
    let sub = RpcSubmitter(&rpc);
    let nodes: [(&str, &dyn IntentSubmitter); 1] = [("mock", &sub)];
    let (auth3, idx3) = RecoveryAuthority::from_master_matching(
        &master3,
        &master3.address_at(3),
        Some(3),
        20,
    )
    .unwrap();
    assert_eq!(idx3, 3);
    let live_rep = recover_vault_checked(
        &RecoverVaultRequest {
            vault_path: v3_path.clone(),
            retry_pending: false,
            dry_run: false,
            lock_timeout: Duration::from_secs(5),
        },
        Some(&auth3),
        &rpc,
        None,
        &PreflightOptions::default(),
        &nodes,
    )
    .expect("live recover_vault_checked at non-zero index 3");
    assert!(live_rep.ok);
    assert_eq!(live_rep.recovery_recipient, master3.address_at(3).to_bech32());
    assert_eq!(live_rep.submit.as_ref().unwrap().verdict, "sent");

    // Reset v3_path without pending_tx for CLI --recovery-secret-stdin tests below.
    let (v3_cli_path, f3_cli_path) = setup_vault("recov-stdin-idx3", &master3.address_at(3));

    // 4. Subprocess --recovery-secret-stdin succeeds at index 0 AND non-zero index 3 with whitespace padding!
    let run_stdin = |args: &[&str], stdin_bytes: &[u8]| -> std::process::Output {
        let mut child = Command::new(bin)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn swap-cli");
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(stdin_bytes)
            .unwrap();
        child.wait_with_output().unwrap()
    };

    let hex0 = hex::encode(master0_bytes);
    let out0 = run_stdin(
        &[
            "mm-vault",
            "recover",
            "--vault",
            v0_path.to_str().unwrap(),
            "--recovery-secret-stdin",
            "--noid-fixture",
            f0_path.to_str().unwrap(),
            "--dry-run",
            "--json",
        ],
        hex0.as_bytes(),
    );
    assert!(
        out0.status.success(),
        "stdin index 0 failed: {}",
        String::from_utf8_lossy(&out0.stderr)
    );
    let rep0_json: Value = serde_json::from_slice(&out0.stdout).unwrap();
    assert_eq!(rep0_json["ok"], true);
    assert_eq!(
        rep0_json["recovery_recipient"],
        master0.address_at(0).to_bech32()
    );
    assert!(!String::from_utf8_lossy(&out0.stdout).contains(&hex0));

    // Whitespace-padded 64-hex for index 3 (leading/trailing spaces, tabs, internal newline).
    let hex3 = hex::encode(master3_bytes);
    let padded_hex3 = format!("  \t{} \n  {} \r\n", &hex3[..32], &hex3[32..]);
    let out3 = run_stdin(
        &[
            "mm-vault",
            "recover",
            "--vault",
            v3_cli_path.to_str().unwrap(),
            "--recovery-secret-stdin",
            "--noid-fixture",
            f3_cli_path.to_str().unwrap(),
            "--dry-run",
            "--json",
        ],
        padded_hex3.as_bytes(),
    );
    assert!(
        out3.status.success(),
        "stdin index 3 failed: {}",
        String::from_utf8_lossy(&out3.stderr)
    );
    let rep3_json: Value = serde_json::from_slice(&out3.stdout).unwrap();
    assert_eq!(rep3_json["ok"], true);
    assert_eq!(
        rep3_json["recovery_recipient"],
        master3.address_at(3).to_bech32()
    );
    assert!(!String::from_utf8_lossy(&out3.stdout).contains(&hex3));

    // 5. Rejections:
    // 5a. Wrong key file & wrong stdin secret
    let wrong_key_err = run_mm_vault_cmd(&[
        "recover".into(),
        "--vault".into(),
        v0_path.to_str().unwrap().into(),
        "--recovery-key-file".into(),
        wrong_key_path.to_str().unwrap().into(),
        "--noid-fixture".into(),
        f0_path.to_str().unwrap().into(),
        "--dry-run".into(),
    ])
    .unwrap_err();
    assert!(
        wrong_key_err.contains("does not derive"),
        "{wrong_key_err}"
    );

    let wrong_hex = hex::encode(wrong_bytes);
    let out_wrong_stdin = run_stdin(
        &[
            "mm-vault",
            "recover",
            "--vault",
            v0_path.to_str().unwrap(),
            "--recovery-secret-stdin",
            "--noid-fixture",
            f0_path.to_str().unwrap(),
            "--dry-run",
        ],
        wrong_hex.as_bytes(),
    );
    assert!(!out_wrong_stdin.status.success());
    let wrong_stderr = String::from_utf8_lossy(&out_wrong_stdin.stderr);
    assert!(wrong_stderr.contains("does not derive"), "{wrong_stderr}");
    assert!(!wrong_stderr.contains(&wrong_hex));

    // 5b. Reject --recovery-secret-stdin combined with --recovery-wallet (and --passphrase-*)
    let wallet_dummy = dir.path().join("dummy.wallet");
    let conflict_err = run_mm_vault_cmd(&[
        "recover".into(),
        "--vault".into(),
        v0_path.to_str().unwrap().into(),
        "--recovery-secret-stdin".into(),
        "--recovery-wallet".into(),
        wallet_dummy.to_str().unwrap().into(),
    ])
    .unwrap_err();
    assert!(conflict_err.contains("at most one"), "{conflict_err}");

    let pass_conflict_key = run_mm_vault_cmd(&[
        "recover".into(),
        "--vault".into(),
        v0_path.to_str().unwrap().into(),
        "--recovery-key-file".into(),
        key0_path.to_str().unwrap().into(),
        "--passphrase-file".into(),
        pass_file.to_str().unwrap().into(),
    ])
    .unwrap_err();
    assert!(
        pass_conflict_key.contains("cannot be used with"),
        "{pass_conflict_key}"
    );

    let pass_conflict_stdin = run_mm_vault_cmd(&[
        "recover".into(),
        "--vault".into(),
        v0_path.to_str().unwrap().into(),
        "--recovery-secret-stdin".into(),
        "--passphrase-stdin".into(),
    ])
    .unwrap_err();
    assert!(
        pass_conflict_stdin.contains("cannot be used with"),
        "{pass_conflict_stdin}"
    );

    // 5c. Reject secret flags on argv (--recovery-key-hex, --master-secret, --seed, --seed-phrase, --mnemonic)
    for flag in [
        "--recovery-key-hex",
        "--master-secret",
        "--seed",
        "--seed-phrase",
        "--mnemonic",
    ] {
        let sentinel = "TOPSECRET_ARGV_VALUE_999";
        let err_sep = run_mm_vault_cmd(&[
            "recover".into(),
            "--vault".into(),
            v0_path.to_str().unwrap().into(),
            flag.into(),
            sentinel.into(),
        ])
        .unwrap_err();
        assert!(err_sep.contains("never accepted on the command line"), "{flag}: {err_sep}");
        assert!(!err_sep.contains(sentinel));

        let err_eq = run_mm_vault_cmd(&[
            "recover".into(),
            "--vault".into(),
            v0_path.to_str().unwrap().into(),
            format!("{flag}={sentinel}"),
        ])
        .unwrap_err();
        assert!(err_eq.contains("never accepted on the command line"), "{flag}=: {err_eq}");
        assert!(!err_eq.contains(sentinel));
    }

    // 5d. Reject public test vector & all-zero on --recovery-secret-stdin
    let pub_vec_hex = hex::encode(htlc_harness::seq_bytes(0));
    let out_pub_vec = run_stdin(
        &[
            "mm-vault",
            "recover",
            "--vault",
            v0_path.to_str().unwrap(),
            "--recovery-secret-stdin",
            "--noid-fixture",
            f0_path.to_str().unwrap(),
            "--dry-run",
        ],
        pub_vec_hex.as_bytes(),
    );
    assert!(!out_pub_vec.status.success());
    let pub_vec_err = String::from_utf8_lossy(&out_pub_vec.stderr);
    assert!(pub_vec_err.contains("public test vector"), "{pub_vec_err}");

    let all_zero_hex = "00".repeat(32);
    let out_zero = run_stdin(
        &[
            "mm-vault",
            "recover",
            "--vault",
            v0_path.to_str().unwrap(),
            "--recovery-secret-stdin",
            "--noid-fixture",
            f0_path.to_str().unwrap(),
            "--dry-run",
        ],
        all_zero_hex.as_bytes(),
    );
    assert!(!out_zero.status.success());
    let zero_err = String::from_utf8_lossy(&out_zero.stderr);
    assert!(zero_err.contains("public test vector"), "{zero_err}");
}
