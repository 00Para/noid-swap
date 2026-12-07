//! Phase 2 Track 2A: Ethereum ERC-20 (USDT + USDC) atomic swap support in `swap-cli`.
//!
//! Covers:
//! - Allowlist, per-swap caps (`2,500` mainnet / `25` Sepolia & rehearsal), code-hash pinning, and `LockKind::Poseidon`-only enforcement
//! - Zero-wire-diff native ETH serialization across `SwapPublic`, `Action::LockEth`, `EthLock`, `WordLock`, `LockSummary`, `status`, and `tick`
//! - 156-byte `compute_lock_id_for` packed preimage vs 136-byte native ETH preimage
//! - `EthWatcher` ERC-20 observation: 128-byte `Locked`, 288-byte 9-word `getLock`, `eth_getCode(token)` non-empty check, `Claimed`/`Refunded`,
//!   fake-token spam log filtering (never pollutes `ignored_logs`), and T9 token-agnostic `locked_by_own_sender`
//! - Engine invariants: full ERC-20 Alice/Bob flow, `PendingIntent.params` + `reuse_pending`, `expected_lock_id`, `eth_nodes_agree` token mismatch
//!   rejection, T9 cross-token reuse blocker, and `abort_eth_blocker` ERC-20 lock ID detection
//! - `SwapFile::with_eth_key` and `SwapFile::load` rejecting `payout == eth.token`
//! - CLI `new-alice`, `new-bob`, `status`, and `tick` ERC-20 flows + refusal matrix
//! - Audit Fix Track F2 regressions (A2-#1 `poseidon_prelock_blocker` second ETH node validation,
//!   A2-#3 `abort_eth_blocker` chain_id/code_hash verification on primary & second ETH nodes,
//!   A2-#4 CLI refusal of `--eth-amount-units` without explicit `--eth-asset`)

use std::process::Command;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use swap_cli::engine::{
    cancel_intent_checked, decide, expected_lock_id, tick_apply, Action, IntentStatus, MAX_ETH_HEAD_LAG_S,
    MAX_OBSERVATION_AGE_S,
};
use swap_cli::ethkey::EthKey;
use swap_cli::htlc_harness::{seq_bytes, Cast};
use swap_cli::params::{
    allowed_token_address, code_hash_for_asset, ContractVersion, EthAsset, ProfileName, HTLC_CODE_HASH,
    HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH, LOCAL_USDC, LOCAL_USDT, MAINNET_USDC, MAINNET_USDT,
    SEPOLIA_USDC, SEPOLIA_USDT,
};
use swap_cli::secret::{LockKind, Secret, Variant};
use swap_cli::state::{AlicePhase, BobPhase, LockSummary, Phase};
use swap_cli::swapfile::{
    example_bob_file, example_bob_terms, example_public_erc20, example_public_kind, example_selftest, EthParams,
    KdfParams, Passphrase, SwapFile, SwapFileError, SwapPublic,
};
use swap_cli::watch::eth::{
    compute_lock_id, compute_lock_id_for, keccak256, EthWatcher, LockDiscovery, SELECTOR_NEW_LOCK_ERC20,
    TOPIC_CLAIMED, TOPIC_LOCKED_ERC20, TOPIC_REFUNDED,
};
use swap_cli::watch::producers::{ProducerSummary, SecondCheck};
use swap_cli::watch::{
    EthLock, EthObservation, NoidInstance, NoidInstanceStatus, NoidObservation, RpcError, ScriptedRpc,
    WordLock, WordScan,
};

#[path = "common/home.rs"]
mod home;

const CONTRACT_ADDR: [u8; 20] = [0x99; 20];
const ALICE_ETH: [u8; 20] = [0x3c, 0x44, 0xcd, 0xdd, 0xb6, 0xa9, 0x00, 0xfa, 0x2b, 0x58, 0x5d, 0xd2, 0x99, 0xe0, 0x3d, 0x12, 0xfa, 0x42, 0x93, 0xbc];
const BOB_ETH: [u8; 20] = [0x70, 0x99, 0x79, 0x70, 0xc5, 0x18, 0x12, 0xdc, 0x3a, 0x01, 0x0c, 0x7d, 0x01, 0xb5, 0x0e, 0x0d, 0x17, 0xdc, 0x79, 0xc8];
const STRANGER_ETH: [u8; 20] = [0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff];

fn hex0x(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn pad20(a: &[u8; 20]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}

fn u128_word(v: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

fn u64_word(v: u64) -> [u8; 32] {
    u128_word(u128::from(v))
}

fn bin() -> Command {
    home::isolated_bin()
}

fn run(cmd: &mut Command) -> (bool, String, String) {
    let out = cmd.output().expect("run swap-cli");
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

// =========================================================================
// 1. Allowlist, Caps, Code-Hash Pinning, and SwapPublic / BobTerms Validation
// =========================================================================

#[test]
fn erc20_allowlist_caps_and_swap_public_validation() {
    let cast = Cast::new();
    let s = Secret::from_bytes(seq_bytes(41));

    // Exact code-hash distinctness and selector constants.
    assert_ne!(HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_CODE_HASH);
    assert_ne!(HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH);
    assert_ne!(HTLC_POSEIDON_V2_CODE_HASH, HTLC_CODE_HASH);
    assert_eq!(SELECTOR_NEW_LOCK_ERC20, &keccak256(b"newLock(bytes32,uint256,address,address,uint256)")[..4]);
    assert_eq!(TOPIC_LOCKED_ERC20, keccak256(b"Locked(bytes32,address,address,address,uint256,bytes32,uint256)"));

    let profiles = [
        (ProfileName::Production, 1u64, MAINNET_USDT, MAINNET_USDC, 2_500_000_000u128),
        (ProfileName::Sepolia, 11_155_111u64, SEPOLIA_USDT, SEPOLIA_USDC, 25_000_000u128),
        (ProfileName::Rehearsal, 31_337u64, LOCAL_USDT, LOCAL_USDC, 25_000_000u128),
    ];

    for (profile, chain_id, usdt, usdc, cap) in profiles {
        assert_eq!(allowed_token_address(profile, EthAsset::Eth), None);
        assert_eq!(allowed_token_address(profile, EthAsset::Usdt), Some(usdt));
        assert_eq!(allowed_token_address(profile, EthAsset::Usdc), Some(usdc));

        for (asset, token, wrong_token) in [(EthAsset::Usdt, usdt, usdc), (EthAsset::Usdc, usdc, usdt)] {
            // Exact cap passes.
            let eth = EthParams {
                chain_id,
                contract: if profile.is_mainnet() {
                    swap_cli::params::pinned_htlc_address(profile, asset).expect("mainnet pinned ERC-20 contract")
                } else {
                    CONTRACT_ADDR
                },
                code_hash: None,
                lock_kind: LockKind::Poseidon,
                asset,
                token: Some(token),
                amount_wei: cap,
                alice_receiver: ALICE_ETH,
                bob_sender: BOB_ETH,
            };
            let p = SwapPublic::build_with_options(
                &s,
                Variant::Raw,
                profile,
                ContractVersion::V1,
                &cast.alice,
                &cast.bob,
                10_000_000,
                5_800,
                300_000,
                eth.clone(),
            )
            .expect("exact cap allowlisted ERC-20 must pass");
            assert_eq!(p.params.eth.code_hash, Some(HTLC_POSEIDON_ERC20_CODE_HASH));
            assert_eq!(p.params.eth.asset, asset);
            assert_eq!(p.params.eth.token, Some(token));
            assert_eq!(p.params.eth.amount_units(), cap);
            assert_eq!(p.check(), Ok(()));

            // 1 unit above cap is refused.
            let mut over = eth.clone();
            over.amount_wei = cap + 1;
            let err = SwapPublic::build_with_options(
                &s,
                Variant::Raw,
                profile,
                ContractVersion::V1,
                &cast.alice,
                &cast.bob,
                10_000_000,
                5_800,
                300_000,
                over,
            )
            .unwrap_err();
            assert!(
                matches!(&err, SwapFileError::Invalid(m) if m.contains("cap") && m.contains(&cap.to_string())),
                "{profile}/{asset}: unexpected error {err:?}"
            );

            // Wrong allowlisted token (e.g. USDC for USDT) is refused.
            let mut bad_tok = eth.clone();
            bad_tok.token = Some(wrong_token);
            assert!(
                matches!(
                    SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, bad_tok),
                    Err(SwapFileError::Invalid(m)) if m.contains("allowlisted")
                ),
                "{profile}/{asset}: mismatched token must be refused"
            );

            // Missing token for ERC-20 is refused.
            let mut no_tok = eth.clone();
            no_tok.token = None;
            assert!(SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, no_tok).is_err());

            // LockKind::Sha256 + ERC-20 is refused cleanly.
            let mut sha_erc20 = eth.clone();
            sha_erc20.lock_kind = LockKind::Sha256;
            assert!(
                matches!(
                    SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, sha_erc20),
                    Err(SwapFileError::Invalid(m)) if m.contains("poseidon")
                ),
                "{profile}/{asset}: Sha256 + ERC-20 must be refused"
            );
            assert!(code_hash_for_asset(LockKind::Sha256, asset).is_err());

            // Token colliding with contract / alice_receiver / bob_sender is refused.
            for collision in [0usize, 1, 2] {
                let mut col = eth.clone();
                match collision {
                    0 => col.contract = token,
                    1 => col.alice_receiver = token,
                    _ => col.bob_sender = token,
                }
                assert!(
                    SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, col).is_err(),
                    "token colliding with role address {collision} must be refused"
                );
            }

            // Wrong code_hash (V2 native ETH code hash on ERC-20 bundle) fails check().
            let mut wrong_hash = p.clone();
            wrong_hash.params.eth.code_hash = Some(HTLC_POSEIDON_V2_CODE_HASH);
            assert!(matches!(wrong_hash.check(), Err(SwapFileError::Invalid(m)) if m.contains("HTLCPoseidonERC20")));

            // BobTerms checks eth_asset and eth_token.
            let mut terms = example_bob_terms(&p);
            assert_eq!(p.check_bob_terms(&terms), Ok(()));
            terms.eth_asset = if asset == EthAsset::Usdt { EthAsset::Usdc } else { EthAsset::Usdt };
            assert!(matches!(p.check_bob_terms(&terms), Err(SwapFileError::Invalid(m)) if m.contains("--eth-asset")));
            let mut terms = example_bob_terms(&p);
            terms.eth_token = Some(wrong_token);
            assert!(matches!(p.check_bob_terms(&terms), Err(SwapFileError::Invalid(m)) if m.contains("eth.token")));
            let mut terms = example_bob_terms(&p);
            terms.eth_token = None;
            assert!(matches!(p.check_bob_terms(&terms), Err(SwapFileError::Invalid(m)) if m.contains("eth.token")));
        }

        // Native ETH with Some(token) is refused.
        let mut eth_with_tok = EthParams {
            chain_id,
            contract: if profile.is_mainnet() {
                swap_cli::params::pinned_htlc_address(profile, EthAsset::Eth).expect("mainnet pinned native ETH contract")
            } else {
                CONTRACT_ADDR
            },
            code_hash: None,
            lock_kind: LockKind::Poseidon,
            asset: EthAsset::Eth,
            token: Some(usdt),
            amount_wei: 10u128.pow(16),
            alice_receiver: ALICE_ETH,
            bob_sender: BOB_ETH,
        };
        assert!(SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, eth_with_tok.clone()).is_err());

        // Native ETH with HTLC_POSEIDON_ERC20_CODE_HASH fails check().
        eth_with_tok.token = None;
        let mut eth_pub = SwapPublic::build_with_options(&s, Variant::Raw, profile, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, eth_with_tok).unwrap();
        eth_pub.params.eth.code_hash = Some(HTLC_POSEIDON_ERC20_CODE_HASH);
        assert!(matches!(eth_pub.check(), Err(SwapFileError::Invalid(m)) if m.contains("HTLCPoseidonV2")));
    }

    // Cross-profile token (Sepolia USDT on Production) is refused.
    let cross_eth = EthParams {
        chain_id: 1,
        contract: swap_cli::params::MAINNET_HTLC_POSEIDON_ERC20,
        code_hash: None,
        lock_kind: LockKind::Poseidon,
        asset: EthAsset::Usdt,
        token: Some(SEPOLIA_USDT),
        amount_wei: 10_000_000,
        alice_receiver: ALICE_ETH,
        bob_sender: BOB_ETH,
    };
    assert!(SwapPublic::build_with_options(&s, Variant::Raw, ProfileName::Production, ContractVersion::V1, &cast.alice, &cast.bob, 10_000_000, 5_800, 300_000, cross_eth).is_err());
}

// =========================================================================
// 2. Zero-Wire-Diff Native ETH Serialization vs ERC-20 Serialization
// =========================================================================

#[test]
fn native_eth_wire_serialization_has_zero_diff_while_erc20_emits_asset_and_token() {
    let s = Secret::from_bytes(seq_bytes(42));
    let eth_pub = example_public_kind(&s, Variant::Raw, ProfileName::Production, ContractVersion::V1, LockKind::Poseidon);
    let eth_json = serde_json::to_string(&eth_pub).unwrap();
    assert!(!eth_json.contains("\"asset\""), "native ETH SwapPublic must omit asset: {eth_json}");
    assert!(!eth_json.contains("\"token\""), "native ETH SwapPublic must omit token: {eth_json}");

    let usdt_pub = example_public_erc20(&s, ProfileName::Production, ContractVersion::V1, EthAsset::Usdt);
    let usdt_json = serde_json::to_string(&usdt_pub).unwrap();
    assert!(usdt_json.contains("\"asset\":\"usdt\""), "{usdt_json}");
    assert!(usdt_json.contains(&format!("\"token\":\"{}\"", hex0x(&MAINNET_USDT))), "{usdt_json}");
    assert_ne!(eth_pub.digest(), usdt_pub.digest());
    let usdt_back: SwapPublic = serde_json::from_str(&usdt_json).unwrap();
    assert_eq!(usdt_back, usdt_pub);

    // Action::LockEth: native ETH omits asset & token; ERC-20 includes them.
    let eth_action = Action::LockEth {
        hashlock: eth_pub.hashlock,
        t_reveal: 1_800_000_000,
        receiver: ALICE_ETH,
        amount_wei: 10u128.pow(16),
        asset: EthAsset::Eth,
        token: None,
    };
    let eth_act_json = serde_json::to_string(&eth_action).unwrap();
    assert!(!eth_act_json.contains("\"asset\""), "native ETH LockEth must omit asset: {eth_act_json}");
    assert!(!eth_act_json.contains("\"token\""), "native ETH LockEth must omit token: {eth_act_json}");
    assert_eq!(serde_json::from_str::<Action>(&eth_act_json).unwrap(), eth_action);

    let usdc_action = Action::LockEth {
        hashlock: usdt_pub.hashlock,
        t_reveal: 1_800_000_000,
        receiver: ALICE_ETH,
        amount_wei: 10_000_000,
        asset: EthAsset::Usdc,
        token: Some(MAINNET_USDC),
    };
    let usdc_act_json = serde_json::to_string(&usdc_action).unwrap();
    assert!(usdc_act_json.contains("\"asset\":\"usdc\""), "{usdc_act_json}");
    assert!(usdc_act_json.contains(&format!("\"token\":\"{}\"", hex0x(&MAINNET_USDC))), "{usdc_act_json}");
    assert_eq!(serde_json::from_str::<Action>(&usdc_act_json).unwrap(), usdc_action);

    // EthLock, WordLock, LockSummary: omit token when None, emit when Some.
    let eth_summary = LockSummary {
        lock_id: [1; 32],
        t_reveal: 1_800_000_000,
        amount_wei: 100,
        block_number: 5,
        sender: BOB_ETH,
        receiver: ALICE_ETH,
        token: None,
    };
    assert!(!serde_json::to_string(&eth_summary).unwrap().contains("\"token\""));
    let erc_summary = LockSummary { token: Some(MAINNET_USDT), ..eth_summary.clone() };
    let erc_sum_json = serde_json::to_string(&erc_summary).unwrap();
    assert!(erc_sum_json.contains(&format!("\"token\":\"{}\"", hex0x(&MAINNET_USDT))));
    assert_eq!(serde_json::from_str::<LockSummary>(&erc_sum_json).unwrap(), erc_summary);

    let eth_wl = WordLock { lock_id: [2; 32], sender: BOB_ETH, receiver: ALICE_ETH, token: None, amount_wei: 100, timelock: 1_800_000_000, block_number: 5 };
    assert!(!serde_json::to_string(&eth_wl).unwrap().contains("\"token\""));
    let erc_wl = WordLock { token: Some(MAINNET_USDC), ..eth_wl };
    assert!(serde_json::to_string(&erc_wl).unwrap().contains(&hex0x(&MAINNET_USDC)));
}

// =========================================================================
// 3. EthWatcher ERC-20: 128-byte Locked, 288-byte getLock, eth_getCode(token),
//    Fake-Token Log Filtering, and T9 Token-Agnostic locked_by_own_sender
// =========================================================================

#[derive(Clone)]
struct HeldErc20 {
    sender: [u8; 20],
    receiver: [u8; 20],
    token: [u8; 20],
    amount: u128,
    word: [u8; 32],
    timelock: u64,
    block: u64,
    claimed: Option<[u8; 32]>,
    refunded: bool,
    emit_claim_log: bool,
    override_lock_id: Option<[u8; 32]>,
    override_get_lock_token: Option<[u8; 20]>,
    short_get_lock_256: bool,
}

impl HeldErc20 {
    fn id(&self) -> [u8; 32] {
        self.override_lock_id.unwrap_or_else(|| {
            compute_lock_id_for(Some(&self.token), &self.sender, &self.receiver, self.amount, &self.word, self.timelock)
        })
    }

    fn locked_log(&self) -> Value {
        let mut data = Vec::with_capacity(128);
        data.extend_from_slice(&pad20(&self.token));
        data.extend_from_slice(&u128_word(self.amount));
        data.extend_from_slice(&self.word);
        data.extend_from_slice(&u64_word(self.timelock));
        json!({
            "removed": false,
            "address": hex0x(&CONTRACT_ADDR),
            "topics": [hex0x(&TOPIC_LOCKED_ERC20), hex0x(&self.id()), hex0x(&pad20(&self.sender)), hex0x(&pad20(&self.receiver))],
            "data": hex0x(&data),
            "blockNumber": format!("0x{:x}", self.block),
            "transactionHash": hex0x(&[0xee; 32]),
        })
    }
}

#[derive(Default)]
struct Erc20Node {
    held: Vec<HeldErc20>,
    raw_extra_discovery_logs: Vec<Value>,
    token_has_code: Vec<[u8; 20]>,
}

fn erc20_node(n: Erc20Node) -> (ScriptedRpc<impl Fn(&str, &Value) -> Result<Value, RpcError>>, Arc<Mutex<Vec<(String, Value)>>>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = calls.clone();
    let rpc = ScriptedRpc(move |m: &str, p: &Value| -> Result<Value, RpcError> {
        log.lock().unwrap().push((m.to_string(), p.clone()));
        match m {
            "eth_blockNumber" => Ok(json!("0x64")),
            "eth_getBlockByNumber" => match p[0].as_str().unwrap() {
                "latest" => Ok(json!({"number": "0x64", "timestamp": "0x6553f100"})),
                "finalized" => Ok(json!({"number": "0x60", "timestamp": "0x6553f000"})),
                _ => Ok(json!({"number": p[0], "timestamp": "0x6553e000", "hash": hex0x(&[0xb1; 32])})),
            },
            "eth_chainId" => Ok(json!("0x7a69")),
            "eth_getCode" => {
                let addr = p[0].as_str().unwrap().to_ascii_lowercase();
                if addr == hex0x(&CONTRACT_ADDR) {
                    return Ok(json!("0x6001"));
                }
                if n.token_has_code.iter().any(|t| hex0x(t) == addr) {
                    return Ok(json!("0x60806040"));
                }
                Ok(json!("0x"))
            }
            "eth_getLogs" => {
                let topics = p[0]["topics"].as_array().unwrap();
                if topics[0].is_string() && topics.len() == 3 {
                    // T9 sender query: [TOPIC_LOCKED_ERC20, null, sender]
                    let ws = topics[2].as_str().unwrap();
                    let matched: Vec<Value> = n
                        .held
                        .iter()
                        .filter(|h| hex0x(&pad20(&h.sender)) == ws)
                        .map(HeldErc20::locked_log)
                        .collect();
                    return Ok(Value::Array(matched));
                }
                if topics[0].is_string() && topics.len() == 4 {
                    // Discovery query: [TOPIC_LOCKED_ERC20, null, sender, receiver]
                    let ws = topics[2].as_str().unwrap();
                    let wr = topics[3].as_str().unwrap();
                    let mut matched: Vec<Value> = n
                        .held
                        .iter()
                        .filter(|h| hex0x(&pad20(&h.sender)) == ws && hex0x(&pad20(&h.receiver)) == wr)
                        .map(HeldErc20::locked_log)
                        .collect();
                    matched.extend(n.raw_extra_discovery_logs.clone());
                    return Ok(Value::Array(matched));
                }
                // read_logs: [[Locked, Claimed, Refunded], lock_id]
                let want = topics[1].as_str().unwrap();
                let mut out = Vec::new();
                for h in &n.held {
                    if hex0x(&h.id()) == want {
                        out.push(h.locked_log());
                        if let (Some(pre), true) = (h.claimed, h.emit_claim_log) {
                            out.push(json!({
                                "removed": false,
                                "address": hex0x(&CONTRACT_ADDR),
                                "topics": [hex0x(&TOPIC_CLAIMED), want],
                                "data": hex0x(&pre),
                                "blockNumber": format!("0x{:x}", h.block + 1),
                                "transactionHash": hex0x(&[0xcc; 32]),
                            }));
                        }
                        if h.refunded {
                            out.push(json!({
                                "removed": false,
                                "address": hex0x(&CONTRACT_ADDR),
                                "topics": [hex0x(&TOPIC_REFUNDED), want],
                                "data": "0x",
                                "blockNumber": format!("0x{:x}", h.block + 2),
                                "transactionHash": hex0x(&[0xdd; 32]),
                            }));
                        }
                    }
                }
                Ok(Value::Array(out))
            }
            "eth_call" => {
                let data = hex::decode(p[0]["data"].as_str().unwrap().trim_start_matches("0x")).unwrap();
                match n.held.iter().find(|h| h.id()[..] == data[4..36]) {
                    Some(h) => {
                        let mut out = Vec::new();
                        out.extend_from_slice(&pad20(&h.sender));
                        out.extend_from_slice(&pad20(&h.receiver));
                        if !h.short_get_lock_256 {
                            out.extend_from_slice(&pad20(&h.override_get_lock_token.unwrap_or(h.token)));
                        }
                        out.extend_from_slice(&u128_word(h.amount));
                        out.extend_from_slice(&h.word);
                        out.extend_from_slice(&u64_word(h.timelock));
                        out.extend_from_slice(&u128_word(u128::from(h.claimed.is_some())));
                        out.extend_from_slice(&u128_word(u128::from(h.refunded)));
                        out.extend_from_slice(&h.claimed.unwrap_or([0u8; 32]));
                        Ok(json!(hex0x(&out)))
                    }
                    None => Err(RpcError::Remote { code: 3, message: "execution reverted: LockNotFound".into() }),
                }
            }
            other => Err(RpcError::Remote { code: -32601, message: format!("unexpected {other}") }),
        }
    });
    (rpc, calls)
}

#[test]
fn eth_watcher_erc20_decodes_128b_locked_and_288b_get_lock_and_checks_token_code() {
    let secret = Secret::from_bytes(seq_bytes(43));
    let word = secret.lock_word(LockKind::Poseidon);
    let held = HeldErc20 {
        sender: BOB_ETH,
        receiver: ALICE_ETH,
        token: LOCAL_USDT,
        amount: 10_000_000,
        word,
        timelock: 1_700_007_200,
        block: 10,
        claimed: None,
        refunded: false,
        emit_claim_log: false,
        override_lock_id: None,
        override_get_lock_token: None,
        short_get_lock_256: false,
    };

    // 1. Happy path: 128-byte Locked + 288-byte getLock + deployed token code.
    let (rpc, calls) = erc20_node(Erc20Node { held: vec![held.clone()], raw_extra_discovery_logs: vec![], token_has_code: vec![LOCAL_USDT] });
    let obs = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .expect("ERC-20 watch happy path must succeed");
    let lock = obs.lock.as_ref().expect("lock discovered");
    assert_eq!(lock.lock_id, held.id());
    assert_eq!(lock.token, Some(LOCAL_USDT));
    assert_eq!(lock.amount_wei, 10_000_000);
    assert_eq!(lock.hashlock, word);
    assert_eq!(lock.timelock, 1_700_007_200);
    assert_eq!(lock.sender_is_eoa, Some(true));
    assert_eq!(lock.receiver_is_eoa, Some(true));
    assert!(obs.ignored_logs.is_empty());
    // Confirm TOPIC_LOCKED_ERC20 was queried.
    assert!(calls.lock().unwrap().iter().any(|(m, p)| m == "eth_getLogs" && p[0]["topics"][0] == json!(hex0x(&TOPIC_LOCKED_ERC20))));

    // 2. Claimed state decoded both from log and from 288-byte getLock fallback (F7).
    let claimed_held = HeldErc20 { claimed: Some(*secret.bytes()), emit_claim_log: false, ..held.clone() };
    let (rpc, _) = erc20_node(Erc20Node { held: vec![claimed_held], raw_extra_discovery_logs: vec![], token_has_code: vec![LOCAL_USDT] });
    let obs = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap();
    assert!(obs.claim_state_from_record);
    assert_eq!(obs.claimed.as_ref().map(|c| c.preimage), Some(*secret.bytes()));

    // 3. eth_getCode(token) == 0x MUST fail closed.
    let (rpc, _) = erc20_node(Erc20Node { held: vec![held.clone()], raw_extra_discovery_logs: vec![], token_has_code: vec![] });
    let err = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap_err();
    assert!(err.to_string().contains("no deployed code"), "{err}");

    // 4. getLock returning wrong token in word[2] MUST fail closed.
    let bad_tok_held = HeldErc20 { override_get_lock_token: Some(LOCAL_USDC), ..held.clone() };
    let (rpc, _) = erc20_node(Erc20Node { held: vec![bad_tok_held], raw_extra_discovery_logs: vec![], token_has_code: vec![LOCAL_USDT] });
    let err = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap_err();
    assert!(err.to_string().contains("disagrees"), "{err}");

    // 5. getLock returning 256 bytes (native ETH shape) MUST fail closed for ERC-20.
    let short_held = HeldErc20 { short_get_lock_256: true, ..held.clone() };
    let (rpc, _) = erc20_node(Erc20Node { held: vec![short_held], raw_extra_discovery_logs: vec![], token_has_code: vec![LOCAL_USDT] });
    let err = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap_err();
    assert!(err.to_string().contains("expected 288"), "{err}");

    // 6. Forged lockId using 136-byte native formula instead of 156-byte ERC-20 formula MUST fail closed.
    let native_id = compute_lock_id(&BOB_ETH, &ALICE_ETH, 10_000_000, &word, 1_700_007_200);
    let forged = HeldErc20 { override_lock_id: Some(native_id), ..held };
    let (rpc, _) = erc20_node(Erc20Node { held: vec![forged], raw_extra_discovery_logs: vec![], token_has_code: vec![LOCAL_USDT] });
    let err = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap_err();
    assert!(err.to_string().contains("does not recompute"), "{err}");
}

#[test]
fn fake_token_spam_logs_are_filtered_silently_before_width_checks() {
    let secret = Secret::from_bytes(seq_bytes(44));
    let word = secret.lock_word(LockKind::Poseidon);
    let real = HeldErc20 {
        sender: BOB_ETH,
        receiver: ALICE_ETH,
        token: LOCAL_USDT,
        amount: 10_000_000,
        word,
        timelock: 1_700_007_200,
        block: 10,
        claimed: None,
        refunded: false,
        emit_claim_log: false,
        override_lock_id: None,
        override_get_lock_token: None,
        short_get_lock_256: false,
    };

    // Craft fake-token spam log: same sender, receiver, hashlock, WRONG token (LOCAL_USDC),
    // AND overflowing uint256 amount & timelock (0xff..ff). Must be skipped BEFORE width checks,
    // so `ignored_logs` stays completely empty!
    let mut spam_data = Vec::with_capacity(128);
    spam_data.extend_from_slice(&pad20(&LOCAL_USDC));
    spam_data.extend_from_slice(&[0xff; 32]); // overflows u128
    spam_data.extend_from_slice(&word);
    spam_data.extend_from_slice(&[0xff; 32]); // overflows u64
    let spam_log = json!({
        "removed": false,
        "address": hex0x(&CONTRACT_ADDR),
        "topics": [hex0x(&TOPIC_LOCKED_ERC20), hex0x(&[0xaa; 32]), hex0x(&pad20(&BOB_ETH)), hex0x(&pad20(&ALICE_ETH))],
        "data": hex0x(&spam_data),
        "blockNumber": "0x9",
        "transactionHash": hex0x(&[0xab; 32]),
    });

    let (rpc, _) = erc20_node(Erc20Node {
        held: vec![real.clone()],
        raw_extra_discovery_logs: vec![spam_log],
        token_has_code: vec![LOCAL_USDT],
    });
    let obs = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .expect("fake-token overflow spam must not fail discovery");
    assert_eq!(obs.lock.as_ref().map(|l| l.lock_id), Some(real.id()));
    assert_eq!(obs.locks.len(), 1);
    assert!(obs.ignored_logs.is_empty(), "fake-token spam must not pollute ignored_logs: {:?}", obs.ignored_logs);

    // Conversely, an overflowing log on the AGREED token IS recorded in ignored_logs without failing the poll.
    let mut real_tok_overflow = Vec::with_capacity(128);
    real_tok_overflow.extend_from_slice(&pad20(&LOCAL_USDT));
    real_tok_overflow.extend_from_slice(&[0xff; 32]);
    real_tok_overflow.extend_from_slice(&word);
    real_tok_overflow.extend_from_slice(&u64_word(1_700_007_200));
    let overflow_log = json!({
        "removed": false,
        "address": hex0x(&CONTRACT_ADDR),
        "topics": [hex0x(&TOPIC_LOCKED_ERC20), hex0x(&[0xbb; 32]), hex0x(&pad20(&BOB_ETH)), hex0x(&pad20(&ALICE_ETH))],
        "data": hex0x(&real_tok_overflow),
        "blockNumber": "0x8",
        "transactionHash": hex0x(&[0xac; 32]),
    });
    let (rpc, _) = erc20_node(Erc20Node {
        held: vec![real.clone()],
        raw_extra_discovery_logs: vec![overflow_log],
        token_has_code: vec![LOCAL_USDT],
    });
    let obs = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDT))
        .with_discovery(LockDiscovery { sender: BOB_ETH, receiver: ALICE_ETH, hashlock: word, token: Some(LOCAL_USDT) })
        .observe()
        .unwrap();
    assert_eq!(obs.lock.as_ref().map(|l| l.lock_id), Some(real.id()));
    assert_eq!(obs.ignored_logs.len(), 1, "agreed-token overflow log must be noted: {:?}", obs.ignored_logs);
}

#[test]
fn t9_word_scan_is_token_agnostic_and_blocks_bob_from_reusing_hashlock_across_tokens() {
    let secret = Secret::from_bytes(seq_bytes(45));
    let pub_usdc = example_public_erc20(&secret, ProfileName::Rehearsal, ContractVersion::V1, EthAsset::Usdc);
    let word = pub_usdc.hashlock;
    let now = 1_700_000_000u64;

    // Bob previously locked USDT (different token!) on the exact same hashlock A = Addr(s).
    let earlier_usdt_lock = HeldErc20 {
        sender: pub_usdc.params.eth.bob_sender,
        receiver: STRANGER_ETH,
        token: LOCAL_USDT,
        amount: 5_000_000,
        word,
        timelock: 1_700_005_000,
        block: 7,
        claimed: None,
        refunded: false,
        emit_claim_log: false,
        override_lock_id: None,
        override_get_lock_token: None,
        short_get_lock_256: false,
    };

    // Watcher is configured for USDC (LOCAL_USDC), with word_scan=true.
    let (rpc, _) = erc20_node(Erc20Node {
        held: vec![earlier_usdt_lock.clone()],
        raw_extra_discovery_logs: vec![],
        token_has_code: vec![LOCAL_USDC, LOCAL_USDT],
    });
    let mut eth_obs = EthWatcher::new(&rpc, CONTRACT_ADDR, [0u8; 32])
        .with_lock_kind(LockKind::Poseidon)
        .with_token(Some(LOCAL_USDC))
        .with_discovery(LockDiscovery {
            sender: pub_usdc.params.eth.bob_sender,
            receiver: pub_usdc.params.eth.alice_receiver,
            hashlock: word,
            token: Some(LOCAL_USDC),
        })
        .with_word_scan(true)
        .observe()
        .unwrap();

    // Discovery found NO USDC lock, yet T9 word_scan DID find Bob's earlier USDT lock on the same word!
    assert!(eth_obs.lock.is_none());
    assert_eq!(eth_obs.word_scan, WordScan::Complete);
    assert_eq!(eth_obs.word_locks.len(), 1);
    assert_eq!(eth_obs.word_locks[0].lock_id, earlier_usdt_lock.id());
    assert_eq!(eth_obs.word_locks[0].token, Some(LOCAL_USDT));

    // Feeding this observation into engine::decide for Bob MUST block Action::LockEth!
    let mut bob_file = example_bob_file(pub_usdc.clone(), now).unwrap();
    bob_file.record_client_r_selftest(example_selftest(&pub_usdc, now), now).unwrap();
    let inst = NoidInstance { slot_index: 5, creation_id: 1, amount_micronoid: pub_usdc.params.amount_micronoid };
    bob_file.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    eth_obs.observed_at = Some(now);
    eth_obs.latest_timestamp = now;
    eth_obs.contract_code_hash = Some(HTLC_POSEIDON_ERC20_CODE_HASH);
    eth_obs.single_node_ok = true;

    let noid_obs = NoidObservation {
        observed_at: Some(now),
        tip: 300_025,
        next_call_height: 300_026,
        tip_time: Some(now),
        epoch_anchor: Some([0x77; 32]),
        fee_estimate_1_1: Some(6_000),
        fee_floor: Some(5_800),
        instance: Some(inst.clone()),
        instance_matches_opening: Some(true),
        active_authority: Some(pub_usdc.claim_authority.clone()),
        instances: vec![NoidInstanceStatus {
            instance: inst,
            matches_opening: Some(true),
            active_authority: Some(pub_usdc.claim_authority.clone()),
        }],
        instance_count: 1,
        single_node_ok: true,
        ..Default::default()
    };

    let dec = decide(&bob_file, &noid_obs, &eth_obs, now);
    assert!(
        matches!(&dec.action, Action::Wait { reason } if reason.contains("made by Bob's own sender")),
        "T9 cross-token reuse must block LockEth: {:?}",
        dec.action
    );
}

// =========================================================================
// 4. Engine Invariants: eth_nodes_agree Token Mismatch, PendingIntent/expected_lock_id,
//    and abort_eth_blocker ERC-20 Lock ID
// =========================================================================

#[test]
fn eth_nodes_agree_rejects_token_mismatch_on_erc20_reveal() {
    let secret = Secret::from_bytes(seq_bytes(46));
    let pub_usdt = example_public_erc20(&secret, ProfileName::Production, ContractVersion::V1, EthAsset::Usdt);
    let now = 1_700_000_000u64;
    let t_reveal = now + 7_200;

    let mut alice = SwapFile::new_alice(pub_usdt.clone(), &secret, &Passphrase::new("pw"), &KdfParams::fast_for_tests(), now).unwrap();
    let inst = NoidInstance { slot_index: 9, creation_id: 42, amount_micronoid: pub_usdt.params.amount_micronoid };
    alice.phase = Phase::Alice(AlicePhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    let lock_id = compute_lock_id_for(
        Some(&MAINNET_USDT),
        &pub_usdt.params.eth.bob_sender,
        &pub_usdt.params.eth.alice_receiver,
        pub_usdt.params.eth.amount_wei,
        &pub_usdt.hashlock,
        t_reveal,
    );
    let good_lock = EthLock {
        lock_id,
        sender: pub_usdt.params.eth.bob_sender,
        receiver: pub_usdt.params.eth.alice_receiver,
        token: Some(MAINNET_USDT),
        amount_wei: pub_usdt.params.eth.amount_wei,
        hashlock: pub_usdt.hashlock,
        timelock: t_reveal,
        block_number: 100,
        tx_hash: [0x55; 32],
        block_timestamp: Some(now),
        claimed: false,
        refunded: false,
        sender_is_eoa: Some(true),
        receiver_is_eoa: Some(true),
    };
    let make_eth = |lock: EthLock| EthObservation {
        observed_at: Some(now),
        chain_id: Some(1),
        contract_code_hash: Some(HTLC_POSEIDON_ERC20_CODE_HASH),
        latest_block: 205,
        latest_timestamp: now,
        finalized_block: Some(150),
        finalized_timestamp: Some(now),
        lock: Some(lock.clone()),
        locks: vec![lock],
        lock_count: 1,
        ..Default::default()
    };
    let make_noid = || NoidObservation {
        observed_at: Some(now),
        tip: 300_025,
        next_call_height: 300_026,
        tip_time: Some(now),
        epoch_anchor: Some([0x77; 32]),
        instance: Some(inst.clone()),
        instance_matches_opening: Some(true),
        active_authority: Some(pub_usdt.claim_authority.clone()),
        instances: vec![NoidInstanceStatus {
            instance: inst.clone(),
            matches_opening: Some(true),
            active_authority: Some(pub_usdt.claim_authority.clone()),
        }],
        instance_count: 1,
        ..Default::default()
    };

    let mut noid = make_noid();
    noid.second = Some(Box::new(make_noid()));

    // Baseline: both nodes agree on USDT token -> RevealEth offered.
    let mut eth_ok = make_eth(good_lock.clone());
    eth_ok.second = Some(Box::new(make_eth(good_lock.clone())));
    let dec = decide(&alice, &noid, &eth_ok, now);
    assert_eq!(dec.action, Action::RevealEth { lock_id }, "{dec:?}");

    // Node 2 reports USDC token instead of USDT -> MUST block RevealEth!
    let mut wrong_tok = good_lock.clone();
    wrong_tok.token = Some(MAINNET_USDC);
    let mut eth_mismatch = make_eth(good_lock.clone());
    eth_mismatch.second = Some(Box::new(make_eth(wrong_tok)));
    let dec = decide(&alice, &noid, &eth_mismatch, now);
    assert!(matches!(&dec.action, Action::Wait { reason } if reason.contains("token")), "{dec:?}");

    // Node 2 reports None (native ETH) instead of USDT -> MUST block RevealEth!
    let mut none_tok = good_lock;
    none_tok.token = None;
    let mut eth_none = make_eth(eth_ok.lock.clone().unwrap());
    eth_none.second = Some(Box::new(make_eth(none_tok)));
    let dec = decide(&alice, &noid, &eth_none, now);
    assert!(matches!(&dec.action, Action::Wait { reason } if reason.contains("token")), "{dec:?}");
}

#[test]
fn bob_erc20_lock_intent_expected_lock_id_and_abort_eth_blocker() {
    let secret = Secret::from_bytes(seq_bytes(47));
    let pub_usdt = example_public_erc20(&secret, ProfileName::Rehearsal, ContractVersion::V1, EthAsset::Usdt);
    let now = 1_700_000_000u64;

    let mut bob = example_bob_file(pub_usdt.clone(), now).unwrap();
    bob.record_client_r_selftest(example_selftest(&pub_usdt, now), now).unwrap();
    let inst = NoidInstance { slot_index: 5, creation_id: 1, amount_micronoid: pub_usdt.params.amount_micronoid };
    bob.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    let make_noid = |tip: u64, t: u64| NoidObservation {
        observed_at: Some(t),
        tip,
        next_call_height: tip + 1,
        tip_time: Some(t),
        epoch_anchor: Some([0x77; 32]),
        fee_estimate_1_1: Some(6_000),
        fee_floor: Some(5_800),
        instance: Some(inst.clone()),
        instance_matches_opening: Some(true),
        active_authority: Some(pub_usdt.claim_authority.clone()),
        instances: vec![NoidInstanceStatus {
            instance: inst.clone(),
            matches_opening: Some(true),
            active_authority: Some(pub_usdt.claim_authority.clone()),
        }],
        instance_count: 1,
        single_node_ok: true,
        ..Default::default()
    };
    let make_eth = |t: u64, lock: Option<EthLock>| EthObservation {
        observed_at: Some(t),
        chain_id: Some(31_337),
        contract_code_hash: Some(HTLC_POSEIDON_ERC20_CODE_HASH),
        latest_block: 100,
        latest_timestamp: t,
        finalized_block: Some(90),
        finalized_timestamp: Some(t),
        locks: lock.iter().cloned().collect(),
        lock_count: usize::from(lock.is_some()),
        lock,
        word_scan: WordScan::Complete,
        signer_nonce_latest: Some(0),
        signer_nonce_pending: Some(0),
        single_node_ok: true,
        ..Default::default()
    };

    // 1. tick_apply freezes Action::LockEth with asset=usdt and token=LOCAL_USDT into PendingIntent.params.
    let noid = make_noid(300_025, now);
    let eth = make_eth(now, None);
    let out = tick_apply(&mut bob, &noid, &eth, now, true).unwrap();
    let t_reveal = match &out.decision.action {
        Action::LockEth { asset, token, amount_wei, t_reveal, .. } => {
            assert_eq!(*asset, EthAsset::Usdt);
            assert_eq!(*token, Some(LOCAL_USDT));
            assert_eq!(*amount_wei, pub_usdt.params.eth.amount_wei);
            *t_reveal
        }
        other => panic!("expected LockEth, got {other:?}"),
    };
    assert!(matches!(out.intent, IntentStatus::Recorded(_)));
    let intent = bob.pending_intent.as_ref().unwrap();
    assert_eq!(intent.params["asset"], json!("usdt"));
    assert_eq!(intent.params["token"], json!(hex0x(&LOCAL_USDT)));

    // 2. expected_lock_id computes the 156-byte ERC-20 lockId!
    let expected_erc20_id = compute_lock_id_for(
        Some(&LOCAL_USDT),
        &pub_usdt.params.eth.bob_sender,
        &pub_usdt.params.eth.alice_receiver,
        pub_usdt.params.eth.amount_wei,
        &pub_usdt.hashlock,
        t_reveal,
    );
    let native_id = compute_lock_id(
        &pub_usdt.params.eth.bob_sender,
        &pub_usdt.params.eth.alice_receiver,
        pub_usdt.params.eth.amount_wei,
        &pub_usdt.hashlock,
        t_reveal,
    );
    assert_eq!(expected_lock_id(&bob), Some(expected_erc20_id));
    assert_ne!(expected_erc20_id, native_id);

    // 3. Cancel the pending intent after min_cancel_age_s, then advance past abort_after_cancel_s and past lock-by.
    let cancel_t = now + ProfileName::Rehearsal.gates().min_cancel_age_s + 5;
    let cancelled = cancel_intent_checked(&mut bob, &make_noid(300_026, cancel_t), &make_eth(cancel_t, None), cancel_t, true).unwrap();
    assert_eq!(cancelled.action, "lock_eth");
    assert_eq!(cancelled.params["asset"], json!("usdt"));
    assert_eq!(cancelled.params["token"], json!(hex0x(&LOCAL_USDT)));
    assert!(bob.pending_intent.is_none());
    assert_eq!(bob.cancelled_intents.len(), 1);

    // 4. Past lock-by AND past abort_after_cancel_s: if a cancelled ERC-20 lock (156-byte lockId) shows up on
    //    EITHER primary or second ETH node, abort_eth_blocker MUST block Aborted!
    let late_t = cancel_t + ProfileName::Rehearsal.gates().abort_after_cancel_s + 10;
    let late_tip = pub_usdt.params.deadline_height - 1;
    let cancelled_lock = EthLock {
        lock_id: expected_erc20_id,
        sender: pub_usdt.params.eth.bob_sender,
        receiver: pub_usdt.params.eth.alice_receiver,
        token: Some(LOCAL_USDT),
        amount_wei: pub_usdt.params.eth.amount_wei,
        hashlock: pub_usdt.hashlock,
        timelock: t_reveal,
        block_number: 105,
        tx_hash: [0xaa; 32],
        block_timestamp: Some(late_t),
        claimed: false,
        refunded: false,
        sender_is_eoa: Some(true),
        receiver_is_eoa: Some(true),
    };

    // Case A: cancelled ERC-20 lock visible on second node only -> must NOT abort.
    let mut eth_second_has_lock = make_eth(late_t, None);
    eth_second_has_lock.second = Some(Box::new(make_eth(late_t, Some(cancelled_lock.clone()))));
    let mut bob_a = bob.clone();
    let out_a = tick_apply(&mut bob_a, &make_noid(late_tip, late_t), &eth_second_has_lock, late_t, true).unwrap();
    assert_ne!(bob_a.phase.name(), "aborted", "second node showing cancelled ERC-20 lock must block abort: {out_a:?}");
    assert!(out_a.decision.notes.iter().any(|n| n.contains("cancelled lock_eth")), "{:?}", out_a.decision.notes);

    // Case B: cancelled ERC-20 lock visible on primary node -> Bob transitions to Locked rather than Aborted (or blocks abort).
    let mut bob_b = bob.clone();
    let _out_b = tick_apply(&mut bob_b, &make_noid(late_tip, late_t), &make_eth(late_t, Some(cancelled_lock)), late_t, true).unwrap();
    assert_ne!(bob_b.phase.name(), "aborted", "primary node showing cancelled ERC-20 lock must never abort");

    // Case C: no lock on either node -> now Bob cleanly aborts.
    let mut eth_clear = make_eth(late_t, None);
    eth_clear.second = Some(Box::new(make_eth(late_t, None)));
    let mut bob_c = bob;
    let out_c = tick_apply(&mut bob_c, &make_noid(late_tip, late_t), &eth_clear, late_t, true).unwrap();
    assert_eq!(bob_c.phase.name(), "aborted", "with no lock on either node, abort should proceed: {out_c:?}");
}

// =========================================================================
// 5. SwapFile::with_eth_key & SwapFile::load Reject payout == eth.token
// =========================================================================

#[test]
fn eth_key_payout_equal_to_erc20_token_is_rejected_on_seal_and_load() {
    let secret = Secret::from_bytes(seq_bytes(48));
    let pass = Passphrase::new("correct horse battery staple");
    let kdf = KdfParams::fast_for_tests();
    let pub_usdt = example_public_erc20(&secret, ProfileName::Production, ContractVersion::V1, EthAsset::Usdt);
    let alice_key = EthKey::new(Secret::from_bytes([0x11; 32]), pub_usdt.params.eth.alice_receiver).unwrap();
    let bob_key = EthKey::new(Secret::from_bytes([0x22; 32]), pub_usdt.params.eth.bob_sender).unwrap();

    // Alice: with_eth_key rejects payout == MAINNET_USDT.
    let alice = SwapFile::new_alice(pub_usdt.clone(), &secret, &pass, &kdf, 1).unwrap();
    let err = alice.clone().with_eth_key(&alice_key, &MAINNET_USDT, &pass, &kdf).unwrap_err();
    assert!(matches!(&err, SwapFileError::Invalid(m) if m.contains("ERC-20 token contract")), "{err:?}");

    // Bob: with_eth_key rejects payout == MAINNET_USDT.
    let bob = example_bob_file(pub_usdt.clone(), 1).unwrap();
    let err = bob.with_eth_key(&bob_key, &MAINNET_USDT, &pass, &kdf).unwrap_err();
    assert!(matches!(&err, SwapFileError::Invalid(m) if m.contains("ERC-20 token contract")), "{err:?}");

    // Valid payout succeeds, saves, and loads cleanly...
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("alice-usdt.swap.json");
    let sealed = alice.with_eth_key(&alice_key, &STRANGER_ETH, &pass, &kdf).unwrap();
    sealed.save(&path).unwrap();
    assert!(SwapFile::load(&path).is_ok());

    // ...and tampering payout on disk to equal eth.token is rejected by SwapFile::load!
    let mut raw: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    raw["eth_key"]["payout"] = json!(hex0x(&MAINNET_USDT));
    std::fs::write(&path, serde_json::to_string_pretty(&raw).unwrap()).unwrap();
    let err = SwapFile::load(&path).unwrap_err();
    assert!(matches!(&err, SwapFileError::Invalid(m) if m.contains("ERC-20 token contract")), "{err:?}");
}

// =========================================================================
// 6. CLI Integration: new-alice, new-bob, status, tick & Refusal Matrix
// =========================================================================

fn rec(method: &str, params: Value, result: Value) -> Value {
    json!({
        "method": method,
        "params": params,
        "result": result,
    })
}

fn minimal_noid_fixture(pub_: &SwapPublic) -> Value {
    json!({
        "description": "erc20-cli-noid",
        "calls": [
            rec("paranoid_blockCount", json!([]), json!(300_000)),
            rec("paranoid_getEpochAnchor", json!([]), json!(hex::encode([0x77u8; 32]))),
            rec("paranoid_estimateFeeDetailed", json!([1, 1]), json!({"fee_micronoid": 6_000})),
            rec("paranoid_getMempoolStats", json!([]), json!({"fee_floor": 5_800})),
            rec("paranoid_getObjectInstances", json!([pub_.opening_hex, 0, 16]), json!({"height": 300_000, "slots": [], "next_slot": null})),
            rec("paranoid_getMempoolInfo", json!([]), json!({"txs": []})),
            rec("paranoid_getBlockHeader", json!([300_000]), json!({"timestamp": 1_700_000_000u64})),
        ],
    })
}

fn minimal_eth_fixture(contract: [u8; 20], token: Option<[u8; 20]>, code_hash_bytes: &[u8]) -> Value {
    let mut calls = vec![
        rec("eth_blockNumber", json!([]), json!("0x64")),
        rec("eth_getBlockByNumber", json!(["latest", false]), json!({"number": "0x64", "timestamp": "0x6553f100"})),
        rec("eth_getBlockByNumber", json!(["finalized", false]), json!({"number": "0x60", "timestamp": "0x6553f000"})),
        rec("eth_chainId", json!([]), json!("0x7a69")),
        rec("eth_getCode", json!([hex0x(&contract), "latest"]), json!(hex0x(code_hash_bytes))),
    ];
    if let Some(tok) = token {
        calls.push(rec("eth_getCode", json!([hex0x(&tok), "latest"]), json!("0x60806040")));
    }
    calls.push(rec(
        "eth_getLogs",
        json!([{
            "address": hex0x(&contract),
            "fromBlock": "0x0",
            "toBlock": "latest",
            "topics": [
                hex0x(if token.is_some() { &TOPIC_LOCKED_ERC20 } else { &swap_cli::watch::eth::TOPIC_LOCKED }),
                Value::Null,
                hex0x(&pad20(&BOB_ETH)),
                hex0x(&pad20(&ALICE_ETH)),
            ]
        }]),
        json!([]),
    ));
    calls.push(rec("eth_getTransactionCount", json!([hex0x(&ALICE_ETH), "latest"]), json!("0x0")));
    calls.push(rec("eth_getTransactionCount", json!([hex0x(&ALICE_ETH), "pending"]), json!("0x0")));
    json!({
        "description": "erc20-cli-eth",
        "calls": calls,
    })
}

#[test]
fn cli_new_alice_new_bob_status_and_tick_erc20_and_refusal_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let cast = Cast::new();
    let pass = "correct horse battery staple";
    let contract_hex = hex0x(&CONTRACT_ADDR);
    let alice_eth_hex = hex0x(&ALICE_ETH);
    let bob_eth_hex = hex0x(&BOB_ETH);
    let local_usdt_hex = hex0x(&LOCAL_USDT);
    let local_usdc_hex = hex0x(&LOCAL_USDC);

    let base_alice = [
        "--profile", "rehearsal",
        "--alice", &cast.alice.to_bech32(),
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--fee-estimate", "5800",
        "--h-create", "300000",
        "--eth-contract", &contract_hex,
        "--eth-chain-id", "31337",
        "--eth-receiver", &alice_eth_hex,
        "--eth-sender", &bob_eth_hex,
        "--fast-kdf",
    ];

    // --- Refusal matrix on new-alice ---
    let reg = |name: &str| dir.path().join(name).to_str().unwrap().to_string();

    // 1. --eth-asset usdt with --eth-amount-wei MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r1.swap.json").to_str().unwrap(), "--registry", &reg("r1.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "usdt", "--eth-amount-wei", "10000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("--eth-amount-units"), "expected --eth-amount-wei refusal for usdt: {err}");

    // 2. Passing BOTH --eth-amount-wei and --eth-amount-units MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r2.swap.json").to_str().unwrap(), "--registry", &reg("r2.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "eth", "--eth-amount-wei", "10000000000000000", "--eth-amount-units", "10000000000000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("not both"), "expected refusal when both amount flags given: {err}");

    // 3. --eth-asset usdt with --eth-lock-kind sha256 (default) MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r3.swap.json").to_str().unwrap(), "--registry", &reg("r3.txt"), "--eth-asset", "usdt", "--eth-amount-units", "10000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("poseidon"), "expected sha256 + usdt refusal: {err}");

    // 4. --eth-asset usdt with mismatched --eth-token (USDC address) MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r4.swap.json").to_str().unwrap(), "--registry", &reg("r4.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "usdt", "--eth-token", &local_usdc_hex, "--eth-amount-units", "10000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("allowlisted"), "expected mismatched --eth-token refusal: {err}");

    // 5. --eth-asset eth with --eth-token MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r5.swap.json").to_str().unwrap(), "--registry", &reg("r5.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "eth", "--eth-token", &local_usdt_hex, "--eth-amount-wei", "10000000000000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("--eth-token"), "expected --eth-token refusal for native eth: {err}");

    // 6. --eth-asset usdt above rehearsal cap (25_000_001) MUST be refused.
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", dir.path().join("r6.swap.json").to_str().unwrap(), "--registry", &reg("r6.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "usdt", "--eth-amount-units", "25000001"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok && err.contains("cap"), "expected cap refusal: {err}");

    // --- Happy path: new-alice USDT (omitting --eth-token defaults to LOCAL_USDT) ---
    let a_usdt = dir.path().join("alice-usdt.swap.json");
    let (ok, usdt_bundle_str, err) = run(bin()
        .args(["new-alice", "--out", a_usdt.to_str().unwrap(), "--registry", &reg("alice-usdt.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "usdt", "--eth-amount-units", "10000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(ok, "new-alice usdt failed: {err}");
    let usdt_bundle_path = dir.path().join("usdt-bundle.json");
    std::fs::write(&usdt_bundle_path, &usdt_bundle_str).unwrap();
    let usdt_pub: SwapPublic = serde_json::from_str(&usdt_bundle_str).unwrap();
    assert_eq!(usdt_pub.params.eth.asset, EthAsset::Usdt);
    assert_eq!(usdt_pub.params.eth.token, Some(LOCAL_USDT));
    assert_eq!(usdt_pub.params.eth.code_hash, Some(HTLC_POSEIDON_ERC20_CODE_HASH));
    assert_eq!(usdt_pub.params.eth.amount_units(), 10_000_000);

    // status on ERC-20 file emits "asset" and "token".
    let (ok, status_out, err) = run(bin().args(["status", a_usdt.to_str().unwrap()]));
    assert!(ok, "{err}");
    let status_val: Value = serde_json::from_str(&status_out).unwrap();
    assert_eq!(status_val["asset"], json!("usdt"));
    assert_eq!(status_val["token"], json!(local_usdt_hex));

    // new-bob refusing asset mismatch (Bob asks for USDC against Alice's USDT bundle).
    let b_bad = dir.path().join("bob-bad.swap.json");
    let (ok, _, err) = run(bin().args([
        "new-bob",
        "--bundle", usdt_bundle_path.to_str().unwrap(),
        "--out", b_bad.to_str().unwrap(),
        "--registry", &reg("bob-bad.txt"),
        "--profile", "rehearsal",
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--eth-chain-id", "31337",
        "--eth-contract", &contract_hex,
        "--eth-lock-kind", "poseidon",
        "--eth-asset", "usdc",
        "--eth-amount-units", "10000000",
        "--eth-sender", &bob_eth_hex,
    ]));
    assert!(!ok && err.contains("eth-asset"), "expected asset mismatch refusal in new-bob: {err}");
    assert!(!b_bad.exists());

    // new-bob happy path with explicit matching --eth-token (runs real client-R self-test!).
    let b_usdt = dir.path().join("bob-usdt.swap.json");
    let (ok, bob_out, err) = run(bin().args([
        "new-bob",
        "--bundle", usdt_bundle_path.to_str().unwrap(),
        "--out", b_usdt.to_str().unwrap(),
        "--registry", &reg("bob-usdt.txt"),
        "--profile", "rehearsal",
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--eth-chain-id", "31337",
        "--eth-contract", &contract_hex,
        "--eth-lock-kind", "poseidon",
        "--eth-asset", "usdt",
        "--eth-token", &local_usdt_hex,
        "--eth-amount-units", "10000000",
        "--eth-sender", &bob_eth_hex,
    ]));
    assert!(ok, "new-bob usdt failed: {err}");
    let bob_summary: Value = serde_json::from_str(&bob_out).unwrap();
    assert_eq!(bob_summary["asset"], json!("usdt"));
    assert_eq!(bob_summary["token"], json!(local_usdt_hex));
    assert_eq!(bob_summary["phase"], json!("received"));

    // --- Happy path: new-alice USDC + new-bob USDC (default --eth-token = LOCAL_USDC) ---
    let a_usdc = dir.path().join("alice-usdc.swap.json");
    let (ok, usdc_bundle_str, err) = run(bin()
        .args(["new-alice", "--out", a_usdc.to_str().unwrap(), "--registry", &reg("alice-usdc.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "usdc", "--eth-amount-units", "25000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(ok, "new-alice usdc failed: {err}");
    let usdc_bundle_path = dir.path().join("usdc-bundle.json");
    std::fs::write(&usdc_bundle_path, &usdc_bundle_str).unwrap();
    let usdc_pub: SwapPublic = serde_json::from_str(&usdc_bundle_str).unwrap();
    assert_eq!(usdc_pub.params.eth.asset, EthAsset::Usdc);
    assert_eq!(usdc_pub.params.eth.token, Some(LOCAL_USDC));
    assert_eq!(usdc_pub.params.eth.code_hash, Some(HTLC_POSEIDON_ERC20_CODE_HASH));

    let b_usdc = dir.path().join("bob-usdc.swap.json");
    let (ok, bob_usdc_out, err) = run(bin().args([
        "new-bob",
        "--bundle", usdc_bundle_path.to_str().unwrap(),
        "--out", b_usdc.to_str().unwrap(),
        "--registry", &reg("bob-usdc.txt"),
        "--profile", "rehearsal",
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--eth-chain-id", "31337",
        "--eth-contract", &contract_hex,
        "--eth-lock-kind", "poseidon",
        "--eth-asset", "usdc",
        "--eth-amount-units", "25000000",
        "--eth-sender", &bob_eth_hex,
    ]));
    assert!(ok, "new-bob usdc failed: {err}");
    let bob_usdc_summary: Value = serde_json::from_str(&bob_usdc_out).unwrap();
    assert_eq!(bob_usdc_summary["asset"], json!("usdc"));
    assert_eq!(bob_usdc_summary["token"], json!(local_usdc_hex));

    // --- Happy path: new-alice native ETH (poseidon) -> status & tick MUST omit asset & token ---
    let a_eth = dir.path().join("alice-eth.swap.json");
    let (ok, eth_bundle_str, err) = run(bin()
        .args(["new-alice", "--out", a_eth.to_str().unwrap(), "--registry", &reg("alice-eth.txt"), "--eth-lock-kind", "poseidon", "--eth-amount-wei", "10000000000000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(ok, "new-alice eth failed: {err}");
    let eth_pub: SwapPublic = serde_json::from_str(&eth_bundle_str).unwrap();
    assert!(!eth_bundle_str.contains("\"asset\""));
    assert!(!eth_bundle_str.contains("\"token\""));

    let (ok, eth_status_out, err) = run(bin().args(["status", a_eth.to_str().unwrap()]));
    assert!(ok, "{err}");
    let eth_status_val: Value = serde_json::from_str(&eth_status_out).unwrap();
    assert!(eth_status_val.get("asset").is_none(), "native ETH status must omit asset: {eth_status_out}");
    assert!(eth_status_val.get("token").is_none(), "native ETH status must omit token: {eth_status_out}");

    // --- tick JSON: swap_terms.eth emits asset & token for ERC-20, omits them for native ETH ---
    let noid_fx_usdt = dir.path().join("noid-usdt.fx.json");
    let eth_fx_usdt = dir.path().join("eth-usdt.fx.json");
    std::fs::write(&noid_fx_usdt, serde_json::to_string(&minimal_noid_fixture(&usdt_pub)).unwrap()).unwrap();
    std::fs::write(&eth_fx_usdt, serde_json::to_string(&minimal_eth_fixture(CONTRACT_ADDR, Some(LOCAL_USDT), &[0x60, 0x01])).unwrap()).unwrap();
    let (ok, tick_usdt_out, err) = run(bin().args([
        "tick", a_usdt.to_str().unwrap(),
        "--noid-fixture", noid_fx_usdt.to_str().unwrap(),
        "--eth-fixture", eth_fx_usdt.to_str().unwrap(),
        "--now", "1700000000",
    ]));
    assert!(ok, "tick usdt failed: {err}");
    let tick_usdt: Value = serde_json::from_str(&tick_usdt_out).unwrap();
    assert_eq!(tick_usdt["swap_terms"]["eth"]["asset"], json!("usdt"));
    assert_eq!(tick_usdt["swap_terms"]["eth"]["token"], json!(local_usdt_hex));

    let noid_fx_eth = dir.path().join("noid-eth.fx.json");
    let eth_fx_eth = dir.path().join("eth-eth.fx.json");
    std::fs::write(&noid_fx_eth, serde_json::to_string(&minimal_noid_fixture(&eth_pub)).unwrap()).unwrap();
    std::fs::write(&eth_fx_eth, serde_json::to_string(&minimal_eth_fixture(CONTRACT_ADDR, None, &[0x60, 0x01])).unwrap()).unwrap();
    let (ok, tick_eth_out, err) = run(bin().args([
        "tick", a_eth.to_str().unwrap(),
        "--noid-fixture", noid_fx_eth.to_str().unwrap(),
        "--eth-fixture", eth_fx_eth.to_str().unwrap(),
        "--now", "1700000000",
    ]));
    assert!(ok, "tick eth failed: {err}");
    let tick_eth: Value = serde_json::from_str(&tick_eth_out).unwrap();
    assert!(tick_eth["swap_terms"]["eth"].get("asset").is_none(), "native ETH tick swap_terms.eth must omit asset: {}", tick_eth["swap_terms"]["eth"]);
    assert!(tick_eth["swap_terms"]["eth"].get("token").is_none(), "native ETH tick swap_terms.eth must omit token: {}", tick_eth["swap_terms"]["eth"]);
}

#[test]
fn reuse_pending_and_dropped_erc20_lock_resend_preserve_asset_and_token() {
    let secret = Secret::from_bytes(seq_bytes(49));
    let pub_usdc = example_public_erc20(&secret, ProfileName::Rehearsal, ContractVersion::V1, EthAsset::Usdc);
    let now = 1_700_000_000u64;

    let mut bob = example_bob_file(pub_usdc.clone(), now).unwrap();
    bob.record_client_r_selftest(example_selftest(&pub_usdc, now), now).unwrap();
    let inst = NoidInstance { slot_index: 5, creation_id: 1, amount_micronoid: pub_usdc.params.amount_micronoid };
    bob.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    let noid = NoidObservation {
        observed_at: Some(now + 10),
        tip: 300_025,
        next_call_height: 300_026,
        tip_time: Some(now + 10),
        epoch_anchor: Some([0x77; 32]),
        fee_estimate_1_1: Some(6_000),
        fee_floor: Some(5_800),
        instance: Some(inst.clone()),
        instance_matches_opening: Some(true),
        active_authority: Some(pub_usdc.claim_authority.clone()),
        instances: vec![NoidInstanceStatus {
            instance: inst.clone(),
            matches_opening: Some(true),
            active_authority: Some(pub_usdc.claim_authority.clone()),
        }],
        instance_count: 1,
        single_node_ok: true,
        ..Default::default()
    };
    let eth = EthObservation {
        observed_at: Some(now + 10),
        chain_id: Some(31_337),
        contract_code_hash: Some(HTLC_POSEIDON_ERC20_CODE_HASH),
        latest_block: 100,
        latest_timestamp: now + 10,
        finalized_block: Some(90),
        finalized_timestamp: Some(now + 10),
        word_scan: WordScan::Complete,
        signer_nonce_latest: Some(0),
        signer_nonce_pending: Some(0),
        single_node_ok: true,
        ..Default::default()
    };

    // 1. Crash-recovery reuse_pending via Runner::tick: Bob had an unresolved PendingAction("lock_eth") with t_reveal = now + 600.
    struct RecordExec(Option<Action>);
    impl swap_cli::engine::Executor for RecordExec {
        fn execute(
            &mut self,
            _file: &SwapFile,
            action: &Action,
            _now: u64,
        ) -> Result<Option<swap_cli::state::Event>, swap_cli::engine::ExecError> {
            self.0 = Some(action.clone());
            Ok(None)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let bob_path = dir.path().join("bob-reuse.swap.json");
    let t0 = now + 600;
    bob.pending_action = Some(swap_cli::swapfile::PendingAction {
        kind: "lock_eth".into(),
        detail: json!({ "t_reveal": t0 }),
        created_at: now,
        attempt: 1,
        maybe_sent: false,
    });
    let mut runner = swap_cli::engine::Runner::create(bob.clone(), bob_path, RecordExec(None)).unwrap();
    let report = runner.tick(&noid, &eth, now + 10).unwrap();
    let expected_action = Action::LockEth {
        hashlock: pub_usdc.hashlock,
        t_reveal: t0,
        receiver: pub_usdc.params.eth.alice_receiver,
        amount_wei: pub_usdc.params.eth.amount_wei,
        asset: EthAsset::Usdc,
        token: Some(LOCAL_USDC),
    };
    assert_eq!(report.action, expected_action, "reuse_pending must preserve ERC-20 asset, token, and recorded t_reveal: {report:?}");
    assert_eq!(runner.executor.0, Some(expected_action));
    assert!(report.notes.iter().any(|n| n.contains("resending the pending lock")), "{:?}", report.notes);

    // 2. Dropped LockSubmitted resend path also preserves ERC-20 asset, token, and t_reveal.
    bob.pending_action = None;
    bob.phase = Phase::Bob(BobPhase::LockSubmitted {
        instance: inst,
        t_reveal: t0,
        amount_wei: pub_usdc.params.eth.amount_wei,
        tx_hash: None,
        submitted_at: now.saturating_sub(ProfileName::Rehearsal.gates().tx_grace_s + 20),
    });
    bob.apply(&swap_cli::state::Event::EthLockDropped, now + 10).unwrap();
    let dec2 = decide(&bob, &noid, &eth, now + 10);
    assert_eq!(
        dec2.action,
        Action::LockEth {
            hashlock: pub_usdc.hashlock,
            t_reveal: t0,
            receiver: pub_usdc.params.eth.alice_receiver,
            amount_wei: pub_usdc.params.eth.amount_wei,
            asset: EthAsset::Usdc,
            token: Some(LOCAL_USDC),
        },
        "dropped LockSubmitted resend must preserve ERC-20 asset and token: {dec2:?}"
    );
}

// =========================================================================
// 7. Audit Fix Track F2 Regressions (A2-#1, A2-#3, A2-#4)
// =========================================================================

#[test]
fn poseidon_prelock_blocker_rejects_stale_wrong_chain_wrong_codehash_and_lagging_second_eth_node() {
    let secret = Secret::from_bytes(seq_bytes(50));
    let now = 1_700_000_000u64;

    // --- Production profile (chain_id = 1, MAINNET_USDT) ---
    let pub_prod = example_public_erc20(&secret, ProfileName::Production, ContractVersion::V1, EthAsset::Usdt);
    let mut bob = example_bob_file(pub_prod.clone(), now).unwrap();
    bob.record_client_r_selftest(example_selftest(&pub_prod, now), now).unwrap();
    let inst = NoidInstance { slot_index: 5, creation_id: 1, amount_micronoid: pub_prod.params.amount_micronoid };
    bob.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    let make_noid = |p: &SwapPublic| {
        let g = p.params.profile.gates();
        let mut prod = ProducerSummary::synthetic(300_025, g.producer_window_long, g.producer_window_short, now, 300, 450);
        prod.second = SecondCheck::Agrees { height: 300_022, sampled: 64 };
        let one = NoidObservation {
            observed_at: Some(now),
            tip: 300_025,
            next_call_height: 300_026,
            tip_time: Some(now),
            epoch_anchor: Some([0x77; 32]),
            fee_estimate_1_1: Some(6_000),
            fee_floor: Some(5_800),
            instance: Some(inst.clone()),
            instance_matches_opening: Some(true),
            active_authority: Some(p.claim_authority.clone()),
            instances: vec![NoidInstanceStatus {
                instance: inst.clone(),
                matches_opening: Some(true),
                active_authority: Some(p.claim_authority.clone()),
            }],
            instance_count: 1,
            ..Default::default()
        };
        let mut n = one.clone();
        n.producers = Some(prod);
        n.second = Some(Box::new(one));
        n
    };
    let make_eth_one = |chain_id: u64| EthObservation {
        observed_at: Some(now),
        chain_id: Some(chain_id),
        contract_code_hash: Some(HTLC_POSEIDON_ERC20_CODE_HASH),
        latest_block: 100,
        latest_timestamp: now,
        finalized_block: Some(90),
        finalized_timestamp: Some(now),
        word_scan: WordScan::Complete,
        signer_nonce_latest: Some(0),
        signer_nonce_pending: Some(0),
        ..Default::default()
    };

    let noid = make_noid(&pub_prod);
    let eth_healthy = || {
        let mut e = make_eth_one(1);
        e.second = Some(Box::new(make_eth_one(1)));
        e
    };

    // Baseline: healthy primary + healthy second -> LockEth offered.
    let dec = decide(&bob, &noid, &eth_healthy(), now);
    let t_reveal = match dec.action {
        Action::LockEth { asset: EthAsset::Usdt, token: Some(tok), t_reveal, .. } if tok == MAINNET_USDT => t_reveal,
        other => panic!("expected baseline LockEth on healthy second eth node, got {other:?}"),
    };

    // Helper asserting that mutating eth.second blocks LockEth on BOTH initial lock (FundingFinal)
    // and dropped-lock re-send (LockSubmitted + EthLockDropped).
    let mut bob_resend = bob.clone();
    bob_resend.phase = Phase::Bob(BobPhase::LockSubmitted {
        instance: inst.clone(),
        t_reveal,
        amount_wei: pub_prod.params.eth.amount_wei,
        tx_hash: None,
        submitted_at: now.saturating_sub(ProfileName::Production.gates().tx_grace_s + 20),
    });
    bob_resend.apply(&swap_cli::state::Event::EthLockDropped, now).unwrap();

    let assert_second_blocks = |label: &str, mutate: fn(&mut EthObservation), needle: &str| {
        let mut e = eth_healthy();
        mutate(e.second.as_mut().unwrap());
        let d1 = decide(&bob, &noid, &e, now);
        assert!(
            matches!(&d1.action, Action::Wait { reason } if reason.contains(needle)),
            "initial lock ({label}) must Wait containing {needle:?}, got {:?}",
            d1.action
        );
        let d2 = decide(&bob_resend, &noid, &e, now);
        assert!(
            matches!(&d2.action, Action::Wait { reason } if reason.contains(needle)),
            "dropped-lock resend ({label}) must Wait containing {needle:?}, got {:?}",
            d2.action
        );
    };

    // 1. Stale or missing observed_at on eth.second.
    assert_second_blocks("observed_at None", |s| s.observed_at = None, "observed_at unknown");
    assert_second_blocks(
        "observed_at stale",
        |s| s.observed_at = Some(1_700_000_000u64 - MAX_OBSERVATION_AGE_S - 1),
        "stale",
    );
    // 2. Wrong or missing chain_id on eth.second.
    assert_second_blocks("chain_id None", |s| s.chain_id = None, "chain_id unknown");
    assert_second_blocks("chain_id wrong", |s| s.chain_id = Some(11_155_111), "chain 11155111");
    // 3. Wrong or missing contract_code_hash on eth.second.
    assert_second_blocks("code_hash None", |s| s.contract_code_hash = None, "contract_code_hash unknown");
    assert_second_blocks(
        "code_hash wrong",
        |s| s.contract_code_hash = Some(HTLC_POSEIDON_V2_CODE_HASH),
        "other code",
    );
    // 4. Non-rehearsal: missing (0) or lagging latest_timestamp on eth.second.
    assert_second_blocks("latest_timestamp 0", |s| s.latest_timestamp = 0, "latest_timestamp unknown");
    assert_second_blocks(
        "latest_timestamp lagging",
        |s| s.latest_timestamp = 1_700_000_000u64 - MAX_ETH_HEAD_LAG_S - 1,
        "lags",
    );

    // 5. Swap file with unpinned code_hash (None) is rejected in poseidon_prelock_blocker as well.
    let mut bob_unpinned = bob.clone();
    bob_unpinned.public.params.eth.code_hash = None;
    let d_unpinned = decide(&bob_unpinned, &noid, &eth_healthy(), now);
    assert!(
        matches!(&d_unpinned.action, Action::Wait { reason } if reason.contains("no HTLC code hash is pinned")),
        "unpinned swap file must block in poseidon_prelock_blocker: {:?}",
        d_unpinned.action
    );

    // --- Rehearsal profile: head-time lag is skipped (local automine), but stale/chain/code_hash still block ---
    let pub_reh = example_public_erc20(&secret, ProfileName::Rehearsal, ContractVersion::V1, EthAsset::Usdt);
    let mut bob_reh = example_bob_file(pub_reh.clone(), now).unwrap();
    bob_reh.record_client_r_selftest(example_selftest(&pub_reh, now), now).unwrap();
    bob_reh.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });
    let noid_reh = make_noid(&pub_reh);
    let mut eth_reh = make_eth_one(31_337);
    let mut sec_reh = make_eth_one(31_337);
    sec_reh.latest_timestamp = now - MAX_ETH_HEAD_LAG_S - 100; // idle local automine
    eth_reh.second = Some(Box::new(sec_reh));
    assert_eq!(
        decide(&bob_reh, &noid_reh, &eth_reh, now).action.kind(),
        "lock_eth",
        "rehearsal must skip second node head-lag check"
    );
    eth_reh.second.as_mut().unwrap().latest_timestamp = 0;
    assert_eq!(
        decide(&bob_reh, &noid_reh, &eth_reh, now).action.kind(),
        "lock_eth",
        "rehearsal must skip second node latest_timestamp == 0 check"
    );
    // Yet wrong chain_id or wrong code_hash on second node MUST still block under rehearsal!
    eth_reh.second.as_mut().unwrap().chain_id = Some(1);
    assert!(
        matches!(&decide(&bob_reh, &noid_reh, &eth_reh, now).action, Action::Wait { reason } if reason.contains("chain 1")),
        "rehearsal must still reject wrong chain_id on eth.second"
    );
    eth_reh.second.as_mut().unwrap().chain_id = Some(31_337);
    eth_reh.second.as_mut().unwrap().contract_code_hash = Some(HTLC_CODE_HASH);
    assert!(
        matches!(&decide(&bob_reh, &noid_reh, &eth_reh, now).action, Action::Wait { reason } if reason.contains("other code")),
        "rehearsal must still reject wrong contract_code_hash on eth.second"
    );
}

#[test]
fn abort_eth_blocker_verifies_chain_id_and_code_hash_on_primary_and_second_eth_nodes() {
    let secret = Secret::from_bytes(seq_bytes(51));
    let pub_usdt = example_public_erc20(&secret, ProfileName::Production, ContractVersion::V1, EthAsset::Usdt);
    let now = 1_700_000_000u64;

    let mut bob = example_bob_file(pub_usdt.clone(), now).unwrap();
    bob.record_client_r_selftest(example_selftest(&pub_usdt, now), now).unwrap();
    let inst = NoidInstance { slot_index: 5, creation_id: 1, amount_micronoid: pub_usdt.params.amount_micronoid };
    bob.phase = Phase::Bob(BobPhase::FundingFinal { instance: inst.clone(), final_at_tip: 300_020 });

    let make_noid = |tip: u64, t: u64| {
        let g = ProfileName::Production.gates();
        let mut prod = ProducerSummary::synthetic(tip, g.producer_window_long, g.producer_window_short, t, 300, 450);
        prod.second = SecondCheck::Agrees { height: tip.saturating_sub(3), sampled: 64 };
        let one = NoidObservation {
            observed_at: Some(t),
            tip,
            next_call_height: tip + 1,
            tip_time: Some(t),
            epoch_anchor: Some([0x77; 32]),
            fee_estimate_1_1: Some(6_000),
            fee_floor: Some(5_800),
            instance: Some(inst.clone()),
            instance_matches_opening: Some(true),
            active_authority: Some(pub_usdt.claim_authority.clone()),
            instances: vec![NoidInstanceStatus {
                instance: inst.clone(),
                matches_opening: Some(true),
                active_authority: Some(pub_usdt.claim_authority.clone()),
            }],
            instance_count: 1,
            ..Default::default()
        };
        let mut n = one.clone();
        n.producers = Some(prod);
        n.second = Some(Box::new(one));
        n
    };
    let make_eth_one = |t: u64| EthObservation {
        observed_at: Some(t),
        chain_id: Some(1),
        contract_code_hash: Some(HTLC_POSEIDON_ERC20_CODE_HASH),
        latest_block: 100,
        latest_timestamp: t,
        finalized_block: Some(90),
        finalized_timestamp: Some(t),
        word_scan: WordScan::Complete,
        signer_nonce_latest: Some(0),
        signer_nonce_pending: Some(0),
        ..Default::default()
    };
    let make_eth = |t: u64| {
        let mut e = make_eth_one(t);
        e.second = Some(Box::new(make_eth_one(t)));
        e
    };

    // 1. Decide lock_eth, cancel it after min_cancel_age_s, then advance past abort_after_cancel_s and past lock-by.
    let out = tick_apply(&mut bob, &make_noid(300_025, now), &make_eth(now), now, true).unwrap();
    assert_eq!(out.decision.action.kind(), "lock_eth", "{out:?}");
    let cancel_t = now + ProfileName::Production.gates().min_cancel_age_s + 5;
    cancel_intent_checked(&mut bob, &make_noid(300_026, cancel_t), &make_eth(cancel_t), cancel_t, true).unwrap();

    let late_t = cancel_t + ProfileName::Production.gates().abort_after_cancel_s + 10;
    let late_tip = pub_usdt.params.deadline_height - 1;
    let noid_late = make_noid(late_tip, late_t);

    // 2. Every primary or second node chain_id / contract_code_hash anomaly MUST block recording Aborted!
    let cases: &[(&str, fn(&mut EthObservation), &str)] = &[
        ("primary chain_id None", |e| e.chain_id = None, "first Ethereum node's chain id is unknown"),
        ("primary chain_id wrong", |e| e.chain_id = Some(11_155_111), "first Ethereum node is on chain 11155111"),
        ("primary code_hash None", |e| e.contract_code_hash = None, "first Ethereum node's contract code hash is unknown"),
        ("primary code_hash wrong", |e| e.contract_code_hash = Some(HTLC_POSEIDON_V2_CODE_HASH), "first Ethereum node shows other code"),
        ("second chain_id None", |e| e.second.as_mut().unwrap().chain_id = None, "second Ethereum node's chain id is unknown"),
        ("second chain_id wrong", |e| e.second.as_mut().unwrap().chain_id = Some(31_337), "second Ethereum node is on chain 31337"),
        ("second code_hash None", |e| e.second.as_mut().unwrap().contract_code_hash = None, "second Ethereum node's contract code hash is unknown"),
        ("second code_hash wrong", |e| e.second.as_mut().unwrap().contract_code_hash = Some(HTLC_CODE_HASH), "second Ethereum node shows other code"),
    ];
    for (label, mutate, needle) in cases {
        let mut bob_try = bob.clone();
        let mut eth_bad = make_eth(late_t);
        mutate(&mut eth_bad);
        let out = tick_apply(&mut bob_try, &noid_late, &eth_bad, late_t, true).unwrap();
        assert_eq!(bob_try.phase.name(), "funding_final", "{label}: must NOT abort: {out:?}");
        assert!(
            matches!(&out.decision.action, Action::Wait { reason } if reason.contains(needle)),
            "{label}: expected Wait containing {needle:?}, got {:?}",
            out.decision.action
        );
        assert!(
            out.decision.notes.iter().any(|n| n.contains("abort not recorded") && n.contains(needle)),
            "{label}: expected note containing {needle:?}, got {:?}",
            out.decision.notes
        );
    }

    // 3. Unpinned swap file (eth.code_hash == None) also blocks abort.
    let mut bob_unpinned = bob.clone();
    bob_unpinned.public.params.eth.code_hash = None;
    let out_unpinned = tick_apply(&mut bob_unpinned, &noid_late, &make_eth(late_t), late_t, true).unwrap();
    assert_eq!(bob_unpinned.phase.name(), "funding_final", "unpinned code_hash must block abort: {out_unpinned:?}");
    assert!(
        matches!(&out_unpinned.decision.action, Action::Wait { reason } if reason.contains("no HTLC code hash is pinned")),
        "unpinned code_hash Wait mismatch: {:?}",
        out_unpinned.decision.action
    );

    // 4. Both nodes report pinned chain_id and contract_code_hash and empty locks -> abort cleanly recorded.
    let mut bob_ok = bob;
    let out_ok = tick_apply(&mut bob_ok, &noid_late, &make_eth(late_t), late_t, true).unwrap();
    assert_eq!(bob_ok.phase.name(), "aborted", "healthy dual nodes with no lock must allow abort: {out_ok:?}");
}

#[test]
fn cli_refuses_eth_amount_units_without_explicit_eth_asset() {
    let dir = tempfile::tempdir().unwrap();
    let cast = Cast::new();
    let pass = "correct horse battery staple";
    let contract_hex = hex0x(&CONTRACT_ADDR);
    let alice_eth_hex = hex0x(&ALICE_ETH);
    let bob_eth_hex = hex0x(&BOB_ETH);
    let reg = |name: &str| dir.path().join(name).to_str().unwrap().to_string();

    let base_alice = [
        "--profile", "rehearsal",
        "--alice", &cast.alice.to_bech32(),
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--fee-estimate", "5800",
        "--h-create", "300000",
        "--eth-contract", &contract_hex,
        "--eth-chain-id", "31337",
        "--eth-receiver", &alice_eth_hex,
        "--eth-sender", &bob_eth_hex,
        "--fast-kdf",
    ];

    // 1. new-alice with --eth-amount-units 25000000 and NO --eth-asset MUST be refused
    //    (prevents silently creating a native ETH swap for 25,000,000 wei when operator forgets --eth-asset usdt).
    let a_bad = dir.path().join("alice-missing-asset.swap.json");
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", a_bad.to_str().unwrap(), "--registry", &reg("a-bad.txt"), "--eth-lock-kind", "poseidon", "--eth-amount-units", "25000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(!ok, "new-alice --eth-amount-units without --eth-asset must fail");
    assert!(
        err.contains("--eth-amount-units") && err.contains("--eth-asset"),
        "expected error naming --eth-amount-units and --eth-asset: {err}"
    );
    assert!(!a_bad.exists(), "refused new-alice must not write swap file");

    // 2. Positive control: explicit --eth-asset eth with --eth-amount-units 10000000000000000 succeeds.
    let a_explicit_eth = dir.path().join("alice-explicit-eth.swap.json");
    let (ok, eth_bundle_str, err) = run(bin()
        .args(["new-alice", "--out", a_explicit_eth.to_str().unwrap(), "--registry", &reg("a-eth.txt"), "--eth-lock-kind", "poseidon", "--eth-asset", "eth", "--eth-amount-units", "10000000000000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(ok, "new-alice with explicit --eth-asset eth --eth-amount-units should succeed: {err}");
    let eth_pub: SwapPublic = serde_json::from_str(&eth_bundle_str).unwrap();
    assert_eq!(eth_pub.params.eth.asset, EthAsset::Eth);
    assert_eq!(eth_pub.params.eth.amount_wei, 10_000_000_000_000_000);

    // 3. new-bob with --eth-amount-units and NO --eth-asset MUST also be refused.
    let bundle_path = dir.path().join("eth-bundle.json");
    std::fs::write(&bundle_path, &eth_bundle_str).unwrap();
    let b_bad = dir.path().join("bob-missing-asset.swap.json");
    let (ok, _, err) = run(bin().args([
        "new-bob",
        "--bundle", bundle_path.to_str().unwrap(),
        "--out", b_bad.to_str().unwrap(),
        "--registry", &reg("b-bad.txt"),
        "--profile", "rehearsal",
        "--bob", &cast.bob.to_bech32(),
        "--amount", "10000000",
        "--eth-chain-id", "31337",
        "--eth-contract", &contract_hex,
        "--eth-lock-kind", "poseidon",
        "--eth-amount-units", "25000000",
        "--eth-sender", &bob_eth_hex,
    ]));
    assert!(!ok, "new-bob --eth-amount-units without --eth-asset must fail");
    assert!(
        err.contains("--eth-amount-units") && err.contains("--eth-asset"),
        "expected new-bob error naming --eth-amount-units and --eth-asset: {err}"
    );
    assert!(!b_bad.exists(), "refused new-bob must not write swap file");

    // 4. Legacy v0.2.x native ETH invocation (--eth-amount-wei without --eth-asset) still succeeds.
    let a_legacy = dir.path().join("alice-legacy-wei.swap.json");
    let (ok, _, err) = run(bin()
        .args(["new-alice", "--out", a_legacy.to_str().unwrap(), "--registry", &reg("a-legacy.txt"), "--eth-lock-kind", "poseidon", "--eth-amount-wei", "10000000000000000"])
        .args(base_alice)
        .env("SWAP_PASSPHRASE", pass));
    assert!(ok, "legacy --eth-amount-wei without --eth-asset must remain backwards-compatible: {err}");
}

