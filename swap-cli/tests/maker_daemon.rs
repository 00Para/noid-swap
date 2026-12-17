//! Comprehensive offline unit, adversarial, and CLI integration tests for
//! Priority 2 Workstream B: Headless Automated Market Maker Daemon (`swap-cli maker`),
//! including full regression coverage for all 18 Priority 2 adversarial audit findings.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use htlc_harness::mm_vault::{build_mm_vault, MIN_CONTINUING_PAYMENT_FEE_BASE};
use noid_poseidon2b::primitives::Address;
use serde_json::{json, Value};
use swap_cli::btc_params::{
    BtcNetwork, BTC_MAINNET, BTC_MAINNET_ENABLED, BTC_MAINNET_GENESIS, BTC_SIGNET,
    BTC_SIGNET_GENESIS,
};
use swap_cli::btckey;
use swap_cli::maker::cli::{
    scrub_sensitive_urls, write_quotes_snapshot, write_quotes_snapshot_with_config,
};
use swap_cli::maker::config::{
    MakerAsset, MakerChain, MakerConfig, MakerMode, MakerRiskLimits, MarketConfig, MmVaultConfig,
    MAKER_CONFIG_VERSION,
};
use swap_cli::maker::daemon::{
    ChainHealth, LiveAuthorization, MakerEngine, MakerTickInputs, MakerTickReport,
};
use swap_cli::maker::pricing::{
    compute_quote_ladder, compute_quote_ladder_detailed, mul_div_u128, parse_decimal_e8,
    parse_safetrade_prices_json, validate_price_breakers, HttpPriceFeed, LadderContext, PriceFeed,
    PricePair, QuoteLevel, QuoteSide, ReferencePrices,
};
use swap_cli::maker::state::{
    ActiveQuoteRecord, MakerState, OpenMakerSwap, MAKER_STATE_VERSION, MAX_STATE_FILE_BYTES,
};
use swap_cli::maker::{
    is_pinned_eth_erc20_htlc_code_hash, is_pinned_eth_htlc_code_hash_for_chain,
    poll_btc_chain_health, poll_eth_chain_health, poll_eth_chain_health_for_plan,
    poll_sol_chain_health, validate_btc_esplora_url, BtcEsploraSource, EthHtlcCheckPlan,
    DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR, DEFAULT_ETH_SEPOLIA_HTLC_ADDR, MIN_NOID_DUST_MICRO,
    PINNED_ETH_MAINNET_ERC20_HTLC_ADDR, PINNED_ETH_MAINNET_HTLC_ADDR, PRICE_SCALE,
};
use swap_cli::params::{HTLC_CODE_HASH, HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH};
use swap_cli::sol_params::{
    BPF_LOADER_UPGRADEABLE_ID, BPF_LOADER_UPGRADEABLE_ID_B58, DEVNET_GENESIS_HASH,
    MAINNET_GENESIS_HASH, SOLANA_RENT_EXEMPT_ZERO_BYTES,
};
use swap_cli::solkey::pubkey_b58;
use swap_cli::swapfile::SwapLock;
use swap_cli::watch::sol::encode_base64;
use swap_cli::watch::ScriptedRpc;
use tempfile::TempDir;

const SPENDING_KEY_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const RECOVERY_KEY_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const PAYOUT_KEY_HEX: &str = "3333333333333333333333333333333333333333333333333333333333333333";
const NOW_UNIX: u64 = 1_760_000_000;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_swap-cli")
}

fn run_cli(args: &[&str]) -> (bool, String, String) {
    let out = Command::new(bin())
        .args(args)
        .output()
        .expect("spawn swap-cli");
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    )
}

fn sample_vault_config() -> MmVaultConfig {
    MmVaultConfig {
        spending_key_hex: SPENDING_KEY_HEX.to_string(),
        recovery_key_hex: RECOVERY_KEY_HEX.to_string(),
        payout_recipient_hex: None,
        start_height: 300_000,
        period_blocks: 2_880,
        budget_micronoid: 10_000_000_000,    // 10,000 NOID
        max_payout_micronoid: 5_000_000_000, // 5,000 NOID
        max_fee_micronoid: 26_500,           // 8x occupancy fee
        min_retained_micronoid: 1_000_000,   // 1 NOID
        recover_at: 300_000 + 2_880 * 30,
        expected_claim_fee_micronoid: 26_500,
    }
}

fn sample_config(chain: MakerChain, asset: MakerAsset) -> MakerConfig {
    let vault = sample_vault_config();
    let risk = MakerRiskLimits::default_for_vault(&vault, chain.is_mainnet());
    let markets = vec![MarketConfig::default_for(chain, asset, 10_000_000_000)];
    let cfg = MakerConfig {
        version: MAKER_CONFIG_VERSION,
        mode: MakerMode::DryRun,
        mm_vault: vault,
        risk,
        markets,
        quote_ttl_secs: 300,
        max_consecutive_errors: 5,
        btc_pubkey: None,
        btc_address: None,
        mm_vault_shards: Vec::new(),
    };
    cfg.validate().expect("sample_config valid");
    cfg
}

fn sample_prices(observed_at: u64) -> ReferencePrices {
    ReferencePrices {
        observed_at,
        max_observed_at: observed_at,
        venue: "safetrade".to_string(),
        noid_usd: PricePair::new(12_000_000, 12_040_000).unwrap(), // $0.1200 / $0.1204 (mid $0.1202)
        eth_usd: Some(PricePair::new(250_000_000_000, 250_500_000_000).unwrap()), // $2500 / $2505
        sol_usd: Some(PricePair::new(15_000_000_000, 15_050_000_000).unwrap()),   // $150 / $150.50
        btc_usd: Some(PricePair::new(9_500_000_000_000, 9_510_000_000_000).unwrap()), // $95,000 / $95,100
        usdt_usd: PricePair::usd_peg(),
        usdc_usd: PricePair::usd_peg(),
        usdt_usd_observed: true,
        usdc_usd_observed: true,
        usdt_quoted_without_usd_peg: false,
    }
}

fn healthy_tick_inputs(chain: MakerChain, tip: u64) -> MakerTickInputs {
    MakerTickInputs {
        now_unix: NOW_UNIX,
        noid_tip: tip,
        noid_dual_ok: true,
        noid_dual_issues: Vec::new(),
        preflight_ok: true,
        preflight_issues: Vec::new(),
        t21_top_producer_share_bps: Some(2_000),
        t21_producer_marker_tripped: false,
        chain_health: vec![ChainHealth {
            chain,
            dual_rpc_ok: true,
            program_immutable_ok: true,
            issues: Vec::new(),
        }],
        price_result: Ok(sample_prices(NOW_UNIX - 10)),
        kill_switch_active: false,
        proof_pool_ready_count: Some(4),
        // v0.8.0 P1-5: live Ethereum quoting needs a fresh gas price (1 gwei)
        eth_gas: chain.is_eth().then_some(swap_cli::maker::pricing::GasQuote { gas_price_wei: 1_000_000_000, observed_at: NOW_UNIX - 5, l1_data_fee_wei: None }),
    }
}

fn write_noid_fixture_with_headers(
    path: &Path,
    tip: u64,
    best_hash: &str,
    synced: bool,
    peers: u64,
    extra_headers: &[(u64, &str)],
) {
    let mut calls = vec![
        json!({ "method": "paranoid_blockCount", "params": [], "result": tip }),
        json!({
            "method": "paranoid_getContractProtocol",
            "params": [],
            "result": {
                "tip_height": tip,
                "activation_height": 279_370u64,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30u64,
                "abi_version": 3u16,
                "instructions": 16usize,
                "persistent_registers": 2usize,
                "classes": [
                    { "class": "default", "pages": 1usize, "live_inputs": 1usize, "contract_calls": 1usize }
                ]
            }
        }),
        json!({ "method": "paranoid_getPeerCount", "params": [], "result": peers }),
        json!({
            "method": "paranoid_getNodeStatus",
            "params": [],
            "result": {
                "synced": synced,
                "testnet": false,
                "isolated_mining": false,
                "p2p_healthy": peers > 0,
                "p2p_connected_peers": peers,
                "p2p_dispatchable_peers": peers
            }
        }),
        json!({
            "method": "paranoid_getChainInfo",
            "params": [],
            "result": {
                "height": tip,
                "best_hash": best_hash,
                "active_slot_count": 1000u64,
                "log_slots": 24u32
            }
        }),
    ];
    for &(h, hash) in extra_headers {
        calls.push(json!({
            "method": "paranoid_getBlockHeader",
            "params": [h],
            "result": {
                "height": h,
                "hash": hash,
                // The preflight judges the tip header against the REAL wall clock (not `--now`), so the fixture's header time
                // is the real clock too; a hard-coded date would age out of the freshness window and fail every later run.
                "timestamp": std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(NOW_UNIX)
                    .saturating_sub(10)
            }
        }));
    }
    let fixture = json!({
        "description": "maker_daemon test fixture",
        "calls": calls
    });
    std::fs::write(path, serde_json::to_vec_pretty(&fixture).unwrap()).unwrap();
}

fn write_noid_fixture(path: &Path, tip: u64, best_hash: &str, synced: bool, peers: u64) {
    write_noid_fixture_with_headers(path, tip, best_hash, synced, peers, &[]);
}

fn write_price_fixture(path: &Path, observed_at: u64, noid_bid: &str, noid_ask: &str) {
    let payload = json!({
        "observed_at": observed_at,
        "venue": "safetrade",
        "noid_usd": { "bid": noid_bid, "ask": noid_ask },
        "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
        "sol_usd": { "bid": "150.00", "ask": "150.50" },
        "usdt_usd": { "bid": "0.9998", "ask": "1.0002" },
        "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
    });
    std::fs::write(path, serde_json::to_vec_pretty(&payload).unwrap()).unwrap();
}

fn write_chain_health_fixture(path: &Path, entries: &[ChainHealth]) {
    std::fs::write(path, serde_json::to_vec_pretty(entries).unwrap()).unwrap();
}

// =========================================================================
// 1. Config & Protocol Guard Tests
// =========================================================================

#[test]
fn config_rejects_unknown_fields_and_invalid_version() {
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let mut v = serde_json::to_value(&cfg).unwrap();
    v["rogue_field"] = json!(true);
    let err = serde_json::from_value::<MakerConfig>(v)
        .unwrap_err()
        .to_string();
    assert!(err.contains("unknown field"), "{err}");

    let mut bad_ver = cfg.clone();
    bad_ver.version = 2;
    assert!(bad_ver.validate().unwrap_err().contains("version"));

    let mut v2 = serde_json::to_value(&cfg).unwrap();
    v2["risk"]["bypass_f5"] = json!(true);
    let err2 = serde_json::from_value::<MakerConfig>(v2)
        .unwrap_err()
        .to_string();
    assert!(err2.contains("unknown field"), "{err2}");
}

#[test]
fn config_mm_vault_delegates_to_protocol_guard() {
    let base = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = base.validate().unwrap();
    let compiled = build_mm_vault(&params).unwrap();
    assert!(compiled.root_address().to_bech32().starts_with("o1"));

    let mut with_bech32 = base.clone();
    with_bech32.mm_vault.spending_key_hex = Address([0x11; 32]).to_bech32();
    with_bech32.mm_vault.recovery_key_hex = Address([0x22; 32]).to_bech32();
    with_bech32.mm_vault.payout_recipient_hex = Some(PAYOUT_KEY_HEX.to_string());
    assert!(with_bech32.validate().is_ok());

    let mut bad = base.clone();
    bad.mm_vault.spending_key_hex = "00".repeat(32);
    assert!(bad.validate().unwrap_err().contains("all-zero"));

    let mut bad = base.clone();
    bad.mm_vault.recovery_key_hex = SPENDING_KEY_HEX.to_string();
    assert!(bad.validate().unwrap_err().contains("recovery_key"));

    let mut bad = base.clone();
    bad.mm_vault.payout_recipient_hex = Some(SPENDING_KEY_HEX.to_string());
    assert!(bad.validate().unwrap_err().contains("payout_recipient"));

    let mut bad = base.clone();
    bad.mm_vault.max_fee_micronoid = MIN_CONTINUING_PAYMENT_FEE_BASE - 1;
    bad.mm_vault.expected_claim_fee_micronoid = MIN_CONTINUING_PAYMENT_FEE_BASE - 1;
    assert!(bad
        .validate()
        .unwrap_err()
        .contains("minimum continuing payment fee"));

    let mut bad = base.clone();
    bad.mm_vault.min_retained_micronoid = bad.mm_vault.max_fee_micronoid;
    assert!(bad
        .validate()
        .unwrap_err()
        .contains("min_retained_micronoid"));

    let mut bad = base.clone();
    bad.mm_vault.recover_at = bad.mm_vault.start_height;
    assert!(bad.validate().unwrap_err().contains("recover_at"));

    let mut bad = base.clone();
    bad.mm_vault.recover_at = u64::MAX;
    assert!(bad.validate().unwrap_err().contains("overflow"));

    let mut bad = base.clone();
    bad.mm_vault.expected_claim_fee_micronoid = bad.mm_vault.max_fee_micronoid + 1;
    assert!(bad
        .validate()
        .unwrap_err()
        .contains("expected_claim_fee_micronoid"));

    let mut bad = base;
    bad.mm_vault.expected_claim_fee_micronoid = 5_000;
    assert!(bad
        .validate()
        .unwrap_err()
        .contains("minimum continuing payment fee"));
}

#[test]
fn config_asset_chain_allowlists_and_solana_mainnet_fail_closed() {
    let mut sol_main = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    sol_main.markets[0].chain = MakerChain::SolMainnet;
    sol_main.risk.require_dual_rpc = true;
    // Wrong pinned program ID on sol-mainnet MUST be rejected.
    sol_main.risk.sol_pinned_program_id = Some("5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU".into());
    let err = sol_main.validate().unwrap_err();
    assert!(
        err.contains("does not match compiled SOL_MAINNET pin"),
        "{err}"
    );
    // Matching compiled SOL_MAINNET pin succeeds cleanly for SOL, USDT, and USDC.
    sol_main.risk.sol_pinned_program_id = Some("28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW".into());
    for asset in [MakerAsset::Sol, MakerAsset::Usdt, MakerAsset::Usdc] {
        sol_main.markets[0].asset = asset;
        assert!(sol_main.validate().is_ok(), "sol-mainnet {asset} should validate");
    }

    for chain in [MakerChain::SolDevnet, MakerChain::SolRehearsal] {
        let mut cfg = sample_config(MakerChain::EthRehearsal, MakerAsset::Eth);
        cfg.markets[0].chain = chain;
        cfg.markets[0].asset = MakerAsset::Usdt;
        let err = cfg.validate().unwrap_err();
        assert!(err.contains("USDT"), "expected USDT refusal on {chain}: {err}");
    }

    // v0.3.0 allowlists USDT and USDC on EthMainnet, EthSepolia, and EthRehearsal.
    for eth_chain in [
        MakerChain::EthMainnet,
        MakerChain::EthSepolia,
        MakerChain::EthRehearsal,
    ] {
        for asset in [MakerAsset::Usdt, MakerAsset::Usdc] {
            let mut cfg = sample_config(eth_chain, asset);
            cfg.risk.require_dual_rpc = true;
            assert!(
                cfg.validate().is_ok(),
                "v0.3.0 must allow {asset} on {eth_chain}"
            );
        }
    }

    for eth_chain in [
        MakerChain::EthMainnet,
        MakerChain::EthSepolia,
        MakerChain::EthRehearsal,
    ] {
        let mut cfg = sample_config(MakerChain::EthRehearsal, MakerAsset::Eth);
        cfg.markets[0].chain = eth_chain;
        cfg.markets[0].asset = MakerAsset::Sol;
        cfg.risk.require_dual_rpc = true;
        assert!(cfg.validate().is_err(), "SOL must be refused on {eth_chain}");
    }
    for sol_chain in [MakerChain::SolDevnet, MakerChain::SolRehearsal] {
        let mut cfg = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
        cfg.markets[0].chain = sol_chain;
        cfg.markets[0].asset = MakerAsset::Eth;
        assert!(cfg.validate().is_err(), "ETH must be refused on {sol_chain}");
    }

    let mut dup = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    dup.markets.push(dup.markets[0].clone());
    assert!(dup.validate().unwrap_err().contains("duplicate market"));

    let mut main_no_dual = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    main_no_dual.risk.require_dual_rpc = false;
    assert!(main_no_dual
        .validate()
        .unwrap_err()
        .contains("require_dual_rpc"));

    let mut reserved_pin = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    reserved_pin.risk.sol_pinned_program_id =
        Some("11111111111111111111111111111111".to_string());
    assert!(reserved_pin.validate().unwrap_err().contains("reserved"));
}

#[test]
fn config_spread_tier_and_risk_limit_bounds() {
    let base = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);

    let mut bad = base.clone();
    bad.markets[0].base_spread_bps = 9;
    assert!(bad.validate().is_err());
    bad.markets[0].base_spread_bps = 5_001;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.markets[0].tier_spread_step_bps = 1_001;
    assert!(bad.validate().is_err());
    let mut bad = base.clone();
    bad.markets[0].skew_bps_per_10pct = 501;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.markets[0].tiers_usd_cents = vec![];
    assert!(bad.validate().is_err());
    bad.markets[0].tiers_usd_cents = vec![10_000, 10_000];
    assert!(bad.validate().is_err());
    bad.markets[0].tiers_usd_cents = vec![999];
    assert!(bad.validate().is_err());
    bad.markets[0].tiers_usd_cents = vec![5_000_001];
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.risk.max_open_swaps = 0;
    assert!(bad.validate().is_err());
    bad.risk.max_open_swaps = 65;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.risk.max_total_open_noid_micro = bad.mm_vault.budget_micronoid + 1;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.risk.max_single_swap_noid_micro = MIN_NOID_DUST_MICRO - 1;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.risk.max_single_swap_noid_micro = bad.mm_vault.max_payout_micronoid + 1;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.risk.t21_halt_share_bps = 499;
    assert!(bad.validate().is_err());
    bad.risk.t21_halt_share_bps = 5_001;
    assert!(bad.validate().is_err());
}

// =========================================================================
// 2. Pricing, SafeTrade Parsing, Circuit Breakers & Integer Ladder Tests
// =========================================================================

#[test]
fn decimal_parser_and_mul_div_256_edge_cases() {
    assert_eq!(parse_decimal_e8("0").unwrap(), 0);
    assert_eq!(parse_decimal_e8("1").unwrap(), PRICE_SCALE);
    assert_eq!(parse_decimal_e8("0.12").unwrap(), 12_000_000);
    assert_eq!(parse_decimal_e8("0.1200000000").unwrap(), 12_000_000);
    assert_eq!(parse_decimal_e8("2500.00000001").unwrap(), 250_000_000_001);

    for bad in [
        "",
        " 1.0",
        "-0.12",
        "+0.12",
        "1e5",
        "1E-2",
        "NaN",
        "Infinity",
        ".5",
        "5.",
        "1.2.3",
        "0.123456789",
        "12345678901",
        "1234567890.123456789",
    ] {
        assert!(parse_decimal_e8(bad).is_err(), "must reject {bad:?}");
    }

    let big = u128::MAX - 7;
    assert_eq!(mul_div_u128(big, 1_000_000, 1_000_000, false).unwrap(), big);
    assert_eq!(mul_div_u128(big, 1_000_000, 1_000_000, true).unwrap(), big);
    let a: u128 = 1u128 << 100;
    assert_eq!(mul_div_u128(a, a, a + 1, false).unwrap(), a - 1);
    assert_eq!(mul_div_u128(a, a, a + 1, true).unwrap(), a);
    assert!(mul_div_u128(u128::MAX, 2, 1, false).is_err());
    assert!(mul_div_u128(10, 20, 0, false).is_err());
}

#[test]
fn safetrade_json_formats_and_adversarial_rejection() {
    let s1 = r#"{
        "observed_at": 1760000000,
        "venue": "safetrade",
        "noid_usd": { "bid": "0.12", "ask": "0.125" },
        "eth_usd": { "bid": "2500", "ask": "2505.5" }
    }"#;
    let p1 = parse_safetrade_prices_json(s1).unwrap();
    assert_eq!(p1.observed_at, 1_760_000_000);
    assert_eq!(p1.max_observed_at, 1_760_000_000);
    assert_eq!(p1.noid_usd.bid_e8, 12_000_000);
    assert_eq!(p1.noid_usd.ask_e8, 12_500_000);
    assert_eq!(p1.eth_usd.unwrap().ask_e8, 250_550_000_000);
    assert_eq!(p1.usdt_usd, PricePair::usd_peg());
    assert!(!p1.usdt_usd_observed);
    assert!(!p1.usdc_usd_observed);

    // Format 2a requires explicit "market"!
    let s2 = r#"{
        "market": "noidusdt",
        "at": 1760000123,
        "ticker": {
            "buy": "0.118",
            "sell": "0.122",
            "last": "0.120",
            "vol": "12345.67"
        }
    }"#;
    let p2 = parse_safetrade_prices_json(s2).unwrap();
    assert_eq!(p2.observed_at, 1_760_000_123);
    assert_eq!(p2.venue, "safetrade");
    assert_eq!(p2.noid_usd.bid_e8, 11_800_000);
    assert_eq!(p2.noid_usd.ask_e8, 12_200_000);
    assert!(p2.usdt_quoted_without_usd_peg);

    // Format 2b tracks both min(at) and max(at)!
    let s3 = r#"{
        "noidusdt": { "at": 1760000500, "ticker": { "buy": "0.12", "sell": "0.121", "last": "0.1205" } },
        "ethusdt":  { "at": 1760000490, "ticker": { "buy": "2500", "sell": "2502", "last": "2501" } },
        "solusdt":  { "at": 1760000495, "ticker": { "buy": "150",  "sell": "150.2", "last": "150.1" } }
    }"#;
    let p3 = parse_safetrade_prices_json(s3).unwrap();
    assert_eq!(p3.observed_at, 1_760_000_490);
    assert_eq!(p3.max_observed_at, 1_760_000_500);
    assert_eq!(p3.eth_usd.unwrap().bid_e8, 250_000_000_000);
    assert_eq!(p3.sol_usd.unwrap().ask_e8, 15_020_000_000);

    // Rejects JSON float numbers, inverted book, zero prices, unknown fields.
    let float_json = r#"{"observed_at":1760000000,"venue":"safetrade","noid_usd":{"bid":0.12,"ask":"0.125"}}"#;
    assert!(parse_safetrade_prices_json(float_json)
        .unwrap_err()
        .contains("decimal strings"));

    let inverted = r#"{"observed_at":1760000000,"venue":"safetrade","noid_usd":{"bid":"0.13","ask":"0.12"}}"#;
    assert!(parse_safetrade_prices_json(inverted)
        .unwrap_err()
        .contains("inverted"));

    let zero_bid = r#"{"market":"noidusdt","at":1760000000,"ticker":{"buy":"0","sell":"0.12"}}"#;
    assert!(parse_safetrade_prices_json(zero_bid)
        .unwrap_err()
        .contains("bid must be > 0"));

    let unknown_field = r#"{"observed_at":1760000000,"venue":"safetrade","noid_usd":{"bid":"0.12","ask":"0.125"},"evil":1}"#;
    assert!(parse_safetrade_prices_json(unknown_field)
        .unwrap_err()
        .contains("unknown field"));
}

#[test]
fn price_circuit_breakers_stale_future_spread_jump_and_depeg() {
    let cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let run_ladder = |prices: &ReferencePrices, last_mid: Option<u128>| {
        let ctx = LadderContext {
            config: &cfg,
            prices,
            now_unix: NOW_UNIX,
            last_noid_mid_e8: last_mid,
            last_eth_mid_e8: None,
            last_sol_mid_e8: None,
            last_btc_mid_e8: None,
            current_noid_inventory_micro: 10_000_000_000,
            current_open_noid_micro: 0,
            vault_remaining_budget_micronoid: 10_000_000_000,
            vault_balance_micronoid: 11_000_000_000,
            disabled_chains: &[],
            disable_sell_noid: false,
            eth_gas: None,
            cost_terms: false,
        };
        compute_quote_ladder(&ctx)
    };

    let stale = sample_prices(NOW_UNIX - 181);
    let errs = run_ladder(&stale, None).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("stale price")), "{errs:?}");

    let future = sample_prices(NOW_UNIX + 61);
    let errs = run_ladder(&future, None).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("future price")), "{errs:?}");

    let mut wide = sample_prices(NOW_UNIX - 5);
    wide.noid_usd = PricePair::new(10_000_000, 12_000_000).unwrap();
    let errs = run_ladder(&wide, None).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("reference spread")), "{errs:?}");

    let normal = sample_prices(NOW_UNIX - 5);
    let errs = run_ladder(&normal, Some(10_000_000)).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("flash-jump")), "{errs:?}");

    let mut depeg_usdt = sample_prices(NOW_UNIX - 5);
    depeg_usdt.usdt_usd = PricePair::new(96_990_000, 97_000_000).unwrap();
    let errs = run_ladder(&depeg_usdt, None).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("depeg")), "{errs:?}");

    let mut depeg_usdc = sample_prices(NOW_UNIX - 5);
    depeg_usdc.usdc_usd = PricePair::new(103_000_000, 103_010_000).unwrap();
    let errs = run_ladder(&depeg_usdc, None).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("depeg")), "{errs:?}");

    let mut edge_peg = sample_prices(NOW_UNIX - 5);
    edge_peg.usdt_usd = PricePair::new(97_000_000, 97_000_000).unwrap();
    edge_peg.usdc_usd = PricePair::new(103_000_000, 103_000_000).unwrap();
    assert!(run_ladder(&edge_peg, None).is_ok());
}

#[test]
fn quote_ladder_exact_rounding_skew_vault_caps_and_sol_rent_floor() {
    let mut cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    cfg.mm_vault.budget_micronoid = 50_000_000_000;
    cfg.mm_vault.max_payout_micronoid = 20_000_000_000;
    cfg.risk.max_total_open_noid_micro = 50_000_000_000;
    cfg.risk.max_single_swap_noid_micro = 20_000_000_000;
    cfg.markets[0].target_noid_inventory_micro = 10_000_000_000;
    cfg.validate().unwrap();

    let prices = sample_prices(NOW_UNIX - 5);
    let fee = cfg.mm_vault.expected_claim_fee_micronoid;
    let remaining_budget = 2_000_000_000 + fee;
    let ctx_neutral = LadderContext {
        config: &cfg,
        prices: &prices,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: remaining_budget,
        vault_balance_micronoid: 20_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let quotes = compute_quote_ladder(&ctx_neutral).unwrap();
    let buys: Vec<_> = quotes.iter().filter(|q| q.side == QuoteSide::BuyNoid).collect();
    let sells: Vec<_> = quotes.iter().filter(|q| q.side == QuoteSide::SellNoid).collect();
    assert_eq!(buys.len(), 5);
    assert!(!sells.is_empty());

    for s in &sells {
        assert!(s.noid_micro + fee <= remaining_budget);
        assert!(s.noid_micro <= 2_000_000_000);
    }
    assert_eq!(sells.last().unwrap().noid_micro, 2_000_000_000);
    assert!(sells.last().unwrap().clamped);

    let b0 = buys[0];
    let s0 = sells[0];
    assert!(b0.noid_usd_price_e8 < s0.noid_usd_price_e8);
    assert!(
        b0.quote_units * prices.eth_usd.unwrap().ask_e8
            <= u128::from(b0.noid_micro) * b0.noid_usd_price_e8 * 1_000_000_000_000u128
    );
    assert!(
        s0.quote_units * prices.eth_usd.unwrap().bid_e8
            >= u128::from(s0.noid_micro) * s0.noid_usd_price_e8 * 1_000_000_000_000u128
    );

    let mut ctx_excess = ctx_neutral.clone();
    ctx_excess.current_noid_inventory_micro = 15_000_000_000;
    let q_excess = compute_quote_ladder(&ctx_excess).unwrap();
    let ex_b0 = q_excess
        .iter()
        .find(|q| q.side == QuoteSide::BuyNoid && q.tier_index == 0)
        .unwrap();
    let ex_s0 = q_excess
        .iter()
        .find(|q| q.side == QuoteSide::SellNoid && q.tier_index == 0)
        .unwrap();
    assert!(ex_b0.skew_bps < 0 && ex_s0.skew_bps < 0);
    assert!(ex_b0.noid_usd_price_e8 < b0.noid_usd_price_e8);
    assert!(ex_s0.noid_usd_price_e8 < s0.noid_usd_price_e8);
    assert!(ex_b0.noid_usd_price_e8 < ex_s0.noid_usd_price_e8);

    let mut ctx_scarce = ctx_neutral.clone();
    ctx_scarce.current_noid_inventory_micro = 5_000_000_000;
    let q_scarce = compute_quote_ladder(&ctx_scarce).unwrap();
    let sc_b0 = q_scarce
        .iter()
        .find(|q| q.side == QuoteSide::BuyNoid && q.tier_index == 0)
        .unwrap();
    let sc_s0 = q_scarce
        .iter()
        .find(|q| q.side == QuoteSide::SellNoid && q.tier_index == 0)
        .unwrap();
    assert!(sc_b0.skew_bps > 0 && sc_s0.skew_bps > 0);
    assert!(sc_b0.noid_usd_price_e8 > b0.noid_usd_price_e8);
    assert!(sc_s0.noid_usd_price_e8 > s0.noid_usd_price_e8);
    assert!(sc_b0.noid_usd_price_e8 < sc_s0.noid_usd_price_e8);

    let mut ctx_low_bal = ctx_neutral;
    ctx_low_bal.vault_balance_micronoid = cfg.mm_vault.min_retained_micronoid + fee + 50_000;
    ctx_low_bal.vault_remaining_budget_micronoid = 50_000_000_000;
    let q_low_bal = compute_quote_ladder(&ctx_low_bal).unwrap();
    let sells_low: Vec<_> = q_low_bal
        .iter()
        .filter(|q| q.side == QuoteSide::SellNoid)
        .collect();
    assert_eq!(sells_low.len(), 1);
    assert_eq!(sells_low[0].noid_micro, 50_000);

    let mut sol_cfg = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    sol_cfg.risk.max_single_swap_noid_micro = 500_000;
    let sol_ctx = LadderContext {
        config: &sol_cfg,
        prices: &prices,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let sol_out = compute_quote_ladder_detailed(&sol_ctx).unwrap();
    assert!(sol_out.quotes.is_empty());
    assert!(sol_out
        .warnings
        .iter()
        .any(|w| w.contains(&SOLANA_RENT_EXEMPT_ZERO_BYTES.to_string())));

    sol_cfg.risk.max_single_swap_noid_micro = 20_000_000;
    let sol_ctx_ok = LadderContext {
        config: &sol_cfg,
        prices: &prices,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let sol_quotes = compute_quote_ladder(&sol_ctx_ok).unwrap();
    assert!(!sol_quotes.is_empty());
    for q in &sol_quotes {
        assert!(q.quote_units >= u128::from(SOLANA_RENT_EXEMPT_ZERO_BYTES));
        assert!(q.noid_micro <= 20_000_000);
    }
}

#[test]
fn http_price_feed_url_guards_and_loopback_fetch() {
    let err = HttpPriceFeed::new(
        "http://alice:TOPSECRET@127.0.0.1:9999/ticker?key=LEAKME",
        false,
        None,
        Duration::from_secs(5),
        false,
    )
    .unwrap_err();
    assert!(!err.contains("TOPSECRET") && !err.contains("LEAKME"), "{err}");

    let err2 = HttpPriceFeed::new(
        "http://api.safetrade.example/v2/tickers?token=MYSECRET",
        false,
        None,
        Duration::from_secs(5),
        false,
    )
    .unwrap_err();
    assert!(err2.contains("plain HTTP") && !err2.contains("MYSECRET"), "{err2}");

    let err3 = HttpPriceFeed::new(
        "https://api.safetrade.example/v2/tickers",
        false,
        None,
        Duration::from_secs(5),
        false,
    )
    .unwrap_err();
    assert!(err3.contains("--transport curl"), "{err3}");

    let body = r#"{"noidusdt":{"at":1760000000,"ticker":{"buy":"0.12","sell":"0.124","last":"0.122"}},"ethusdt":{"at":1760000000,"ticker":{"buy":"2500","sell":"2505","last":"2502"}}}"#;
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().unwrap();
    let body_clone = body.to_string();
    let srv = std::thread::spawn(move || {
        if let Ok((mut sock, _)) = listener.accept() {
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_clone.len(),
                body_clone
            );
            let _ = sock.write_all(resp.as_bytes());
        }
        if let Ok((mut sock, _)) = listener.accept() {
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req);
            let half = body_clone.len() / 2;
            let p1 = &body_clone[..half];
            let p2 = &body_clone[half..];
            let resp = format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                p1.len(),
                p1,
                p2.len(),
                p2
            );
            let _ = sock.write_all(resp.as_bytes());
        }
    });

    let url = format!("http://127.0.0.1:{}/api/v2/tickers", addr.port());
    let feed = HttpPriceFeed::new(&url, false, None, Duration::from_secs(5), false).unwrap();
    let p_len = feed.fetch().unwrap();
    let p_chunked = feed.fetch().unwrap();
    srv.join().unwrap();

    assert_eq!(p_len, p_chunked);
    assert_eq!(p_len.noid_usd.bid_e8, 12_000_000);
    assert_eq!(p_len.eth_usd.unwrap().ask_e8, 250_500_000_000);
}

// =========================================================================
// 3. Persistent State, Exact On-Chain mm_vault Rollover & T9 Tests
// =========================================================================

#[test]
fn audit_high1_mm_vault_exact_onchain_rollover_and_regression_guard() {
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    assert_eq!(state.vault_state.next_boundary_height, 302_880);

    // Before start_height and at/after recover_at -> remaining budget is 0.
    assert_eq!(state.remaining_vault_budget_at(299_999, &params), 0);
    assert_eq!(state.remaining_vault_budget_at(params.recover_at, &params), 0);
    // Spend before start_height refused!
    assert!(state
        .record_vault_spend(299_999, 100_000, 26_500, &params)
        .unwrap_err()
        .contains("before start_height"));

    // Record 2 spends totaling exact 10,000,000,000 budget at height 300_100.
    state
        .record_vault_spend(300_100, 4_999_973_500, 26_500, &params)
        .unwrap();
    state
        .record_vault_spend(300_100, 4_999_973_500, 26_500, &params)
        .unwrap();
    assert_eq!(state.vault_state.spent_in_period_micronoid, 10_000_000_000);
    assert_eq!(state.remaining_vault_budget_at(302_879, &params), 0);
    assert!(state
        .record_vault_spend(302_879, 1, 26_500, &params)
        .unwrap_err()
        .contains("budget exceeded"));

    // [HIGH-1] Idle tick past next_boundary (303_000 > 302_880):
    // observe_noid_tip MUST NOT advance next_boundary_height or clear spent_in_period!
    state.observe_noid_tip(303_000).unwrap();
    assert_eq!(state.vault_state.next_boundary_height, 302_880);
    assert_eq!(state.vault_state.spent_in_period_micronoid, 10_000_000_000);
    // Yet remaining_vault_budget_at(303_000) reports full budget because next spend will reset!
    assert_eq!(
        state.remaining_vault_budget_at(303_000, &params),
        params.budget_micronoid
    );

    // Height regression MUST fail closed!
    assert!(state
        .observe_noid_tip(302_999)
        .unwrap_err()
        .contains("regressed"));
    assert!(state
        .record_vault_spend(302_999, 100_000, 26_500, &params)
        .unwrap_err()
        .contains("regressed"));

    // [HIGH-1] Spend executed at NON-GRID call_height = 303_000:
    // On-chain period_budget_wallet sets State1 = 303_000 + 2_880 = 305_880 (NOT 305_760!).
    // Balance is 1,000,000,000; spend 500,000,000 (499,973,500 + 26,500).
    state
        .record_vault_spend(303_000, 499_973_500, 26_500, &params)
        .unwrap();
    assert_eq!(state.vault_state.next_boundary_height, 305_880);
    assert_eq!(state.vault_state.spent_in_period_micronoid, 500_000_000);

    // At height 305_800 (past old fixed-grid 305_760, BEFORE true on-chain 305_880):
    // Remaining budget MUST still reflect the 500,000,000 debit!
    assert_eq!(
        state.remaining_vault_budget_at(305_800, &params),
        params.budget_micronoid - 500_000_000
    );

    // Reserve floor check: balance is 500,000,000, min_retained is 1,000,000.
    // 498,973,501 + 26,500 = 499,000,001 -> leaves 999,999 < 1,000,000 -> refused!
    assert!(state
        .record_vault_spend(305_800, 498_973_501, 26_500, &params)
        .unwrap_err()
        .contains("reserve floor"));
    // Exact 498,973,500 + 26,500 = 499,000,000 -> leaves exact min_retained = 1,000,000!
    state
        .record_vault_spend(305_800, 498_973_500, 26_500, &params)
        .unwrap();
    assert_eq!(
        state.vault_state.vault_balance_micronoid,
        params.min_retained_micronoid
    );

    // Spend at/after recover_at refused!
    assert!(state
        .record_vault_spend(params.recover_at, 100, 26_500, &params)
        .unwrap_err()
        .contains("recover_at"));

    // Tampered next_boundary_height exceeding (recover_at - 1) + period_blocks fails validate_against_vault
    // AND halts MakerEngine::tick!
    state.vault_state.next_boundary_height = params.recover_at + params.period_blocks;
    assert!(state
        .validate_against_vault(&params)
        .unwrap_err()
        .contains("max reachable boundary"));
    let rep = MakerEngine::tick(
        &cfg,
        &mut state,
        &healthy_tick_inputs(MakerChain::EthSepolia, 305_800),
        LiveAuthorization::dry_run(),
    );
    assert!(rep.halted);
    assert!(rep
        .halt_reasons
        .iter()
        .any(|r| r.contains("max reachable boundary")));
}

#[test]
fn state_t9_hashlock_anti_reuse_and_atomic_0600_symlink_hygiene() {
    let dir = TempDir::new().unwrap();
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 5_000_000_000).unwrap();

    let hl = "aa".repeat(32);
    state
        .register_open_swap(OpenMakerSwap {
            swap_id: "swap-1".to_string(),
            side: QuoteSide::BuyNoid,
            chain: MakerChain::EthSepolia,
            asset: MakerAsset::Eth,
            noid_micro: 1_000_000,
            quote_units: 50_000_000_000_000,
            hashlock_hex: format!("0x{}", hl.to_uppercase()),
            created_at: NOW_UNIX,
            phase: "funding".to_string(),
            swap_file: None,
        })
        .unwrap();
    assert!(state.is_hashlock_used(&hl).unwrap());
    assert!(state.is_hashlock_used("not-valid-hex").is_err());
    assert_eq!(state.open_swaps[0].hashlock_hex, hl);

    let err = state
        .register_open_swap(OpenMakerSwap {
            swap_id: "swap-2".to_string(),
            side: QuoteSide::SellNoid,
            chain: MakerChain::EthSepolia,
            asset: MakerAsset::Eth,
            noid_micro: 1_000_000,
            quote_units: 50_000_000_000_000,
            hashlock_hex: hl,
            created_at: NOW_UNIX + 1,
            phase: "funding".to_string(),
            swap_file: None,
        })
        .unwrap_err();
    assert!(err.contains("T9"), "{err}");

    let state_path = dir.path().join("maker-state.json");
    state.save(&state_path).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&state_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert_eq!(MakerState::load(&state_path).unwrap(), state);

    let bad_json_path = dir.path().join("bad-state.json");
    let mut v = serde_json::to_value(&state).unwrap();
    v["evil_field"] = json!(42);
    std::fs::write(&bad_json_path, serde_json::to_vec(&v).unwrap()).unwrap();
    assert!(MakerState::load(&bad_json_path)
        .unwrap_err()
        .contains("unknown field"));

    let huge_path = dir.path().join("huge-state.json");
    std::fs::write(&huge_path, vec![b' '; MAX_STATE_FILE_BYTES + 1]).unwrap();
    assert!(MakerState::load(&huge_path)
        .unwrap_err()
        .contains("exceeds limit"));

    #[cfg(unix)]
    {
        let link_path = dir.path().join("state-link.json");
        std::os::unix::fs::symlink(&state_path, &link_path).unwrap();
        assert!(MakerState::load(&link_path).unwrap_err().contains("symlink"));
        assert!(state.save(&link_path).unwrap_err().contains("symlink"));
    }
}

// =========================================================================
// 4. Daemon Engine Safety Rail & Audit Regression Tests (HIGH/MEDIUM/LOW)
// =========================================================================

#[test]
fn daemon_dry_run_default_and_strict_live_authorization_guard() {
    let mut cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let inputs = healthy_tick_inputs(MakerChain::EthMainnet, 300_500);

    let rep = MakerEngine::tick(&cfg, &mut state, &inputs, LiveAuthorization::dry_run());
    assert!(!rep.halted);
    assert_eq!(rep.mode, MakerMode::DryRun);
    assert!(!rep.live_authorized);
    assert!(rep.simulated);
    assert!(!rep.planned_quotes.is_empty());

    cfg.mode = MakerMode::Live;
    let rep2 = MakerEngine::tick(&cfg, &mut state, &inputs, LiveAuthorization::dry_run());
    assert!(!rep2.halted);
    assert_eq!(rep2.mode, MakerMode::DryRun);
    assert!(!rep2.live_authorized);
    assert!(rep2.simulated);
    assert!(rep2
        .warnings
        .iter()
        .any(|w| w.contains("--i-understand-live-maker")));

    let rep3 = MakerEngine::tick(
        &cfg,
        &mut state,
        &inputs,
        LiveAuthorization {
            live_flag: true,
            understood_live_maker_flag: false,
        },
    );
    assert!(rep3.halted);
    assert_eq!(rep3.mode, MakerMode::DryRun);
    assert!(!rep3.live_authorized);

    let rep4 = MakerEngine::tick(&cfg, &mut state, &inputs, LiveAuthorization::full_live());
    assert!(!rep4.halted);
    assert_eq!(rep4.mode, MakerMode::Live);
    assert!(rep4.live_authorized);
    assert!(!rep4.simulated);

    let mut bad_inputs = inputs;
    bad_inputs.price_result = Ok(sample_prices(NOW_UNIX - 500));
    let rep5 = MakerEngine::tick(&cfg, &mut state, &bad_inputs, LiveAuthorization::full_live());
    assert!(rep5.halted);
    assert_eq!(rep5.mode, MakerMode::DryRun);
    assert!(!rep5.live_authorized);
    assert!(rep5.simulated);
    assert!(!rep5.withdraw_quote_ids.is_empty());
}

#[test]
fn audit_high2_missing_and_duplicate_chain_health_fail_closed() {
    // 1. require_dual_rpc=true on non-mainnet + empty chain_health -> HALTS!
    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.require_dual_rpc = true;
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let mut inp = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    inp.chain_health.clear();
    let rep = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(rep.halted);
    assert!(rep
        .halt_reasons
        .iter()
        .any(|r| r.contains("missing required chain health")));

    // 2. --live on non-mainnet with require_dual_rpc=false + empty chain_health -> HALTS!
    cfg.risk.require_dual_rpc = false;
    let rep_live = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::full_live());
    assert!(rep_live.halted);
    assert!(!rep_live.live_authorized);
    assert!(rep_live
        .halt_reasons
        .iter()
        .any(|r| r.contains("missing required chain health")));

    // 3. Duplicate ChainHealth entries for the same chain -> FAIL CLOSED!
    let mut dup_inp = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    dup_inp.chain_health.push(ChainHealth {
        chain: MakerChain::EthSepolia,
        dual_rpc_ok: false,
        program_immutable_ok: false,
        issues: vec!["conflicting entry".to_string()],
    });
    let rep_dup = MakerEngine::tick(&cfg, &mut state, &dup_inp, LiveAuthorization::dry_run());
    assert!(rep_dup.halted);
    assert!(rep_dup
        .halt_reasons
        .iter()
        .any(|r| r.contains("duplicate chain_health")));
}

#[test]
fn daemon_kill_switch_file_and_flag_withdraws_all_quotes() {
    let dir = TempDir::new().unwrap();
    let ks_path = dir.path().join("KILL_MAKER");
    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.kill_switch_file = Some(ks_path.clone());
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    let inputs = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    let rep1 = MakerEngine::tick(&cfg, &mut state, &inputs, LiveAuthorization::dry_run());
    assert!(!rep1.halted);
    let posted_count = rep1.planned_quotes.len();
    assert!(posted_count > 0);

    std::fs::write(&ks_path, b"stop\n").unwrap();
    let rep2 = MakerEngine::tick(&cfg, &mut state, &inputs, LiveAuthorization::full_live());
    assert!(rep2.halted);
    assert!(rep2.halt_reasons.iter().any(|r| r.contains("kill switch")));
    assert!(rep2.planned_quotes.is_empty());
    assert_eq!(rep2.withdraw_quote_ids.len(), posted_count);
    assert!(state.active_quotes.is_empty());
}

#[test]
fn audit_medium8_kill_switch_fails_closed_on_stat_error() {
    let dir = TempDir::new().unwrap();
    // Path triggering a non-NotFound stat error (ENOTDIR on Unix; ERROR_INVALID_NAME on Windows) -> MUST fail closed!
    #[cfg(unix)]
    let impossible_path = {
        let regular_file = dir.path().join("not_a_dir");
        std::fs::write(&regular_file, b"x").unwrap();
        regular_file.join("KILL_SWITCH")
    };
    #[cfg(windows)]
    let impossible_path = dir.path().join("KILL?SWITCH");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.kill_switch_file = Some(impossible_path);
    assert!(
        cfg.kill_switch_file_present(),
        "kill_switch_file_present must fail closed on non-NotFound stat error"
    );
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let rep = MakerEngine::tick(
        &cfg,
        &mut state,
        &healthy_tick_inputs(MakerChain::EthSepolia, 300_500),
        LiveAuthorization::dry_run(),
    );
    assert!(rep.halted);
    assert!(rep.halt_reasons.iter().any(|r| r.contains("kill switch")));
}

#[test]
fn daemon_mm_vault_height_windows_start_and_recover() {
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    let pre_start = healthy_tick_inputs(MakerChain::EthSepolia, 299_999);
    let rep_pre = MakerEngine::tick(&cfg, &mut state, &pre_start, LiveAuthorization::dry_run());
    assert!(!rep_pre.halted);
    assert!(rep_pre.planned_quotes.iter().all(|q| q.side == QuoteSide::BuyNoid));
    assert!(!rep_pre.planned_quotes.is_empty());

    let at_recover = healthy_tick_inputs(MakerChain::EthSepolia, params.recover_at);
    let rep_rec = MakerEngine::tick(&cfg, &mut state, &at_recover, LiveAuthorization::dry_run());
    assert!(rep_rec.halted);
    assert!(rep_rec
        .halt_reasons
        .iter()
        .any(|r| r.contains("recovery height reached")));
    assert!(rep_rec.planned_quotes.is_empty());
    assert!(!rep_rec.withdraw_quote_ids.is_empty());
}

#[test]
fn daemon_dual_rpc_f5_and_mainnet_immutability_gates() {
    let cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    let mut bad_noid = healthy_tick_inputs(MakerChain::EthMainnet, 300_500);
    bad_noid.noid_dual_ok = false;
    bad_noid.noid_dual_issues = vec!["tips diverged by 5 blocks".to_string()];
    let rep = MakerEngine::tick(&cfg, &mut state, &bad_noid, LiveAuthorization::dry_run());
    assert!(rep.halted);
    assert!(rep.halt_reasons.iter().any(|r| r.contains("dual-RPC F5")));

    let mut bad_imm = healthy_tick_inputs(MakerChain::EthMainnet, 300_500);
    bad_imm.chain_health[0].program_immutable_ok = false;
    let rep_imm = MakerEngine::tick(&cfg, &mut state, &bad_imm, LiveAuthorization::dry_run());
    assert!(rep_imm.halted);
    assert!(rep_imm
        .halt_reasons
        .iter()
        .any(|r| r.contains("immutability")));

    let mut multi_cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    multi_cfg.markets.push(MarketConfig::default_for(
        MakerChain::SolDevnet,
        MakerAsset::Sol,
        10_000_000_000,
    ));
    multi_cfg.validate().unwrap();
    let mut multi_state = MakerState::new(&params, 11_000_000_000).unwrap();

    let both_ok = MakerTickInputs {
        chain_health: vec![
            ChainHealth {
                chain: MakerChain::EthMainnet,
                dual_rpc_ok: true,
                program_immutable_ok: true,
                issues: Vec::new(),
            },
            ChainHealth {
                chain: MakerChain::SolDevnet,
                dual_rpc_ok: true,
                program_immutable_ok: true,
                issues: Vec::new(),
            },
        ],
        ..healthy_tick_inputs(MakerChain::EthMainnet, 300_500)
    };
    let r_both = MakerEngine::tick(
        &multi_cfg,
        &mut multi_state,
        &both_ok,
        LiveAuthorization::dry_run(),
    );
    assert!(!r_both.halted);
    let sol_quote_ids: Vec<String> = r_both
        .planned_quotes
        .iter()
        .filter(|q| q.chain == MakerChain::SolDevnet)
        .map(|q| q.quote_id.clone())
        .collect();
    assert!(!sol_quote_ids.is_empty());

    let mut sol_broken = both_ok;
    sol_broken.chain_health[1].dual_rpc_ok = false;
    let r_partial = MakerEngine::tick(
        &multi_cfg,
        &mut multi_state,
        &sol_broken,
        LiveAuthorization::dry_run(),
    );
    assert!(!r_partial.halted);
    assert!(r_partial
        .planned_quotes
        .iter()
        .all(|q| q.chain == MakerChain::EthMainnet));
    for id in &sol_quote_ids {
        assert!(r_partial.withdraw_quote_ids.contains(id));
    }
}

#[test]
fn daemon_t21_concentration_marker_capacity_and_flash_jump_anchor() {
    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.max_open_swaps = 1;
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    let mut inp = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    inp.t21_top_producer_share_bps = Some(3_500);
    let r_ok = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(!r_ok.halted);
    assert_eq!(state.last_noid_mid_e8, Some(12_020_000));

    inp.t21_top_producer_share_bps = Some(3_501);
    let r_t21 = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(r_t21.halted);
    assert!(r_t21.halt_reasons.iter().any(|r| r.contains("T21")));

    inp.t21_top_producer_share_bps = Some(1_000);
    inp.t21_producer_marker_tripped = true;
    let r_marker = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(r_marker.halted);
    assert!(r_marker
        .halt_reasons
        .iter()
        .any(|r| r.contains("T21 producer disagreement marker")));

    inp.t21_producer_marker_tripped = false;
    let mut flash = sample_prices(NOW_UNIX - 5);
    flash.noid_usd = PricePair::new(30_000_000, 30_100_000).unwrap();
    inp.price_result = Ok(flash);
    let r_flash = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(r_flash.halted);
    assert_eq!(state.last_noid_mid_e8, Some(12_020_000));

    inp.price_result = Ok(sample_prices(NOW_UNIX - 2));
    state
        .register_open_swap(OpenMakerSwap {
            swap_id: "open-1".to_string(),
            side: QuoteSide::BuyNoid,
            chain: MakerChain::EthSepolia,
            asset: MakerAsset::Eth,
            noid_micro: 10_000_000,
            quote_units: 500_000_000_000_000,
            hashlock_hex: "bb".repeat(32),
            created_at: NOW_UNIX - 60,
            phase: "locked".to_string(),
            swap_file: Some(PathBuf::from("/tmp/open-1.json")),
        })
        .unwrap();
    let r_cap = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(!r_cap.halted);
    assert!(r_cap.planned_quotes.is_empty());
    assert_eq!(r_cap.open_swaps_count, 1);
    assert_eq!(r_cap.active_swap_checks.len(), 1);
}

#[test]
fn audit_medium2_eth_and_sol_flash_jump_circuit_breakers() {
    // 1. ETH flash-jump breaker
    let cfg_eth = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let params = cfg_eth.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let mut inp = healthy_tick_inputs(MakerChain::EthMainnet, 300_500);
    let r1 = MakerEngine::tick(&cfg_eth, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(!r1.halted);
    let eth_anchor = state.last_eth_mid_e8.expect("eth anchor recorded");

    let mut eth_jump = sample_prices(NOW_UNIX - 5);
    eth_jump.eth_usd = Some(PricePair::new(310_000_000_000, 310_500_000_000).unwrap()); // +24%
    inp.price_result = Ok(eth_jump);
    let r2 = MakerEngine::tick(&cfg_eth, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(r2.halted);
    assert!(
        r2.halt_reasons
            .iter()
            .any(|r| r.contains("flash-jump") && r.contains("eth_usd")),
        "{:?}",
        r2.halt_reasons
    );
    assert_eq!(
        state.last_eth_mid_e8,
        Some(eth_anchor),
        "rejected ETH jump must not poison anchor"
    );

    // 2. SOL flash-jump breaker
    let cfg_sol = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    let mut state_sol = MakerState::new(&params, 11_000_000_000).unwrap();
    let mut inp_sol = healthy_tick_inputs(MakerChain::SolDevnet, 300_500);
    let s1 = MakerEngine::tick(&cfg_sol, &mut state_sol, &inp_sol, LiveAuthorization::dry_run());
    assert!(!s1.halted);
    let sol_anchor = state_sol.last_sol_mid_e8.expect("sol anchor recorded");

    let mut sol_jump = sample_prices(NOW_UNIX - 5);
    sol_jump.sol_usd = Some(PricePair::new(10_000_000_000, 10_050_000_000).unwrap()); // -33%
    inp_sol.price_result = Ok(sol_jump);
    let s2 = MakerEngine::tick(&cfg_sol, &mut state_sol, &inp_sol, LiveAuthorization::dry_run());
    assert!(s2.halted);
    assert!(
        s2.halt_reasons
            .iter()
            .any(|r| r.contains("flash-jump") && r.contains("sol_usd")),
        "{:?}",
        s2.halt_reasons
    );
    assert_eq!(state_sol.last_sol_mid_e8, Some(sol_anchor));
}

#[test]
fn audit_medium3_safetrade_future_secondary_ticker_and_cross_ticker_skew() {
    // Future-dated secondary ticker must NOT be masked by min(at)!
    let future_eth = format!(
        r#"{{
            "noidusdt": {{ "at": {}, "ticker": {{ "buy": "0.12", "sell": "0.121" }} }},
            "ethusdt":  {{ "at": {}, "ticker": {{ "buy": "2500", "sell": "2502" }} }}
        }}"#,
        NOW_UNIX - 5,
        NOW_UNIX + 86_400
    );
    let parsed = parse_safetrade_prices_json(&future_eth).unwrap();
    assert_eq!(parsed.observed_at, NOW_UNIX - 5);
    assert_eq!(parsed.max_observed_at, NOW_UNIX + 86_400);

    let cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let ctx = LadderContext {
        config: &cfg,
        prices: &parsed,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let errs = validate_price_breakers(&ctx).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("future price timestamp")),
        "{errs:?}"
    );
    assert!(
        errs.iter().any(|e| e.contains("cross-ticker timestamp skew")),
        "{errs:?}"
    );
}

#[test]
fn audit_medium4_duplicate_json_keys_rejected() {
    let dup_top = r#"{
        "observed_at": 1760000000,
        "venue": "safetrade",
        "noid_usd": { "bid": "0.12", "ask": "0.125" },
        "noid_usd": { "bid": "0.50", "ask": "0.55" }
    }"#;
    assert!(
        parse_safetrade_prices_json(dup_top)
            .unwrap_err()
            .contains("duplicate JSON key"),
        "duplicate top-level key must be rejected"
    );

    let dup_nested = r#"{
        "observed_at": 1760000000,
        "venue": "safetrade",
        "noid_usd": { "bid": "0.12", "bid": "0.99", "ask": "1.00" }
    }"#;
    assert!(
        parse_safetrade_prices_json(dup_nested)
            .unwrap_err()
            .contains("duplicate JSON key"),
        "duplicate nested key must be rejected"
    );
}

#[test]
fn audit_medium5_usdt_conversion_stablecoin_spread_and_live_peg_observability() {
    // 1. SafeTrade v2 with observed usdtusd = 0.9800 / 0.9850 converts noidusdt conservatively!
    let json_with_usdt = format!(
        r#"{{
            "noidusdt": {{ "at": {t}, "ticker": {{ "buy": "0.1000", "sell": "0.1000" }} }},
            "usdtusd":  {{ "at": {t}, "ticker": {{ "buy": "0.9800", "sell": "0.9850" }} }}
        }}"#,
        t = NOW_UNIX - 5
    );
    let parsed = parse_safetrade_prices_json(&json_with_usdt).unwrap();
    assert!(parsed.usdt_usd_observed);
    assert!(!parsed.usdt_quoted_without_usd_peg);
    // 0.10 * 0.98 = 0.09800000 (9_800_000), 0.10 * 0.985 = 0.09850000 (9_850_000)
    assert_eq!(parsed.noid_usd.bid_e8, 9_800_000);
    assert_eq!(parsed.noid_usd.ask_e8, 9_850_000);

    // 2. Wide stablecoin spread (> max_ref_spread_bps) trips spread breaker!
    let mut cfg_usdt = sample_config(MakerChain::EthMainnet, MakerAsset::Usdt);
    cfg_usdt.risk.max_ref_spread_bps = 200; // 2%
    let mut wide_usdt = sample_prices(NOW_UNIX - 5);
    // Within [0.97, 1.03] depeg limits, but spread is (1.02 - 0.98)/1.00 = 400 bps > 200 bps!
    wide_usdt.usdt_usd = PricePair::new(98_000_000, 102_000_000).unwrap();
    let ctx = LadderContext {
        config: &cfg_usdt,
        prices: &wide_usdt,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let errs = validate_price_breakers(&ctx).unwrap_err();
    assert!(
        errs.iter()
            .any(|e| e.contains("reference spread") && e.contains("usdt_usd")),
        "{errs:?}"
    );

    // 3. Unobserved USDT peg warns in DryRun and HALTS in Live!
    let mut unobs = sample_prices(NOW_UNIX - 5);
    unobs.usdt_usd_observed = false;
    let params = cfg_usdt.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let mut inp = healthy_tick_inputs(MakerChain::EthMainnet, 300_500);
    inp.price_result = Ok(unobs);

    let r_dry = MakerEngine::tick(&cfg_usdt, &mut state, &inp, LiveAuthorization::dry_run());
    assert!(!r_dry.halted);
    assert!(r_dry
        .warnings
        .iter()
        .any(|w| w.contains("usdt_usd not observed")));

    let r_live = MakerEngine::tick(&cfg_usdt, &mut state, &inp, LiveAuthorization::full_live());
    assert!(r_live.halted);
    assert!(!r_live.live_authorized);
    assert!(r_live
        .halt_reasons
        .iter()
        .any(|r| r.contains("explicitly observed usdt_usd")));
}

#[test]
fn audit_medium6_inverted_and_zero_price_pair_rejected() {
    let inverted = PricePair {
        bid_e8: 20_000_000,
        ask_e8: 10_000_000,
    };
    assert!(inverted.spread_bps().unwrap_err().contains("inverted"));

    let zero_bid = PricePair {
        bid_e8: 0,
        ask_e8: 10_000_000,
    };
    assert!(zero_bid.spread_bps().unwrap_err().contains("bid must be > 0"));

    let cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let mut bad_prices = sample_prices(NOW_UNIX - 5);
    bad_prices.noid_usd = inverted;
    let ctx = LadderContext {
        config: &cfg,
        prices: &bad_prices,
        now_unix: NOW_UNIX,
        last_noid_mid_e8: None,
        last_eth_mid_e8: None,
        last_sol_mid_e8: None,
        last_btc_mid_e8: None,
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
        eth_gas: None,
        cost_terms: false,
    };
    let errs = validate_price_breakers(&ctx).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("inverted")), "{errs:?}");
}

#[test]
fn audit_medium7_quote_id_rollover_non_collision() {
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    // Tick 1 at NOW_UNIX: quotes expire at NOW_UNIX + 300.
    let inp1 = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    let r1 = MakerEngine::tick(&cfg, &mut state, &inp1, LiveAuthorization::dry_run());
    assert!(!r1.halted);
    let ids1: HashSet<String> = r1.planned_quotes.iter().map(|q| q.quote_id.clone()).collect();
    assert!(!ids1.is_empty());

    // Tick 2 at NOW_UNIX + 301 with IDENTICAL prices (all Tick 1 quotes expired and roll over):
    let mut inp2 = healthy_tick_inputs(MakerChain::EthSepolia, 300_501);
    inp2.now_unix = NOW_UNIX + 301;
    inp2.price_result = Ok(sample_prices(NOW_UNIX + 295));
    let r2 = MakerEngine::tick(&cfg, &mut state, &inp2, LiveAuthorization::dry_run());
    assert!(!r2.halted);
    let ids2: HashSet<String> = r2.planned_quotes.iter().map(|q| q.quote_id.clone()).collect();
    let withdrawn: HashSet<String> = r2.withdraw_quote_ids.iter().cloned().collect();

    assert_eq!(withdrawn, ids1, "all expired quotes must be withdrawn");
    assert!(
        withdrawn.is_disjoint(&ids2),
        "rolled-over quote_ids MUST NOT collide with withdrawn expired quote_ids"
    );
}

#[test]
fn audit_medium9_eth_usdt_usdc_profile_quote_caps() {
    assert_eq!(
        MakerChain::EthMainnet.profile_max_quote_units(MakerAsset::Usdt),
        Some(2_500_000_000)
    );
    assert_eq!(
        MakerChain::EthMainnet.profile_max_quote_units(MakerAsset::Usdc),
        Some(2_500_000_000)
    );
    assert_eq!(
        MakerChain::EthSepolia.profile_max_quote_units(MakerAsset::Usdc),
        Some(25_000_000)
    );
    assert_eq!(
        MakerChain::EthRehearsal.profile_max_quote_units(MakerAsset::Usdt),
        Some(25_000_000)
    );

    // Verify EthMainnet USDT $5,000 tier clamps strictly <= 2,500 USDT (2,500,000,000 base units)!
    let mut cfg = sample_config(MakerChain::EthMainnet, MakerAsset::Usdt);
    cfg.mm_vault.budget_micronoid = 100_000_000_000;
    cfg.mm_vault.max_payout_micronoid = 50_000_000_000;
    cfg.risk.max_total_open_noid_micro = 100_000_000_000;
    cfg.risk.max_single_swap_noid_micro = 50_000_000_000;
    cfg.markets[0].tiers_usd_cents = vec![500_000]; // $5,000
    cfg.validate().unwrap();

    let prices = sample_prices(NOW_UNIX - 5);
    let ctx = LadderContext {
        config: &cfg,
        prices: &prices,
        now_unix: NOW_UNIX,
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
        eth_gas: None,
        cost_terms: false,
    };
    let quotes = compute_quote_ladder(&ctx).unwrap();
    assert!(!quotes.is_empty());
    for q in &quotes {
        assert!(q.quote_units <= 2_500_000_000, "quote_units={} > 2500 USDT", q.quote_units);
        assert!(q.clamped);
    }
}

#[test]
fn audit_low4_low5_low7_market_field_zero_anchor_config_err_and_fs_hygiene() {
    // [LOW-5]: Format 2a without explicit "market" rejected!
    let missing_market = r#"{"at":1760000000,"ticker":{"buy":"0.12","sell":"0.125"}}"#;
    assert!(parse_safetrade_prices_json(missing_market)
        .unwrap_err()
        .contains("explicit `market` field"));

    // [LOW-7]: last_*_mid_e8 == Some(0) rejected in MakerState::validate()!
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut st = MakerState::new(&params, 5_000_000_000).unwrap();
    st.last_noid_mid_e8 = Some(0);
    assert!(st.validate().unwrap_err().contains("last_noid_mid_e8"));
    st.last_noid_mid_e8 = None;
    st.last_eth_mid_e8 = Some(0);
    assert!(st.validate().unwrap_err().contains("last_eth_mid_e8"));
    st.last_eth_mid_e8 = None;
    st.last_sol_mid_e8 = Some(0);
    assert!(st.validate().unwrap_err().contains("last_sol_mid_e8"));
    st.last_sol_mid_e8 = None;

    // [LOW-7]: Invalid config early return in MakerEngine::tick increments consecutive_errors!
    let mut bad_cfg = cfg.clone();
    bad_cfg.version = 99;
    let rep = MakerEngine::tick(
        &bad_cfg,
        &mut st,
        &healthy_tick_inputs(MakerChain::EthSepolia, 300_500),
        LiveAuthorization::dry_run(),
    );
    assert!(rep.halted);
    assert_eq!(st.consecutive_errors, 1);

    // [LOW-7]: Unix hardlink & group/world-writable refusal on MakerConfig::load & MakerState::load!
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = TempDir::new().unwrap();
        let cfg_p = dir.path().join("cfg.json");
        let st_p = dir.path().join("st.json");
        cfg.save(&cfg_p, true).unwrap();
        st.save(&st_p).unwrap();

        // Group-writable refused
        std::fs::set_permissions(&cfg_p, std::fs::Permissions::from_mode(0o660)).unwrap();
        assert!(MakerConfig::load(&cfg_p)
            .unwrap_err()
            .contains("group/world-writable"));
        std::fs::set_permissions(&cfg_p, std::fs::Permissions::from_mode(0o600)).unwrap();

        // Hardlinked state file refused
        let hard = dir.path().join("st-hardlink.json");
        std::fs::hard_link(&st_p, &hard).unwrap();
        assert!(MakerState::load(&st_p)
            .unwrap_err()
            .contains("hardlinked"));
    }

    // [MEDIUM-1]: URL redaction helper scrubs credentials, paths, and query secrets!
    let raw_url = "https://rpc.example.org:8443/v1/key/SECRET_PATH?api_key=TOP_SECRET_999";
    let msg = format!("connect failed to {raw_url}: auth error ?api_key=TOP_SECRET_999");
    let clean = scrub_sensitive_urls(&msg, &[raw_url]);
    assert!(clean.contains("https://rpc.example.org:8443"), "{clean}");
    assert!(!clean.contains("SECRET_PATH") && !clean.contains("TOP_SECRET_999"), "{clean}");
}

// =========================================================================
// 5. Full CLI Integration & Audit Regression Tests (`swap-cli maker ...`)
// =========================================================================

#[test]
fn cli_end_to_end_init_check_tick_write_status_run() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let noid2_path = dir.path().join("noid2.json");

    let h_500 = "ab".repeat(32);
    let h_501 = "cd".repeat(32);
    write_noid_fixture_with_headers(&noid_path, 300_500, &h_500, true, 4, &[(300_500, &h_500)]);
    write_noid_fixture_with_headers(&noid2_path, 300_501, &h_501, true, 4, &[(300_500, &h_500)]);
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");

    // [LOW-7]: init refuses --out == --state!
    let (ok, _, err) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        cfg_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
    ]);
    assert!(!ok);
    assert!(err.contains("distinct files"), "{err}");

    // 1. init
    let (ok, out, err) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
        "--chain",
        "eth-sepolia",
        "--start-height",
        "300000",
        "--period-blocks",
        "2880",
        "--budget-micronoid",
        "100000000",
        "--vault-balance-micronoid",
        "105000000",
    ]);
    assert!(ok, "init failed: {err}");
    let init_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(init_v["ok"], true);
    assert_eq!(init_v["mode"], "dry-run");
    assert!(init_v["mm_vault_root_address"]
        .as_str()
        .unwrap()
        .starts_with("o1"));

    // 2. check
    let (ok, out, err) = run_cli(&["maker", "check", "--config", cfg_path.to_str().unwrap()]);
    assert!(ok, "check failed: {err}");
    let check_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(check_v["ok"], true);
    assert_eq!(
        check_v["mm_vault_root_address"],
        init_v["mm_vault_root_address"]
    );

    // 3. tick --write (dry-run default with dual noid fixtures agreeing at common height 300_500)
    let now_str = NOW_UNIX.to_string();
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--now",
        &now_str,
        "--write",
    ]);
    assert!(ok, "tick failed: {err}");
    let tick_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(tick_v["halted"], false, "{tick_v}");
    assert_eq!(tick_v["mode"], "dry-run");
    assert_eq!(tick_v["live_authorized"], false);
    assert_eq!(tick_v["simulated"], true);
    let planned_len = tick_v["planned_quotes"].as_array().unwrap().len();
    assert!(planned_len >= 2, "expected buy + sell quotes: {tick_v}");

    // 4. status
    let (ok, out, err) = run_cli(&[
        "maker",
        "status",
        "--state",
        state_path.to_str().unwrap(),
        "--config",
        cfg_path.to_str().unwrap(),
    ]);
    assert!(ok, "status failed: {err}");
    let status_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(status_v["version"], MAKER_STATE_VERSION);
    assert_eq!(status_v["active_quotes_count"], planned_len);
    assert_eq!(status_v["last_noid_tip"], 300_500);
    assert_eq!(status_v["vault_remaining_budget_micronoid"], 100_000_000);

    // 5. [HIGH-3]: run --max-ticks 20 --interval-secs 0 --write bounds retained reports to 16!
    let (ok, out, err) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--now",
        &now_str,
        "--interval-secs",
        "0",
        "--max-ticks",
        "20",
        "--write",
    ]);
    assert!(ok, "run failed: {err}");
    let run_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(run_v["ticks_executed"], 20);
    assert_eq!(run_v["halted_ticks"], 0);
    assert_eq!(run_v["stopped_reason"], "max_ticks");
    assert_eq!(
        run_v["reports"].as_array().unwrap().len(),
        16,
        "maker run must bound retained reports to 16"
    );
}

#[test]
fn audit_high3_high4_high5_cli_locks_live_refusals_forks_and_url_redaction() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let ks_path = dir.path().join("KILL");
    let price_path = dir.path().join("prices.json");
    let ch_path = dir.path().join("chain_health.json");
    let noid1_path = dir.path().join("noid1.json");
    let noid2_ok_path = dir.path().join("noid2_ok.json");
    let noid2_fork1_path = dir.path().join("noid2_fork1.json");
    let noid2_unsynced_path = dir.path().join("noid2_unsynced.json");
    let noid2_far_path = dir.path().join("noid2_far.json");

    let h_500 = "11".repeat(32);
    let h_500_fork = "ee".repeat(32);
    let h_501 = "22".repeat(32);
    write_noid_fixture_with_headers(&noid1_path, 300_500, &h_500, true, 4, &[(300_500, &h_500)]);
    write_noid_fixture_with_headers(&noid2_ok_path, 300_500, &h_500, true, 4, &[]);
    write_noid_fixture_with_headers(
        &noid2_fork1_path,
        300_501,
        &h_501,
        true,
        4,
        &[(300_500, &h_500_fork)],
    );
    write_noid_fixture(&noid2_unsynced_path, 300_500, &h_500, false, 4);
    write_noid_fixture(&noid2_far_path, 300_520, &h_501, true, 4);
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_chain_health_fixture(
        &ch_path,
        &[ChainHealth {
            chain: MakerChain::SolDevnet,
            dual_rpc_ok: true,
            program_immutable_ok: true,
            issues: Vec::new(),
        }],
    );

    let (ok, _, err) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
        "--chain",
        "sol-devnet",
        "--require-dual-rpc",
        "--kill-switch-file",
        ks_path.to_str().unwrap(),
    ]);
    assert!(ok, "init failed: {err}");
    let now_str = NOW_UNIX.to_string();

    // 1. [HIGH-3]: Exclusive SwapLock contention refuses concurrent --write cleanly!
    {
        let _held = SwapLock::acquire(&state_path, Duration::from_secs(1)).unwrap();
        let (ok, _, err) = run_cli(&[
            "maker",
            "tick",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-fixture",
            price_path.to_str().unwrap(),
            "--noid-fixture",
            noid1_path.to_str().unwrap(),
            "--noid-fixture-2",
            noid2_ok_path.to_str().unwrap(),
            "--chain-health-fixture",
            ch_path.to_str().unwrap(),
            "--now",
            &now_str,
            "--write",
            "--lock-timeout-secs",
            "1",
        ]);
        assert!(!ok, "concurrent --write must fail while SwapLock is held");
        assert!(err.contains("in use by another swap-cli command"), "{err}");
    }

    // 2. [HIGH-2]: With require_dual_rpc=true, passing --chain-health-fixture succeeds in DryRun!
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_ok_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok, "tick with chain-health-fixture failed: {err}");
    let ok_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(ok_v["halted"], false, "{ok_v}");

    // Without --chain-health-fixture under require_dual_rpc=true, tick HALTS fail-closed!
    let (ok, out, _) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_ok_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok);
    let missing_ch_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(missing_ch_v["halted"], true);
    assert!(missing_ch_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("missing required chain health")));

    // 3. [HIGH-4]: --live refused with offline fixtures!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_ok_path.to_str().unwrap(),
        "--live",
        "--i-understand-live-maker",
    ]);
    assert!(!ok);
    assert!(err.contains("--live is refused with offline fixtures"), "{err}");

    // 4. [HIGH-4]: --preflight-fixture refused together with live --noid-rpc!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-rpc",
        "http://127.0.0.1:9999",
        "--preflight-fixture",
        noid1_path.to_str().unwrap(),
    ]);
    assert!(!ok);
    assert!(err.contains("--preflight-fixture"), "{err}");

    // 5. [LOW-4]: Same non-localhost host on different ports refused for --noid-rpc-2!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-rpc",
        "https://provider.example.org:8545",
        "--noid-rpc-2",
        "https://provider.example.org:8546",
        "--transport",
        "curl",
    ]);
    assert!(!ok);
    assert!(err.contains("different host"), "{err}");

    // 6. [HIGH-5]: 1-block fork (common height 300_500 header hash mismatch) HALTS F5!
    let (ok, out, _) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_fork1_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok);
    let fork1_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(fork1_v["halted"], true);
    assert!(fork1_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("common height 300500")));

    // 7. [HIGH-5]: Node 2 unsynced (synced = false) HALTS F5!
    let (ok, out, _) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_unsynced_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok);
    let unsync_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(unsync_v["halted"], true);
    assert!(unsync_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("not synced")));

    // 8. [HIGH-5]: Tip divergence > 2 blocks HALTS F5!
    let (ok, out, _) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_far_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok);
    let f5_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(f5_v["halted"], true);
    assert!(f5_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("disagree on tip height")));

    // 9. [MEDIUM-1]: Dead live --noid-rpc with secret query string never leaks query in JSON/stderr!
    let closed = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_port = closed.local_addr().unwrap().port();
    drop(closed);
    let secret_rpc = format!("http://127.0.0.1:{dead_port}/secret_path?api_key=LEAK_TOKEN_777");
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-rpc",
        &secret_rpc,
        "--rpc-timeout",
        "1",
    ]);
    assert!(ok, "tick with dead RPC should return halted report: {err}");
    assert!(!out.contains("LEAK_TOKEN_777") && !out.contains("secret_path"), "{out}");
    assert!(!err.contains("LEAK_TOKEN_777") && !err.contains("secret_path"), "{err}");
    let dead_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(dead_v["halted"], true);

    // 10. Forbidden secret flag refused without echoing value!
    let (ok, _, err) = run_cli(&["maker", "tick", "--secret=SUPER_SECRET_123"]);
    assert!(!ok);
    assert!(
        err.contains("secrets are never accepted") && !err.contains("SUPER_SECRET_123"),
        "{err}"
    );

    // 11. maker run stops cleanly on kill-switch file!
    std::fs::write(&ks_path, b"halt").unwrap();
    let (ok, out, err) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_ok_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
        "--interval-secs",
        "0",
        "--max-ticks",
        "5",
    ]);
    assert!(ok, "run with kill switch failed: {err}");
    let ks_run: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(ks_run["ticks_executed"], 1);
    assert_eq!(ks_run["stopped_reason"], "kill_switch");
    assert_eq!(ks_run["final_report"]["halted"], true);
}

#[test]
fn cli_same_height_hash_fork_unsynced_preflight_and_transient_run_errors() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let price_ok = dir.path().join("price_ok.json");
    let price_stale = dir.path().join("price_stale.json");
    let noid1 = dir.path().join("noid1.json");
    let noid2_fork = dir.path().join("noid2_fork.json");
    let pf_unsynced = dir.path().join("pf_unsynced.json");
    let ch_path = dir.path().join("chain_health.json");

    write_noid_fixture(&noid1, 300_500, &"aa".repeat(32), true, 4);
    write_noid_fixture(&noid2_fork, 300_500, &"bb".repeat(32), true, 4);
    write_noid_fixture(&pf_unsynced, 300_500, &"aa".repeat(32), false, 4);
    write_price_fixture(&price_ok, NOW_UNIX - 5, "0.1200", "0.1204");
    write_price_fixture(&price_stale, NOW_UNIX - 500, "0.1200", "0.1204");
    write_chain_health_fixture(
        &ch_path,
        &[ChainHealth {
            chain: MakerChain::EthSepolia,
            dual_rpc_ok: true,
            program_immutable_ok: true,
            issues: Vec::new(),
        }],
    );

    let (ok, _, err) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
        "--chain",
        "eth-sepolia",
        "--require-dual-rpc",
    ]);
    assert!(ok, "init failed: {err}");
    let now_str = NOW_UNIX.to_string();

    // 1. Same-height best_hash fork halts F5!
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_ok.to_str().unwrap(),
        "--noid-fixture",
        noid1.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_fork.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok, "tick failed: {err}");
    let fork_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(fork_v["halted"], true);
    assert!(fork_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("disagree on best_hash")));

    // 2. Unsynced --preflight-fixture halts quoting!
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_ok.to_str().unwrap(),
        "--noid-fixture",
        noid1.to_str().unwrap(),
        "--preflight-fixture",
        pf_unsynced.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok, "preflight tick failed: {err}");
    let pf_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(pf_v["halted"], true);
    assert!(pf_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap().contains("parano1d preflight")));

    // 3. [LOW-7]: maker run catches transient gather_tick_inputs failure cleanly and stops at max_consecutive_errors!
    let missing_noid = dir.path().join("missing_noid.json");
    let (ok, out, err) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_stale.to_str().unwrap(),
        "--noid-fixture",
        missing_noid.to_str().unwrap(),
        "--now",
        &now_str,
        "--interval-secs",
        "0",
        "--max-ticks",
        "10",
    ]);
    assert!(ok, "run on transient error must emit clean JSON summary: {err}");
    let run_v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(run_v["ticks_executed"], 5);
    assert_eq!(run_v["halted_ticks"], 5);
    assert_eq!(run_v["stopped_reason"], "max_consecutive_errors");
    assert_eq!(run_v["consecutive_errors"], 5);
}

// =========================================================================
// 6. Stage 3A: Live Dual-RPC ETH + SOL Watchers & --quotes-out Export Tests
// =========================================================================

const REAL_ETH_CODE_FIXTURE: &str =
    concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/eth/locked.json");

fn real_htlc_bytecode_hex() -> String {
    let recorded: Value =
        serde_json::from_str(&std::fs::read_to_string(REAL_ETH_CODE_FIXTURE).unwrap()).unwrap();
    recorded["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["method"] == "eth_getCode")
        .unwrap()["result"]
        .as_str()
        .unwrap()
        .to_string()
}

fn system_now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Minimal loopback HTTP/1.1 mock server for JSON-RPC POST and price GET endpoints.
struct MockHttpServer {
    url: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockHttpServer {
    fn spawn<F>(handler: F) -> Self
    where
        F: Fn(&str, &[u8]) -> String + Send + Sync + 'static,
    {
        Self::spawn_path(move |verb, _path, body| (200, handler(verb, body)))
    }

    fn spawn_path<F>(handler: F) -> Self
    where
        F: Fn(&str, &str, &[u8]) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock loopback");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_bg = stop.clone();

        let handle = std::thread::spawn(move || {
            while !stop_bg.load(std::sync::atomic::Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        let _ = sock.set_nonblocking(false);
                        let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        let header_end = loop {
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break Some(pos);
                            }
                            match sock.read(&mut tmp) {
                                Ok(0) | Err(_) => break None,
                                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                            }
                        };
                        let Some(hend) = header_end else { continue };
                        let header_str = String::from_utf8_lossy(&buf[..hend]).to_string();
                        let first_line = header_str.lines().next().unwrap_or("");
                        let mut parts = first_line.split_whitespace();
                        let method_verb = parts.next().unwrap_or("GET");
                        let req_path = parts.next().unwrap_or("/");
                        let content_len: usize = header_str
                            .lines()
                            .filter_map(|l| l.split_once(':'))
                            .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, v)| v.trim().parse().ok())
                            .unwrap_or(0);
                        let mut body = buf[hend + 4..].to_vec();
                        while body.len() < content_len {
                            match sock.read(&mut tmp) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => body.extend_from_slice(&tmp[..n]),
                            }
                        }
                        body.truncate(content_len);
                        let (status_code, resp_body) = handler(method_verb, req_path, &body);
                        let reason = match status_code {
                            200 => "OK",
                            404 => "Not Found",
                            _ => "Error",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status_code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp_body.len(),
                            resp_body
                        );
                        let _ = sock.write_all(resp.as_bytes());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            url: format!("http://127.0.0.1:{port}"),
            stop,
            handle: Some(handle),
        }
    }

    fn spawn_rpc<F>(handler: F) -> Self
    where
        F: Fn(&str, &Value) -> Result<Value, (i64, String)> + Send + Sync + 'static,
    {
        Self::spawn(move |_verb, body| {
            let req: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
            let id = req.get("id").cloned().unwrap_or(json!(1));
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let params = req.get("params").cloned().unwrap_or(json!([]));
            let reply = match handler(method, &params) {
                Ok(res) => json!({"jsonrpc": "2.0", "id": id, "result": res}),
                Err((code, msg)) => {
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": msg}})
                }
            };
            serde_json::to_string(&reply).unwrap()
        })
    }
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn make_sol_program_accounts(
    program_id: &[u8; 32],
    upgrade_authority: Option<[u8; 32]>,
) -> (String, String, String, String) {
    let (pd_pda, _) =
        sol_htlc::crypto::find_program_address(&[program_id], &BPF_LOADER_UPGRADEABLE_ID)
            .expect("canonical programdata PDA");
    let mut prog_data = Vec::with_capacity(36);
    prog_data.extend_from_slice(&2u32.to_le_bytes()); // UPGRADEABLE_TAG_PROGRAM
    prog_data.extend_from_slice(&pd_pda);

    let mut pd_bytes = Vec::with_capacity(64);
    pd_bytes.extend_from_slice(&3u32.to_le_bytes()); // UPGRADEABLE_TAG_PROGRAMDATA
    pd_bytes.extend_from_slice(&100u64.to_le_bytes()); // slot
    match upgrade_authority {
        None => {
            pd_bytes.push(0u8);
            pd_bytes.extend_from_slice(&[0u8; 32]);
        }
        Some(auth) => {
            pd_bytes.push(1u8);
            pd_bytes.extend_from_slice(&auth);
        }
    }
    pd_bytes.extend_from_slice(b"\x7fELF");
    pd_bytes.extend_from_slice(&[0u8; 16]);

    (
        pubkey_b58(program_id),
        encode_base64(&prog_data),
        pubkey_b58(&pd_pda),
        encode_base64(&pd_bytes),
    )
}

fn make_sol_rpc_handler(
    genesis_hash: String,
    slot: u64,
    block_time: i64,
    program_id: [u8; 32],
    upgrade_authority: Option<[u8; 32]>,
) -> impl Fn(&str, &Value) -> Result<Value, (i64, String)> + Send + Sync + 'static {
    let (prog_b58, prog_b64, pd_b58, pd_b64) =
        make_sol_program_accounts(&program_id, upgrade_authority);
    move |method: &str, params: &Value| match method {
        "getGenesisHash" => Ok(json!(genesis_hash)),
        "getSlot" => Ok(json!(slot)),
        "getBlockTime" => Ok(json!(block_time)),
        "getBalance" => Ok(json!({"context": {"slot": slot}, "value": 5_000_000u64})),
        "getMinimumBalanceForRentExemption" => match params.get(0).and_then(Value::as_u64) {
            Some(0) => Ok(json!(890_880u64)),
            Some(165) => Ok(json!(2_039_280u64)),
            Some(228) => Ok(json!(2_477_760u64)),
            Some(n) => Ok(json!(890_880u64.saturating_add(n.saturating_mul(6_960u64)))),
            None => Err((-32602, "missing dataLen".to_string())),
        },
        "getAccountInfo" => {
            let pk = params.get(0).and_then(Value::as_str).unwrap_or("");
            if pk == prog_b58 {
                Ok(json!({
                    "context": {"slot": slot},
                    "value": {
                        "lamports": 1_000_000u64,
                        "owner": BPF_LOADER_UPGRADEABLE_ID_B58,
                        "executable": true,
                        "data": [prog_b64, "base64"]
                    }
                }))
            } else if pk == pd_b58 {
                Ok(json!({
                    "context": {"slot": slot},
                    "value": {
                        "lamports": 10_000_000u64,
                        "owner": BPF_LOADER_UPGRADEABLE_ID_B58,
                        "executable": false,
                        "data": [pd_b64, "base64"]
                    }
                }))
            } else {
                Ok(json!({"context": {"slot": slot}, "value": null}))
            }
        }
        other => Err((-32601, format!("method not found: {other}"))),
    }
}

#[test]
fn stage3a_live_dual_rpc_end_to_end_noid_eth_sol_prices_and_quotes_out() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let quotes_path = dir.path().join("quotes.json");

    let now = system_now_unix();
    let noid_hash = "ab".repeat(32);
    let eth_htlc_addr = "0x1234567890abcdef1234567890abcdef12345678";
    let real_code = real_htlc_bytecode_hex();
    let sol_program_id = [0x42u8; 32];
    let sol_program_b58 = pubkey_b58(&sol_program_id);
    let custom_sol_genesis = pubkey_b58(&[0x77u8; 32]);

    // 1. Live dual Parano1d servers
    let make_noid_srv = || {
        let hash = noid_hash.clone();
        MockHttpServer::spawn_rpc(move |method, _| match method {
            "paranoid_blockCount" => Ok(json!(300_500u64)),
            "paranoid_getContractProtocol" => Ok(json!({
                "tip_height": 300_500u64,
                "activation_height": 279_370u64,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30u64,
                "abi_version": 3u16,
                "instructions": 16usize,
                "persistent_registers": 2usize,
                "classes": [
                    { "class": "default", "pages": 1usize, "live_inputs": 1usize, "contract_calls": 1usize }
                ]
            })),
            "paranoid_getPeerCount" => Ok(json!(6u64)),
            "paranoid_getNodeStatus" => Ok(json!({
                "synced": true,
                "testnet": false,
                "isolated_mining": false,
                "p2p_healthy": true,
                "p2p_connected_peers": 6usize,
                "p2p_dispatchable_peers": 6usize
            })),
            "paranoid_getChainInfo" => Ok(json!({
                "height": 300_500u64,
                "best_hash": hash,
                "active_slot_count": 1000u64,
                "log_slots": 24u32
            })),
            _ => Err((-32601, "method not found".to_string())),
        })
    };
    let noid1 = make_noid_srv();
    let noid2 = make_noid_srv();

    // 2. Live dual ETH Sepolia servers (serving real pinned HTLC bytecode)
    let make_eth_srv = |block_num: u64| {
        let code = real_code.clone();
        let h_100 = format!("0x{}", "cc".repeat(32));
        let h_101 = format!("0x{}", "dd".repeat(32));
        let ts = format!("0x{:x}", now.saturating_sub(15));
        MockHttpServer::spawn_rpc(move |method, params| match method {
            "eth_chainId" => Ok(json!("0xaa36a7")), // 11155111 Sepolia
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => {
                let tag = params.get(0).and_then(Value::as_str).unwrap_or("");
                match tag {
                    "finalized" => Ok(json!({
                        "number": format!("0x{block_num:x}"),
                        "hash": if block_num == 100 { &h_100 } else { &h_101 },
                        "timestamp": ts
                    })),
                    "0x64" => Ok(json!({
                        "number": "0x64",
                        "hash": h_100,
                        "timestamp": ts
                    })),
                    _ => Ok(Value::Null),
                }
            }
            "eth_getCode" => Ok(json!(code)),
            other => Err((-32601, format!("unknown {other}"))),
        })
    };
    let eth1 = make_eth_srv(100);
    let eth2 = make_eth_srv(101); // 1 block ahead, agreeing at common block 100!

    // 3. Live dual SOL Devnet servers (immutable program, custom genesis override)
    let sol1 = MockHttpServer::spawn_rpc(make_sol_rpc_handler(
        custom_sol_genesis.clone(),
        500_000,
        (now.saturating_sub(5)) as i64,
        sol_program_id,
        None,
    ));
    let sol2 = MockHttpServer::spawn_rpc(make_sol_rpc_handler(
        custom_sol_genesis.clone(),
        500_004,
        (now.saturating_sub(4)) as i64,
        sol_program_id,
        None,
    ));

    // 4. Live SafeTrade price server
    let price_body = serde_json::to_string(&json!({
        "observed_at": now.saturating_sub(3),
        "venue": "safetrade",
        "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
        "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
        "sol_usd": { "bid": "150.00", "ask": "150.50" },
        "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
        "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
    }))
    .unwrap();
    let price_srv = MockHttpServer::spawn(move |_verb, _body| price_body.clone());

    // 5. Dual-market config (EthSepolia + SolDevnet, require_dual_rpc = true)
    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.markets.push(MarketConfig::default_for(
        MakerChain::SolDevnet,
        MakerAsset::Sol,
        10_000_000_000,
    ));
    cfg.risk.require_dual_rpc = true;
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    let st = MakerState::new(&params, 11_000_000_000).unwrap();
    st.save(&state_path).unwrap();

    // 6. Execute live dual-RPC tick with --live --i-understand-live-maker --write --quotes-out!
    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_srv.url,
        "--noid-rpc",
        &noid1.url,
        "--noid-rpc-2",
        &noid2.url,
        "--eth-rpc",
        &eth1.url,
        "--eth-rpc-2",
        &eth2.url,
        "--eth-htlc-addr",
        eth_htlc_addr,
        "--sol-rpc",
        &sol1.url,
        "--sol-rpc-2",
        &sol2.url,
        "--sol-program-id",
        &sol_program_b58,
        "--sol-genesis-hash",
        &custom_sol_genesis,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--write",
        "--live",
        "--i-understand-live-maker",
    ]);
    assert!(ok, "live dual-RPC tick failed: {err}");
    let rep: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(rep["halted"], false, "unexpected halt: {rep}");
    assert_eq!(rep["mode"], "live");
    assert_eq!(rep["live_authorized"], true);
    assert_eq!(rep["simulated"], false);

    // Verify atomic 0600 --quotes-out JSON matches orderbook.js schema exactly!
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&quotes_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "--quotes-out must be 0600, got {:04o}", mode);
    }
    let exported: Value =
        serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(exported["version"], 1);
    assert_eq!(exported["mode"], "live");
    assert_eq!(exported["simulated"], false);
    assert_eq!(exported["halted"], false);
    assert_eq!(exported["halt_reasons"], json!([]));
    assert!(exported["generated_at"].as_u64().unwrap() >= now.saturating_sub(5));

    let quotes = exported["quotes"].as_array().unwrap();
    assert!(quotes.iter().any(|q| q["chain"] == "eth" && q["network"] == "sepolia" && q["asset"] == "ETH"));
    assert!(quotes.iter().any(|q| q["chain"] == "sol" && q["network"] == "devnet" && q["asset"] == "SOL"));
    for q in quotes {
        // Base-10 decimal strings for JS BigInt precision!
        let nm = q["noid_micro"].as_str().expect("noid_micro must be string");
        let qu = q["quote_units"].as_str().expect("quote_units must be string");
        let ep = q["eff_price_e8"].as_str().expect("eff_price_e8 must be string");
        assert!(nm.parse::<u64>().unwrap() >= MIN_NOID_DUST_MICRO);
        assert!(qu.parse::<u128>().unwrap() > 0);
        assert!(ep.parse::<u128>().unwrap() > 0);
        assert!(q["quote_id"].as_str().is_some_and(|s| !s.is_empty()));
        assert!(matches!(q["side"].as_str(), Some("buy-noid" | "sell-noid")));
        assert!(q["expires_at"].as_u64().unwrap() > now);
    }
}

#[test]
fn stage3a_eth_watcher_fail_closed_single_node_wrong_chain_fork_stale_and_bad_bytecode() {
    let real_code = real_htlc_bytecode_hex();
    let htlc_addr = "0x1234567890abcdef1234567890abcdef12345678";
    let h_100 = format!("0x{}", "aa".repeat(32));
    let h_100_fork = format!("0x{}", "ff".repeat(32));
    let h_101 = format!("0x{}", "bb".repeat(32));
    let fresh_ts = format!("0x{:x}", NOW_UNIX - 30);
    let pos_ok_ts = format!("0x{:x}", NOW_UNIX - 1_000); // Real PoS finality lag (<= 1,740s on Sepolia/Mainnet)
    let stale_pos_ts = format!("0x{:x}", NOW_UNIX - 1_800); // Exceeds 1,740s on Sepolia/Mainnet
    let stale_reh_ts = format!("0x{:x}", NOW_UNIX - 700); // Exceeds 600s on Rehearsal

    let make_eth_rpc = |chain_hex: &'static str,
                        block_num: u64,
                        block_hash: String,
                        common_hash: String,
                        ts: String,
                        code: String,
                        null_finalized: bool| {
        ScriptedRpc(move |method: &str, params: &Value| match method {
            "eth_chainId" => Ok(json!(chain_hex)),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => {
                let tag = params.get(0).and_then(Value::as_str).unwrap_or("");
                match tag {
                    "finalized" if null_finalized => Ok(Value::Null),
                    "finalized" | "latest" => Ok(json!({
                        "number": format!("0x{block_num:x}"),
                        "hash": block_hash,
                        "timestamp": ts
                    })),
                    "0x64" => Ok(json!({
                        "number": "0x64",
                        "hash": common_hash,
                        "timestamp": ts
                    })),
                    _ => Ok(Value::Null),
                }
            }
            "eth_getCode" => Ok(json!(code)),
            _ => Err(swap_cli::watch::RpcError::Remote {
                code: -32601,
                message: "unknown".into(),
            }),
        })
    };

    // 1. Single-node when require_dual = true -> FAIL CLOSED!
    let r1 = make_eth_rpc(
        "0xaa36a7",
        100,
        h_100.clone(),
        h_100.clone(),
        fresh_ts.clone(),
        real_code.clone(),
        false,
    );
    let ch_single = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r1,
        None,
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_single.dual_rpc_ok);
    assert!(!ch_single.program_immutable_ok);

    // 2. Wrong chain_id (Mainnet 0x1 on EthSepolia) -> FAIL CLOSED!
    let r_wrong_cid = make_eth_rpc(
        "0x1",
        100,
        h_100.clone(),
        h_100.clone(),
        fresh_ts.clone(),
        real_code.clone(),
        false,
    );
    let ch_cid = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r1,
        Some(&r_wrong_cid),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_cid.dual_rpc_ok);
    assert!(ch_cid.issues.iter().any(|i| i.contains("chain_id")));

    // 3. 1-block fork hash mismatch at common height 100 -> FAIL CLOSED!
    let r2_fork = make_eth_rpc(
        "0xaa36a7",
        101,
        h_101.clone(),
        h_100_fork,
        fresh_ts.clone(),
        real_code.clone(),
        false,
    );
    let ch_fork = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r1,
        Some(&r2_fork),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_fork.dual_rpc_ok);
    assert!(ch_fork
        .issues
        .iter()
        .any(|i| i.contains("fork detected at common block 100")));

    // 4. 1-block non-fork agreement -> PASSES BOTH dual_rpc_ok & program_immutable_ok!
    let r2_ok = make_eth_rpc(
        "0xaa36a7",
        101,
        h_101,
        h_100.clone(),
        fresh_ts.clone(),
        real_code.clone(),
        false,
    );
    let ch_ok = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r1,
        Some(&r2_ok),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(ch_ok.dual_rpc_ok && ch_ok.program_immutable_ok, "{ch_ok:?}");

    // 5. Empty bytecode ("0x") -> FAIL CLOSED!
    let r_empty = make_eth_rpc(
        "0xaa36a7",
        100,
        h_100.clone(),
        h_100.clone(),
        fresh_ts.clone(),
        "0x".to_string(),
        false,
    );
    let ch_empty = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r_empty,
        Some(&r_empty),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_empty.program_immutable_ok && !ch_empty.dual_rpc_ok);
    assert!(ch_empty.issues.iter().any(|i| i.contains("empty bytecode")));

    // 6. Wrong bytecode hash -> FAIL CLOSED!
    let r_wrong_code = make_eth_rpc(
        "0xaa36a7",
        100,
        h_100.clone(),
        h_100.clone(),
        fresh_ts.clone(),
        "0x6080604052".to_string(),
        false,
    );
    let ch_bad_code = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r_wrong_code,
        Some(&r_wrong_code),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_bad_code.program_immutable_ok && !ch_bad_code.dual_rpc_ok);
    assert!(ch_bad_code
        .issues
        .iter()
        .any(|i| i.contains("HTLC_CODE_HASH")));

    // 7. [MEDIUM-5] PoS finality lag: 1,000s accepted on Sepolia (<= 1,740s),
    //    1,800s rejected on Sepolia (> 1,740s), and 700s rejected on Rehearsal (> 600s)!
    let r_pos_ok = make_eth_rpc(
        "0xaa36a7",
        100,
        h_100.clone(),
        h_100.clone(),
        pos_ok_ts,
        real_code.clone(),
        false,
    );
    let ch_pos_ok = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r_pos_ok,
        Some(&r_pos_ok),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(
        ch_pos_ok.dual_rpc_ok && ch_pos_ok.program_immutable_ok,
        "real 1,000s PoS finalized lag must be accepted on Sepolia: {ch_pos_ok:?}"
    );

    let r_stale = make_eth_rpc(
        "0xaa36a7",
        100,
        h_100.clone(),
        h_100.clone(),
        stale_pos_ts,
        real_code.clone(),
        false,
    );
    let ch_stale = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r_stale,
        Some(&r_stale),
        Some(htlc_addr),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_stale.dual_rpc_ok);
    assert!(ch_stale.issues.iter().any(|i| i.contains("stale Ethereum")));

    let r_reh_stale = make_eth_rpc(
        "0x7a69",
        100,
        h_100.clone(),
        h_100.clone(),
        stale_reh_ts,
        real_code.clone(),
        false,
    );
    let ch_reh_stale = poll_eth_chain_health(
        MakerChain::EthRehearsal,
        &r_reh_stale,
        None,
        Some(htlc_addr),
        NOW_UNIX,
        false,
        &[],
    );
    assert!(!ch_reh_stale.dual_rpc_ok);
    assert!(ch_reh_stale
        .issues
        .iter()
        .any(|i| i.contains("stale Ethereum")));

    // 8. EthMainnet refuses fallback when "finalized" is null; EthRehearsal falls back to "latest"!
    let r_main_null = make_eth_rpc(
        "0x1",
        100,
        h_100.clone(),
        h_100.clone(),
        fresh_ts.clone(),
        real_code.clone(),
        true,
    );
    let ch_main_null = poll_eth_chain_health(
        MakerChain::EthMainnet,
        &r_main_null,
        Some(&r_main_null),
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_main_null.dual_rpc_ok);
    assert!(ch_main_null
        .issues
        .iter()
        .any(|i| i.contains("fallback to latest is forbidden")));

    let r_reh_null = make_eth_rpc(
        "0x7a69", // 31337
        100,
        h_100.clone(),
        h_100,
        fresh_ts,
        real_code,
        true,
    );
    let ch_reh = poll_eth_chain_health(
        MakerChain::EthRehearsal,
        &r_reh_null,
        None,
        Some(htlc_addr),
        NOW_UNIX,
        false,
        &[],
    );
    assert!(ch_reh.dual_rpc_ok && ch_reh.program_immutable_ok, "{ch_reh:?}");
}

#[test]
fn stage3a_sol_watcher_fail_closed_mutable_skew_genesis_and_mainnet_override() {
    let prog_id = [0x55u8; 32];
    let prog_b58 = pubkey_b58(&prog_id);
    let fresh_bt = (NOW_UNIX - 10) as i64;
    let stale_bt = (NOW_UNIX - 400) as i64;

    let make_rpc = |genesis: &str, slot: u64, bt: i64, auth: Option<[u8; 32]>| {
        let handler = make_sol_rpc_handler(genesis.to_string(), slot, bt, prog_id, auth);
        ScriptedRpc(move |m: &str, p: &Value| {
            handler(m, p).map_err(|(code, message)| swap_cli::watch::RpcError::Remote {
                code,
                message,
            })
        })
    };

    // 1. Mutable program detected on SolDevnet (program_immutable_ok == false) AND fails closed on SolMainnet!
    let r_mut_dev = make_rpc(DEVNET_GENESIS_HASH, 500_000, fresh_bt, Some([0x99u8; 32]));
    let ch_mut_dev = poll_sol_chain_health(
        MakerChain::SolDevnet,
        &r_mut_dev,
        Some(&r_mut_dev),
        &prog_b58,
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_mut_dev.program_immutable_ok);
    assert!(ch_mut_dev.issues.iter().any(|i| i.contains("mutable")));

    let r_mut_main = make_rpc(MAINNET_GENESIS_HASH, 500_000, fresh_bt, Some([0x99u8; 32]));
    let ch_mut_main = poll_sol_chain_health(
        MakerChain::SolMainnet,
        &r_mut_main,
        Some(&r_mut_main),
        &prog_b58,
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_mut_main.program_immutable_ok && !ch_mut_main.dual_rpc_ok);

    // 2. Slot skew > 50 fails closed!
    let r_ok = make_rpc(DEVNET_GENESIS_HASH, 500_000, fresh_bt, None);
    let r_skew = make_rpc(DEVNET_GENESIS_HASH, 500_060, fresh_bt, None);
    let ch_skew = poll_sol_chain_health(
        MakerChain::SolDevnet,
        &r_ok,
        Some(&r_skew),
        &prog_b58,
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_skew.dual_rpc_ok);
    assert!(ch_skew.issues.iter().any(|i| i.contains("max_slot_skew")));

    // 3. Wrong genesis hash fails closed!
    let r_wrong_gen = make_rpc(&pubkey_b58(&[0x33u8; 32]), 500_000, fresh_bt, None);
    let ch_gen = poll_sol_chain_health(
        MakerChain::SolDevnet,
        &r_wrong_gen,
        Some(&r_wrong_gen),
        &prog_b58,
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_gen.dual_rpc_ok);
    assert!(ch_gen
        .issues
        .iter()
        .any(|i| i.contains("genesis hash mismatch")));

    // 4. Stale Solana blockTime (> 300s) fails closed!
    let r_stale = make_rpc(DEVNET_GENESIS_HASH, 500_000, stale_bt, None);
    let ch_stale = poll_sol_chain_health(
        MakerChain::SolDevnet,
        &r_stale,
        Some(&r_stale),
        &prog_b58,
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_stale.dual_rpc_ok);
    assert!(ch_stale.issues.iter().any(|i| i.contains("stale Solana")));

    // 5. --sol-genesis-hash MAINNET_GENESIS_HASH on SolDevnet refused by BOTH watcher AND CLI!
    let ch_mm_on_dev = poll_sol_chain_health(
        MakerChain::SolDevnet,
        &r_ok,
        Some(&r_ok),
        &prog_b58,
        Some(MAINNET_GENESIS_HASH),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_mm_on_dev.dual_rpc_ok);
    assert!(ch_mm_on_dev
        .issues
        .iter()
        .any(|i| i.contains("MAINNET_GENESIS_HASH")));

    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("sol.json");
    let state_path = dir.path().join("sol-state.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let cfg = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 5_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--sol-rpc",
        "http://127.0.0.1:18899",
        "--sol-program-id",
        &prog_b58,
        "--sol-genesis-hash",
        MAINNET_GENESIS_HASH,
    ]);
    assert!(!ok);
    assert!(err.contains("MAINNET_GENESIS_HASH"), "{err}");
}

#[test]
fn stage3a_eth_and_sol_api_key_url_redaction_and_quotes_out_hygiene() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let quotes_path = dir.path().join("quotes.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let ch_path = dir.path().join("ch.json");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.markets.push(MarketConfig::default_for(
        MakerChain::SolDevnet,
        MakerAsset::Sol,
        10_000_000_000,
    ));
    cfg.risk.require_dual_rpc = true;
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 5_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();

    let now = system_now_unix();
    write_price_fixture(&price_path, now.saturating_sub(5), "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);
    write_chain_health_fixture(&ch_path, &[]);

    let sol_prog_b58 = pubkey_b58(&[0x61u8; 32]);

    // 1. Dead loopback ports with secret API keys in ETH and SOL URLs must NEVER leak!
    let closed_eth = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_eth_port = closed_eth.local_addr().unwrap().port();
    drop(closed_eth);
    let closed_sol = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_sol_port = closed_sol.local_addr().unwrap().port();
    drop(closed_sol);

    let eth_secret_url =
        format!("http://127.0.0.1:{dead_eth_port}/v2/ETH_SECRET_PATH?api_key=ETH_KEY_999");
    let sol_secret_url =
        format!("http://127.0.0.1:{dead_sol_port}/v2/SOL_SECRET_PATH?api_key=SOL_KEY_888");

    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--eth-rpc",
        &eth_secret_url,
        "--sol-rpc",
        &sol_secret_url,
        "--sol-program-id",
        &sol_prog_b58,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--write",
        "--rpc-timeout",
        "1",
    ]);
    assert!(ok, "halted tick should return JSON report cleanly: {err}");
    let rep: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(rep["halted"], true);

    let persisted_state = std::fs::read_to_string(&state_path).unwrap();
    let exported_quotes = std::fs::read_to_string(&quotes_path).unwrap();
    for secret in ["ETH_SECRET_PATH", "ETH_KEY_999", "SOL_SECRET_PATH", "SOL_KEY_888"] {
        assert!(!out.contains(secret), "stdout leaked {secret}: {out}");
        assert!(!err.contains(secret), "stderr leaked {secret}: {err}");
        assert!(
            !persisted_state.contains(secret),
            "state leaked {secret}: {persisted_state}"
        );
        assert!(
            !exported_quotes.contains(secret),
            "quotes-out leaked {secret}: {exported_quotes}"
        );
    }

    // Halted --quotes-out snapshot reflects halted=true, empty quotes, "dry-run" mode!
    let qv: Value = serde_json::from_str(&exported_quotes).unwrap();
    assert_eq!(qv["version"], 1);
    assert_eq!(qv["mode"], "dry-run");
    assert_eq!(qv["simulated"], true);
    assert_eq!(qv["halted"], true);
    assert_eq!(qv["quotes"], json!([]));

    // 2. --quotes-out refuses colliding with --config or --state!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--quotes-out",
        cfg_path.to_str().unwrap(),
    ]);
    assert!(!ok && err.contains("must not point to --config"), "{err}");

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--quotes-out",
        state_path.to_str().unwrap(),
    ]);
    assert!(!ok && err.contains("must not point to --state"), "{err}");

    // 3. --quotes-out refuses symlink target!
    #[cfg(unix)]
    {
        let link_q = dir.path().join("quotes-link.json");
        std::os::unix::fs::symlink(&quotes_path, &link_q).unwrap();
        let (ok, _, err) = run_cli(&[
            "maker",
            "tick",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-fixture",
            price_path.to_str().unwrap(),
            "--noid-fixture",
            noid_path.to_str().unwrap(),
            "--quotes-out",
            link_q.to_str().unwrap(),
        ]);
        assert!(!ok && err.contains("symlink"), "{err}");
    }

    // 4. --now and --chain-health-fixture refused with --eth-rpc or --sol-rpc!
    let now_str = now.to_string();
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--eth-rpc",
        "http://127.0.0.1:18545",
        "--now",
        &now_str,
    ]);
    assert!(!ok && err.contains("--now"), "{err}");

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--sol-rpc",
        "http://127.0.0.1:18899",
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
    ]);
    assert!(!ok && err.contains("--chain-health-fixture"), "{err}");
}

// ---------------------------------------------------------------------------
// Stage 3 Independent Adversarial Audit Regression Tests (1c9a523d)
// ---------------------------------------------------------------------------

fn sample_quote_level(chain: MakerChain, asset: MakerAsset, idx: usize) -> QuoteLevel {
    QuoteLevel {
        quote_id: format!("q-{idx}"),
        chain,
        asset,
        side: QuoteSide::BuyNoid,
        tier_index: 0,
        tier_usd_cents: 10_000,
        noid_usd_price_e8: 12_000_000,
        spread_bps: 100,
        skew_bps: 0,
        noid_micro: 1_000_000,
        quote_units: 100_000_000_000_000_000,
        clamped: false,
        expires_at: NOW_UNIX + 300,
        gas_reserved_wei: None,
    }
}

fn empty_tick_report(mode: MakerMode, halted: bool) -> MakerTickReport {
    MakerTickReport {
        mode,
        live_authorized: mode == MakerMode::Live && !halted,
        halted,
        halt_reasons: Vec::new(),
        warnings: Vec::new(),
        noid_tip: 300_500,
        vault_remaining_budget_micronoid: 100_000_000,
        vault_balance_micronoid: 5_000_000_000,
        open_swaps_count: 0,
        open_noid_micro: 0,
        planned_quotes: Vec::new(),
        withdraw_quote_ids: Vec::new(),
        active_swap_checks: Vec::new(),
        simulated: mode != MakerMode::Live,
    }
}

#[test]
fn stage3_audit_high3_quotes_out_schema_caps_utf8_and_eth_rehearsal_refusal() {
    let dir = TempDir::new().unwrap();
    let q_path = dir.path().join("quotes.json");

    // 1. DryRun -> mode == "dry-run", simulated == true; caps quotes & withdraw_quote_ids <= 256.
    let mut rep_dry = empty_tick_report(MakerMode::DryRun, false);
    rep_dry.planned_quotes = (0..300)
        .map(|i| sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, i))
        .collect();
    rep_dry.withdraw_quote_ids = (0..300).map(|i| format!("w-{i}")).collect();
    write_quotes_snapshot(&q_path, &rep_dry, NOW_UNIX).unwrap();
    let v_dry: Value = serde_json::from_str(&std::fs::read_to_string(&q_path).unwrap()).unwrap();
    assert_eq!(v_dry["mode"], "dry-run");
    assert_eq!(v_dry["simulated"], true);
    assert_eq!(v_dry["halted"], false);
    assert_eq!(v_dry["quotes"].as_array().unwrap().len(), 256);
    assert_eq!(v_dry["withdraw_quote_ids"].as_array().unwrap().len(), 256);

    // 2. Live (not halted) -> mode == "live", simulated == false.
    let mut rep_live = empty_tick_report(MakerMode::Live, false);
    rep_live.planned_quotes = vec![sample_quote_level(MakerChain::SolDevnet, MakerAsset::Sol, 0)];
    write_quotes_snapshot(&q_path, &rep_live, NOW_UNIX).unwrap();
    let v_live: Value = serde_json::from_str(&std::fs::read_to_string(&q_path).unwrap()).unwrap();
    assert_eq!(v_live["mode"], "live");
    assert_eq!(v_live["simulated"], false);
    assert_eq!(v_live["quotes"].as_array().unwrap().len(), 1);
    assert_eq!(v_live["quotes"][0]["chain"], "sol");
    assert_eq!(v_live["quotes"][0]["network"], "devnet");

    // 3. Halted report with non-empty planned_quotes + >64 multi-byte UTF-8 halt_reasons:
    //    quotes MUST be empty, halt_reasons capped to 64, each <= 512 bytes AND <= 512 UTF-16 units!
    let mut rep_halted = empty_tick_report(MakerMode::DryRun, true);
    rep_halted.simulated = false; // deliberately inconsistent: exporter must derive simulated from mode
    rep_halted.planned_quotes = vec![sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 1)];
    rep_halted.halt_reasons = (0..80)
        .map(|i| {
            if i == 0 {
                "é".repeat(300) // 600 UTF-8 bytes, 300 chars
            } else if i == 1 {
                "🚀".repeat(200) // 800 UTF-8 bytes, 400 UTF-16 code units, 200 chars
            } else {
                format!("halt reason #{i}: {}", "x".repeat(700))
            }
        })
        .collect();
    write_quotes_snapshot(&q_path, &rep_halted, NOW_UNIX).unwrap();
    let v_halted: Value =
        serde_json::from_str(&std::fs::read_to_string(&q_path).unwrap()).unwrap();
    assert_eq!(v_halted["mode"], "dry-run");
    assert_eq!(v_halted["simulated"], true);
    assert_eq!(v_halted["halted"], true);
    assert_eq!(v_halted["quotes"], json!([]));
    let reasons = v_halted["halt_reasons"].as_array().unwrap();
    assert_eq!(reasons.len(), 64);
    for r in reasons {
        let s = r.as_str().unwrap();
        assert!(s.len() <= 512, "UTF-8 byte length {} > 512", s.len());
        assert!(s.chars().count() <= 512);
        assert!(s.encode_utf16().count() <= 512);
    }
    // Verify multi-byte truncation preserved valid characters without panicking or overrunning.
    assert!(reasons[0].as_str().unwrap().starts_with("ééé"));
    assert_eq!(reasons[0].as_str().unwrap().len(), 512); // 256 * 2 bytes
    assert!(reasons[1].as_str().unwrap().starts_with("🚀🚀🚀"));
    assert_eq!(reasons[1].as_str().unwrap().len(), 512); // 128 * 4 bytes

    // 4. Direct write_quotes_snapshot refuses EthRehearsal quote (eth/localnet unsupported).
    let mut rep_reh = empty_tick_report(MakerMode::DryRun, false);
    rep_reh.planned_quotes = vec![sample_quote_level(
        MakerChain::EthRehearsal,
        MakerAsset::Eth,
        0,
    )];
    let err_reh = write_quotes_snapshot(&q_path, &rep_reh, NOW_UNIX).unwrap_err();
    assert!(err_reh.contains("eth-rehearsal"), "{err_reh}");

    // 5. CLI refuses --quotes-out when EthRehearsal is enabled in config.
    let cfg_path = dir.path().join("eth-reh.json");
    let state_path = dir.path().join("eth-reh-state.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let cfg = sample_config(MakerChain::EthRehearsal, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 5_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--quotes-out",
        q_path.to_str().unwrap(),
    ]);
    assert!(!ok);
    assert!(err.contains("eth-rehearsal"), "{err}");
}

#[test]
fn stage3_audit_high4_live_dual_rpc_non_mainnet_and_failing_second_rpc() {
    let real_code = real_htlc_bytecode_hex();
    let htlc_addr = "0x1234567890abcdef1234567890abcdef12345678";
    let sol_prog_id = [0x5au8; 32];
    let sol_prog_b58 = pubkey_b58(&sol_prog_id);
    let custom_genesis = pubkey_b58(&[0x7au8; 32]);
    let now = system_now_unix();

    // 1. Failing second RPC on SolRehearsal & SolDevnet with require_dual = false:
    //    MUST set dual_rpc_ok == false, program_immutable_ok == false, and include second error!
    let sol_ok_handler = make_sol_rpc_handler(
        custom_genesis.clone(),
        500_000,
        (NOW_UNIX - 10) as i64,
        sol_prog_id,
        None,
    );
    let sol_primary = ScriptedRpc(move |m: &str, p: &Value| {
        sol_ok_handler(m, p).map_err(|(code, message)| swap_cli::watch::RpcError::Remote {
            code,
            message,
        })
    });
    let sol_failing_second = ScriptedRpc(|_m: &str, _p: &Value| {
        Err(swap_cli::watch::RpcError::Transport(
            "second sol node connection refused".to_string(),
        ))
    });

    for chain in [MakerChain::SolRehearsal, MakerChain::SolDevnet] {
        let ch = poll_sol_chain_health(
            chain,
            &sol_primary,
            Some(&sol_failing_second),
            &sol_prog_b58,
            Some(&custom_genesis),
            NOW_UNIX,
            false,
            &[],
        );
        assert!(!ch.dual_rpc_ok, "{chain} must fail dual_rpc_ok on failing second RPC: {ch:?}");
        assert!(
            !ch.program_immutable_ok,
            "{chain} must NOT grant single-node program_immutable_ok when second RPC failed: {ch:?}"
        );
        assert!(
            ch.issues
                .iter()
                .any(|i| i.contains("connection refused") || i.contains("second Solana RPC")),
            "{ch:?}"
        );
    }

    // 2. Failing second RPC on EthSepolia with require_dual = false:
    //    MUST set dual_rpc_ok == false AND program_immutable_ok == false!
    let eth_primary = ScriptedRpc({
        let code = real_code.clone();
        let h_100 = format!("0x{}", "aa".repeat(32));
        let ts = format!("0x{:x}", NOW_UNIX - 20);
        move |method: &str, _params: &Value| match method {
            "eth_chainId" => Ok(json!("0xaa36a7")),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => Ok(json!({
                "number": "0x64",
                "hash": h_100,
                "timestamp": ts
            })),
            "eth_getCode" => Ok(json!(code)),
            _ => Err(swap_cli::watch::RpcError::Remote {
                code: -32601,
                message: "unknown".into(),
            }),
        }
    });
    let eth_failing_second = ScriptedRpc(|_m: &str, _p: &Value| {
        Err(swap_cli::watch::RpcError::Transport(
            "second eth node timeout".to_string(),
        ))
    });
    let ch_eth = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &eth_primary,
        Some(&eth_failing_second),
        Some(htlc_addr),
        NOW_UNIX,
        false,
        &[],
    );
    assert!(!ch_eth.dual_rpc_ok, "{ch_eth:?}");
    assert!(
        !ch_eth.program_immutable_ok,
        "ETH must NOT grant single-node program_immutable_ok when second RPC failed: {ch_eth:?}"
    );

    // 3. CLI `--live --i-understand-live-maker` on non-mainnet config with `require_dual_rpc: false`
    //    and ONLY single ETH & SOL RPCs (no --eth-rpc-2, no --sol-rpc-2) MUST HALT!
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("live-single.json");
    let state_path = dir.path().join("live-single-state.json");
    let noid_hash = "ab".repeat(32);

    let make_noid_srv = || {
        let hash = noid_hash.clone();
        MockHttpServer::spawn_rpc(move |method, _| match method {
            "paranoid_blockCount" => Ok(json!(300_500u64)),
            "paranoid_getContractProtocol" => Ok(json!({
                "tip_height": 300_500u64,
                "activation_height": 279_370u64,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30u64,
                "abi_version": 3u16,
                "instructions": 16usize,
                "persistent_registers": 2usize,
                "classes": [
                    { "class": "default", "pages": 1usize, "live_inputs": 1usize, "contract_calls": 1usize }
                ]
            })),
            "paranoid_getPeerCount" => Ok(json!(6u64)),
            "paranoid_getNodeStatus" => Ok(json!({
                "synced": true,
                "testnet": false,
                "isolated_mining": false,
                "p2p_healthy": true,
                "p2p_connected_peers": 6usize,
                "p2p_dispatchable_peers": 6usize
            })),
            "paranoid_getChainInfo" => Ok(json!({
                "height": 300_500u64,
                "best_hash": hash,
                "active_slot_count": 1000u64,
                "log_slots": 24u32
            })),
            _ => Err((-32601, "method not found".to_string())),
        })
    };
    let noid1 = make_noid_srv();
    let noid2 = make_noid_srv();
    let eth1 = MockHttpServer::spawn_rpc({
        let code = real_code.clone();
        let h_100 = format!("0x{}", "cc".repeat(32));
        let ts = format!("0x{:x}", now.saturating_sub(15));
        move |method, _| match method {
            "eth_chainId" => Ok(json!("0xaa36a7")),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => Ok(json!({
                "number": "0x64",
                "hash": h_100,
                "timestamp": ts
            })),
            "eth_getCode" => Ok(json!(code)),
            other => Err((-32601, format!("unknown {other}"))),
        }
    });
    let sol1 = MockHttpServer::spawn_rpc(make_sol_rpc_handler(
        custom_genesis.clone(),
        500_000,
        (now.saturating_sub(5)) as i64,
        sol_prog_id,
        None,
    ));
    let price_body = serde_json::to_string(&json!({
        "observed_at": now.saturating_sub(3),
        "venue": "safetrade",
        "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
        "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
        "sol_usd": { "bid": "150.00", "ask": "150.50" },
        "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
        "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
    }))
    .unwrap();
    let price_srv = MockHttpServer::spawn(move |_v, _b| price_body.clone());

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.markets.push(MarketConfig::default_for(
        MakerChain::SolDevnet,
        MakerAsset::Sol,
        10_000_000_000,
    ));
    cfg.risk.require_dual_rpc = false; // non-mainnet config without require_dual_rpc
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 11_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();

    let (ok, out, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_srv.url,
        "--noid-rpc",
        &noid1.url,
        "--noid-rpc-2",
        &noid2.url,
        "--eth-rpc",
        &eth1.url,
        "--sol-rpc",
        &sol1.url,
        "--sol-program-id",
        &sol_prog_b58,
        "--sol-genesis-hash",
        &custom_genesis,
        "--live",
        "--i-understand-live-maker",
        "--allow-plain-http",
    ]);
    assert!(ok, "halted tick exits 0 with JSON report: {err}");
    let rep: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(rep["halted"], true, "single-RPC --live must halt: {rep}");
    assert_eq!(rep["live_authorized"], false);
    assert_eq!(rep["mode"], "dry-run");
    assert_eq!(rep["simulated"], true);
    let reasons: Vec<&str> = rep["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        reasons.iter().any(|r| r.contains("eth-sepolia") && r.contains("second independent")),
        "{reasons:?}"
    );
    assert!(
        reasons.iter().any(|r| r.contains("sol-devnet") && r.contains("second independent")),
        "{reasons:?}"
    );
}

#[test]
fn stage3_audit_high5_eth_mainnet_sepolia_pins_and_eth_live_immutability() {
    assert_eq!(
        PINNED_ETH_MAINNET_HTLC_ADDR,
        Some("0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70")
    );
    assert!(is_pinned_eth_htlc_code_hash_for_chain(
        MakerChain::EthMainnet,
        &HTLC_POSEIDON_V2_CODE_HASH
    ));
    assert!(!is_pinned_eth_htlc_code_hash_for_chain(
        MakerChain::EthMainnet,
        &HTLC_CODE_HASH
    ));
    assert!(is_pinned_eth_htlc_code_hash_for_chain(
        MakerChain::EthSepolia,
        &HTLC_CODE_HASH
    ));
    assert!(is_pinned_eth_htlc_code_hash_for_chain(
        MakerChain::EthSepolia,
        &HTLC_POSEIDON_V2_CODE_HASH
    ));

    let real_v1_code = real_htlc_bytecode_hex();
    let h_100 = format!("0x{}", "ab".repeat(32));
    let fresh_ts = format!("0x{:x}", NOW_UNIX - 20);

    // 1. EthMainnet rejects mismatching --eth-htlc-addr override in watcher AND CLI.
    let seen_main_addrs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let r_main = ScriptedRpc({
        let code = real_v1_code.clone();
        let h_100 = h_100.clone();
        let fresh_ts = fresh_ts.clone();
        let seen = Arc::clone(&seen_main_addrs);
        move |method: &str, params: &Value| match method {
            "eth_chainId" => Ok(json!("0x1")),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => Ok(json!({
                "number": "0x64",
                "hash": h_100,
                "timestamp": fresh_ts
            })),
            "eth_getCode" => {
                if let Some(addr) = params.get(0).and_then(Value::as_str) {
                    seen.lock().unwrap().push(addr.to_string());
                }
                Ok(json!(code))
            }
            _ => Err(swap_cli::watch::RpcError::Remote {
                code: -32601,
                message: "unknown".into(),
            }),
        }
    });

    let ch_override = poll_eth_chain_health(
        MakerChain::EthMainnet,
        &r_main,
        Some(&r_main),
        Some("0x1111111111111111111111111111111111111111"),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_override.dual_rpc_ok);
    assert!(!ch_override.program_immutable_ok);
    assert!(
        ch_override
            .issues
            .iter()
            .any(|i| i.contains("cannot override pinned eth-mainnet HTLC address")),
        "{ch_override:?}"
    );

    // 2. EthMainnet with None resolves to PINNED_ETH_MAINNET_HTLC_ADDR and REJECTS HTLC.sol
    //    (HTLC_CODE_HASH) because EthMainnet strictly requires HTLC_POSEIDON_V2_CODE_HASH!
    seen_main_addrs.lock().unwrap().clear();
    let ch_v1_on_main = poll_eth_chain_health(
        MakerChain::EthMainnet,
        &r_main,
        Some(&r_main),
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_v1_on_main.dual_rpc_ok);
    assert!(!ch_v1_on_main.program_immutable_ok);
    assert!(
        ch_v1_on_main
            .issues
            .iter()
            .any(|i| i.contains("HTLC_POSEIDON_V2_CODE_HASH")),
        "{ch_v1_on_main:?}"
    );
    let queried_main = seen_main_addrs.lock().unwrap().clone();
    assert_eq!(queried_main.len(), 2);
    assert!(queried_main
        .iter()
        .all(|a| a.eq_ignore_ascii_case("0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70")));

    // 3. EthSepolia with expected_htlc_addr = None STILL calls eth_getCode against
    //    DEFAULT_ETH_SEPOLIA_HTLC_ADDR (never skips bytecode check)!
    let seen_sep_addrs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let r_sep = ScriptedRpc({
        let code = real_v1_code.clone();
        let h_100 = h_100.clone();
        let fresh_ts = fresh_ts.clone();
        let seen = Arc::clone(&seen_sep_addrs);
        move |method: &str, params: &Value| match method {
            "eth_chainId" => Ok(json!("0xaa36a7")),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => Ok(json!({
                "number": "0x64",
                "hash": h_100,
                "timestamp": fresh_ts
            })),
            "eth_getCode" => {
                if let Some(addr) = params.get(0).and_then(Value::as_str) {
                    seen.lock().unwrap().push(addr.to_string());
                }
                Ok(json!(code))
            }
            _ => Err(swap_cli::watch::RpcError::Remote {
                code: -32601,
                message: "unknown".into(),
            }),
        }
    });
    let ch_sep_default = poll_eth_chain_health(
        MakerChain::EthSepolia,
        &r_sep,
        Some(&r_sep),
        None,
        NOW_UNIX,
        true,
        &[],
    );
    assert!(
        ch_sep_default.dual_rpc_ok && ch_sep_default.program_immutable_ok,
        "{ch_sep_default:?}"
    );
    let queried_sep = seen_sep_addrs.lock().unwrap().clone();
    assert_eq!(queried_sep.len(), 2);
    assert!(queried_sep
        .iter()
        .all(|a| a.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_HTLC_ADDR)));

    // 4. MakerEngine::tick enforces program_immutable_ok on ETH chains when auth.live_flag == true
    //    (even on non-mainnet EthSepolia with dual_rpc_ok == true)!
    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    let mut inp = healthy_tick_inputs(MakerChain::EthSepolia, 300_500);
    inp.chain_health = vec![ChainHealth {
        chain: MakerChain::EthSepolia,
        dual_rpc_ok: true,
        program_immutable_ok: false,
        issues: vec!["unverified bytecode".to_string()],
    }];
    let rep_live = MakerEngine::tick(&cfg, &mut state, &inp, LiveAuthorization::full_live());
    assert!(rep_live.halted, "ETH --live must halt when program_immutable_ok is false");
    assert!(!rep_live.live_authorized);
    assert!(
        rep_live
            .halt_reasons
            .iter()
            .any(|r| r.contains("program immutability")),
        "{:?}",
        rep_live.halt_reasons
    );

    // 5. CLI rejects overriding PINNED_ETH_MAINNET_HTLC_ADDR before contacting RPC.
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("eth-main.json");
    let state_path = dir.path().join("eth-main-state.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let cfg_main = sample_config(MakerChain::EthMainnet, MakerAsset::Eth);
    let params_main = cfg_main.validate().unwrap();
    cfg_main.save(&cfg_path, true).unwrap();
    MakerState::new(&params_main, 11_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--eth-htlc-addr",
        "0x1111111111111111111111111111111111111111",
    ]);
    assert!(!ok);
    assert!(
        err.contains("cannot override pinned eth-mainnet HTLC address"),
        "{err}"
    );
}

#[test]
fn stage3_audit_medium3_scrub_sensitive_urls_mixed_case_utf8_paths_and_queries() {
    let url1 = "https://rpc.vendor.example/v2/SUPERSECRETKEY99?api_key=MYSECRET123&mode=fast";
    let msg = "érror — failed HTTP://user:pass@first.example:8545/v2/LEAKED_FIRST_KEY?tok=FIRSTTOK99 before HTTPS://second.example/v3/LEAKED_SECOND_KEY?k=SECTOK88; echo SUPERSECRETKEY99 and MYSECRET123 and /v2/SUPERSECRETKEY99";
    let clean = scrub_sensitive_urls(msg, &[url1]);
    for secret in [
        "user:pass",
        "LEAKED_FIRST_KEY",
        "FIRSTTOK99",
        "LEAKED_SECOND_KEY",
        "SECTOK88",
        "SUPERSECRETKEY99",
        "MYSECRET123",
    ] {
        assert!(!clean.contains(secret), "leaked {secret:?} in {clean:?}");
    }
    assert!(clean.starts_with("érror — "), "{clean:?}");
    assert!(clean.contains("http://first.example:8545"), "{clean:?}");
    assert!(clean.contains("https://second.example"), "{clean:?}");
}

#[test]
fn stage3_audit_medium4_multi_chain_single_rpc_and_sol_program_id_conflict() {
    let dir = TempDir::new().unwrap();
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);

    // 1. Multiple enabled ETH chains + --eth-rpc -> refused!
    let cfg_multi_eth = dir.path().join("multi-eth.json");
    let st_multi_eth = dir.path().join("multi-eth-state.json");
    let mut c_eth = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    c_eth.markets.push(MarketConfig::default_for(
        MakerChain::EthRehearsal,
        MakerAsset::Eth,
        10_000_000_000,
    ));
    let p_eth = c_eth.validate().unwrap();
    c_eth.save(&cfg_multi_eth, true).unwrap();
    MakerState::new(&p_eth, 5_000_000_000)
        .unwrap()
        .save(&st_multi_eth)
        .unwrap();

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_multi_eth.to_str().unwrap(),
        "--state",
        st_multi_eth.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--eth-rpc",
        "http://127.0.0.1:18545",
    ]);
    assert!(!ok);
    assert!(err.contains("multiple Ethereum chains"), "{err}");

    // 2. Multiple enabled SOL chains + --sol-rpc -> refused!
    let cfg_multi_sol = dir.path().join("multi-sol.json");
    let st_multi_sol = dir.path().join("multi-sol-state.json");
    let mut c_sol = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    c_sol.markets.push(MarketConfig::default_for(
        MakerChain::SolRehearsal,
        MakerAsset::Sol,
        10_000_000_000,
    ));
    let p_sol = c_sol.validate().unwrap();
    c_sol.save(&cfg_multi_sol, true).unwrap();
    MakerState::new(&p_sol, 5_000_000_000)
        .unwrap()
        .save(&st_multi_sol)
        .unwrap();

    let prog_a = pubkey_b58(&[0x41u8; 32]);
    let prog_b = pubkey_b58(&[0x42u8; 32]);
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_multi_sol.to_str().unwrap(),
        "--state",
        st_multi_sol.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--sol-rpc",
        "http://127.0.0.1:18899",
        "--sol-program-id",
        &prog_a,
    ]);
    assert!(!ok);
    assert!(err.contains("multiple Solana chains"), "{err}");

    // 3. Conflicting --sol-program-id vs config.risk.sol_pinned_program_id -> refused!
    let cfg_pin = dir.path().join("sol-pin.json");
    let st_pin = dir.path().join("sol-pin-state.json");
    let mut c_pin = sample_config(MakerChain::SolDevnet, MakerAsset::Sol);
    c_pin.risk.sol_pinned_program_id = Some(prog_a.clone());
    let p_pin = c_pin.validate().unwrap();
    c_pin.save(&cfg_pin, true).unwrap();
    MakerState::new(&p_pin, 5_000_000_000)
        .unwrap()
        .save(&st_pin)
        .unwrap();

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_pin.to_str().unwrap(),
        "--state",
        st_pin.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--sol-program-id",
        &prog_b,
    ]);
    assert!(!ok);
    assert!(
        err.contains("conflicts with config.risk.sol_pinned_program_id"),
        "{err}"
    );
}

#[test]
fn stage3_audit_medium6_quotes_out_parent_symlink_lock_and_kill_switch_collisions() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let ks_path = dir.path().join("KILL_SWITCH");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.kill_switch_file = Some(ks_path.clone());
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 5_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);

    // 1. --quotes-out colliding with <state>.lock -> refused!
    let mut lock_os = state_path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--quotes-out",
        lock_path.to_str().unwrap(),
    ]);
    assert!(!ok);
    assert!(err.contains("state lock file"), "{err}");

    // 2. --quotes-out colliding with config.risk.kill_switch_file -> refused!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--quotes-out",
        ks_path.to_str().unwrap(),
    ]);
    assert!(!ok);
    assert!(err.contains("kill_switch_file"), "{err}");

    // 3. Symlinked parent directory refused by BOTH CLI precheck AND direct atomic_write_0600!
    #[cfg(unix)]
    {
        let real_sub = dir.path().join("real-sub");
        std::fs::create_dir(&real_sub).unwrap();
        let sym_sub = dir.path().join("sym-sub");
        std::os::unix::fs::symlink(&real_sub, &sym_sub).unwrap();
        let q_under_sym = sym_sub.join("quotes.json");

        let (ok, _, err) = run_cli(&[
            "maker",
            "tick",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-fixture",
            price_path.to_str().unwrap(),
            "--noid-fixture",
            noid_path.to_str().unwrap(),
            "--quotes-out",
            q_under_sym.to_str().unwrap(),
        ]);
        assert!(!ok);
        assert!(err.contains("symlink"), "{err}");

        let rep = empty_tick_report(MakerMode::DryRun, true);
        let direct_err = write_quotes_snapshot(&q_under_sym, &rep, NOW_UNIX).unwrap_err();
        assert!(direct_err.contains("symlink"), "{direct_err}");
    }
}

#[test]
fn stage3_audit_info1_info2_unconditional_sol_mainnet_genesis_and_tick_error_withdrawal() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("eth-only.json");
    let state_path = dir.path().join("eth-only-state.json");
    let quotes_path = dir.path().join("quotes.json");
    let price_path = dir.path().join("prices.json");
    let missing_noid_path = dir.path().join("missing-noid.json");

    let cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();

    // Seed state with active quotes so [INFO-2] verifies they are withdrawn on gather_tick_inputs error!
    let mut state = MakerState::new(&params, 5_000_000_000).unwrap();
    state.active_quotes = vec![
        ActiveQuoteRecord::from_quote(
            &sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 10),
            NOW_UNIX - 30,
        ),
        ActiveQuoteRecord::from_quote(
            &sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 11),
            NOW_UNIX - 30,
        ),
    ];
    state.save(&state_path).unwrap();
    write_price_fixture(&price_path, NOW_UNIX - 5, "0.1200", "0.1204");

    // 1. [INFO-1] --sol-genesis-hash MAINNET_GENESIS_HASH rejected unconditionally even on ETH-only config!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        missing_noid_path.to_str().unwrap(),
        "--sol-rpc",
        "http://127.0.0.1:18899",
        "--sol-genesis-hash",
        MAINNET_GENESIS_HASH,
    ]);
    assert!(!ok);
    assert!(err.contains("MAINNET_GENESIS_HASH"), "{err}");

    // 2. [INFO-2] When gather_tick_inputs fails AFTER validate_sources_against_config succeeds
    //    and --quotes-out is set, cmd_tick writes a halted withdrawal snapshot before exiting non-zero!
    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        missing_noid_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--now",
        &NOW_UNIX.to_string(),
    ]);
    assert!(!ok, "missing --noid-fixture must exit non-zero");
    assert!(err.contains("--noid-fixture"), "{err}");

    let exported = std::fs::read_to_string(&quotes_path)
        .expect("cmd_tick must write halted withdrawal snapshot on gather_tick_inputs failure");
    let qv: Value = serde_json::from_str(&exported).unwrap();
    assert_eq!(qv["version"], 1);
    assert_eq!(qv["mode"], "dry-run");
    assert_eq!(qv["simulated"], true);
    assert_eq!(qv["halted"], true);
    assert_eq!(qv["generated_at"], NOW_UNIX);
    assert_eq!(qv["quotes"], json!([]));
    assert_eq!(qv["withdraw_quote_ids"], json!(["q-10", "q-11"]));
    assert!(
        qv["halt_reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r.as_str().is_some_and(|s| s.contains("--noid-fixture"))),
        "{qv}"
    );
}

// ---------------------------------------------------------------------------
// Step 3A: v0.3.0 HTLCPoseidonERC20 Pin Parity + 4-Tick Live Maker Run Soak
// ---------------------------------------------------------------------------

fn load_eth_artifact_deployed_bytecode(rel_path: &str, expected_hash: &[u8; 32]) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(rel_path);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "expected compiled Hardhat artifact at {} (run `npx hardhat compile` in eth/): {e}",
            path.display()
        )
    });
    let artifact: Value = serde_json::from_str(&text).expect("valid Hardhat artifact JSON");
    let code = artifact["deployedBytecode"]
        .as_str()
        .expect("artifact has deployedBytecode")
        .to_string();
    let bytes = hex::decode(code.trim_start_matches("0x")).expect("deployedBytecode is hex");
    assert_eq!(
        swap_cli::watch::eth::keccak256(&bytes),
        *expected_hash,
        "artifact bytecode keccak256 mismatch for {rel_path}"
    );
    code
}

#[test]
fn stage3_v030_erc20_dual_rpc_and_multitick_live_run_soak() {
    let v2_code = load_eth_artifact_deployed_bytecode(
        "../eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json",
        &HTLC_POSEIDON_V2_CODE_HASH,
    );
    let erc20_code = load_eth_artifact_deployed_bytecode(
        "../eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json",
        &HTLC_POSEIDON_ERC20_CODE_HASH,
    );

    // =========================================================================
    // Part (a): v0.3.0 HTLCPoseidonERC20 pin parity (Mainnet & Sepolia)
    // =========================================================================
    assert_eq!(
        PINNED_ETH_MAINNET_ERC20_HTLC_ADDR,
        Some("0x921f6A054D99cAf681D74Ca1508476B914F98507")
    );
    assert_eq!(
        DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR,
        "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33"
    );
    assert!(is_pinned_eth_erc20_htlc_code_hash(&HTLC_POSEIDON_ERC20_CODE_HASH));
    assert!(!is_pinned_eth_erc20_htlc_code_hash(&HTLC_POSEIDON_V2_CODE_HASH));
    assert!(!is_pinned_eth_erc20_htlc_code_hash(&HTLC_CODE_HASH));

    let h_100 = format!("0x{}", "ab".repeat(32));
    let fresh_ts = format!("0x{:x}", NOW_UNIX - 25);

    let make_routed_eth_rpc = |chain_hex: &'static str,
                               native_addr: String,
                               native_code: String,
                               erc20_addr: String,
                               erc20_code_val: String,
                               seen: Arc<Mutex<Vec<String>>>| {
        let h_100 = h_100.clone();
        let fresh_ts = fresh_ts.clone();
        ScriptedRpc(move |method: &str, params: &Value| match method {
            "eth_chainId" => Ok(json!(chain_hex)),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => Ok(json!({
                "number": "0x64",
                "hash": h_100,
                "timestamp": fresh_ts
            })),
            "eth_getCode" => {
                let addr = params.get(0).and_then(Value::as_str).unwrap_or("");
                seen.lock().unwrap().push(addr.to_string());
                if addr.eq_ignore_ascii_case(&native_addr) {
                    Ok(json!(native_code))
                } else if addr.eq_ignore_ascii_case(&erc20_addr) {
                    Ok(json!(erc20_code_val))
                } else {
                    Ok(json!("0x"))
                }
            }
            _ => Err(swap_cli::watch::RpcError::Remote {
                code: -32601,
                message: "unknown".into(),
            }),
        })
    };

    // 1. EthMainnet ERC-20 ONLY passes with real HTLCPoseidonERC20 bytecode on pinned 0x921f6A...
    let seen_m = Arc::new(Mutex::new(Vec::new()));
    let r_main_good = make_routed_eth_rpc(
        "0x1",
        PINNED_ETH_MAINNET_HTLC_ADDR.unwrap().to_string(),
        v2_code.clone(),
        PINNED_ETH_MAINNET_ERC20_HTLC_ADDR.unwrap().to_string(),
        erc20_code.clone(),
        Arc::clone(&seen_m),
    );
    let ch_m_erc20 = poll_eth_chain_health_for_plan(
        MakerChain::EthMainnet,
        &r_main_good,
        Some(&r_main_good),
        EthHtlcCheckPlan {
            check_native: false,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: None,
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(
        ch_m_erc20.dual_rpc_ok && ch_m_erc20.program_immutable_ok,
        "EthMainnet ERC-20 must pass with pinned HTLCPoseidonERC20 bytecode: {ch_m_erc20:?}"
    );
    assert_eq!(seen_m.lock().unwrap().len(), 2);
    assert!(seen_m
        .lock()
        .unwrap()
        .iter()
        .all(|a| a.eq_ignore_ascii_case(PINNED_ETH_MAINNET_ERC20_HTLC_ADDR.unwrap())));

    // 2. EthMainnet BOTH native ETH + ERC-20 USDT verifies BOTH contracts on BOTH RPCs!
    seen_m.lock().unwrap().clear();
    let ch_m_both = poll_eth_chain_health_for_plan(
        MakerChain::EthMainnet,
        &r_main_good,
        Some(&r_main_good),
        EthHtlcCheckPlan {
            check_native: true,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: None,
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(
        ch_m_both.dual_rpc_ok && ch_m_both.program_immutable_ok,
        "EthMainnet native+ERC20 must pass when both pinned contracts match: {ch_m_both:?}"
    );
    assert_eq!(seen_m.lock().unwrap().len(), 4);

    // 3. EthMainnet ERC-20 serving HTLCPoseidonV2 (native ETH) bytecode on ERC-20 address -> FAIL CLOSED!
    let r_main_swapped = make_routed_eth_rpc(
        "0x1",
        PINNED_ETH_MAINNET_HTLC_ADDR.unwrap().to_string(),
        v2_code.clone(),
        PINNED_ETH_MAINNET_ERC20_HTLC_ADDR.unwrap().to_string(),
        v2_code.clone(), // WRONG: native V2 bytecode at ERC-20 address!
        Arc::new(Mutex::new(Vec::new())),
    );
    let ch_swapped = poll_eth_chain_health_for_plan(
        MakerChain::EthMainnet,
        &r_main_swapped,
        Some(&r_main_swapped),
        EthHtlcCheckPlan {
            check_native: true,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: None,
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_swapped.dual_rpc_ok && !ch_swapped.program_immutable_ok);
    assert!(
        ch_swapped
            .issues
            .iter()
            .any(|i| i.contains("HTLC_POSEIDON_ERC20_CODE_HASH")),
        "{ch_swapped:?}"
    );

    // 4. EthMainnet ERC-20 mismatch on second RPC (garbage bytecode) -> FAIL CLOSED!
    let r_main_bad2 = make_routed_eth_rpc(
        "0x1",
        PINNED_ETH_MAINNET_HTLC_ADDR.unwrap().to_string(),
        v2_code.clone(),
        PINNED_ETH_MAINNET_ERC20_HTLC_ADDR.unwrap().to_string(),
        "0x6080604052".to_string(),
        Arc::new(Mutex::new(Vec::new())),
    );
    let ch_bad2 = poll_eth_chain_health_for_plan(
        MakerChain::EthMainnet,
        &r_main_good,
        Some(&r_main_bad2),
        EthHtlcCheckPlan {
            check_native: false,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: None,
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_bad2.dual_rpc_ok && !ch_bad2.program_immutable_ok);

    // 5. EthMainnet refuses overriding PINNED_ETH_MAINNET_ERC20_HTLC_ADDR in watcher AND CLI!
    let ch_erc20_override = poll_eth_chain_health_for_plan(
        MakerChain::EthMainnet,
        &r_main_good,
        Some(&r_main_good),
        EthHtlcCheckPlan {
            check_native: false,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: Some("0x2222222222222222222222222222222222222222"),
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_erc20_override.dual_rpc_ok && !ch_erc20_override.program_immutable_ok);
    assert!(
        ch_erc20_override
            .issues
            .iter()
            .any(|i| i.contains("cannot override pinned eth-mainnet ERC-20 HTLC address")),
        "{ch_erc20_override:?}"
    );

    // 6. EthSepolia ERC-20 defaults to DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR when omitted.
    let seen_sep_erc20 = Arc::new(Mutex::new(Vec::new()));
    let r_sep_erc20 = make_routed_eth_rpc(
        "0xaa36a7",
        DEFAULT_ETH_SEPOLIA_HTLC_ADDR.to_string(),
        v2_code.clone(),
        DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR.to_string(),
        erc20_code.clone(),
        Arc::clone(&seen_sep_erc20),
    );
    let ch_sep = poll_eth_chain_health_for_plan(
        MakerChain::EthSepolia,
        &r_sep_erc20,
        Some(&r_sep_erc20),
        EthHtlcCheckPlan {
            check_native: false,
            native_htlc_addr: None,
            check_erc20: true,
            erc20_htlc_addr: None,
        },
        NOW_UNIX,
        true,
        &[],
    );
    assert!(ch_sep.dual_rpc_ok && ch_sep.program_immutable_ok, "{ch_sep:?}");
    assert_eq!(seen_sep_erc20.lock().unwrap().len(), 2);
    assert!(seen_sep_erc20
        .lock()
        .unwrap()
        .iter()
        .all(|a| a.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR)));

    let dir = TempDir::new().unwrap();

    // CLI refuses --eth-erc20-htlc-addr override on EthMainnet AND identical native/ERC20 addrs.
    let main_cfg_path = dir.path().join("eth-main-usdt.json");
    let main_state_path = dir.path().join("eth-main-usdt-state.json");
    let dummy_price_path = dir.path().join("dummy-prices.json");
    let dummy_noid_path = dir.path().join("dummy-noid.json");
    let cfg_main_usdt = sample_config(MakerChain::EthMainnet, MakerAsset::Usdt);
    let p_main_usdt = cfg_main_usdt.validate().unwrap();
    cfg_main_usdt.save(&main_cfg_path, true).unwrap();
    MakerState::new(&p_main_usdt, 11_000_000_000)
        .unwrap()
        .save(&main_state_path)
        .unwrap();
    write_price_fixture(&dummy_price_path, NOW_UNIX - 5, "0.1200", "0.1204");
    write_noid_fixture(&dummy_noid_path, 300_500, &"aa".repeat(32), true, 4);

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        main_cfg_path.to_str().unwrap(),
        "--state",
        main_state_path.to_str().unwrap(),
        "--price-fixture",
        dummy_price_path.to_str().unwrap(),
        "--noid-fixture",
        dummy_noid_path.to_str().unwrap(),
        "--eth-erc20-htlc-addr",
        "0x2222222222222222222222222222222222222222",
    ]);
    assert!(!ok);
    assert!(
        err.contains("cannot override pinned eth-mainnet ERC-20 HTLC address"),
        "{err}"
    );

    let (ok, _, err) = run_cli(&[
        "maker",
        "tick",
        "--config",
        main_cfg_path.to_str().unwrap(),
        "--state",
        main_state_path.to_str().unwrap(),
        "--price-fixture",
        dummy_price_path.to_str().unwrap(),
        "--noid-fixture",
        dummy_noid_path.to_str().unwrap(),
        "--eth-htlc-addr",
        "0x3333333333333333333333333333333333333333",
        "--eth-erc20-htlc-addr",
        "0x3333333333333333333333333333333333333333",
    ]);
    assert!(!ok);
    assert!(err.contains("must refer to distinct contracts"), "{err}");

    // =========================================================================
    // Part (b): Real 4-Tick Live Dual-RPC Maker Run Soak (ETH + ERC-20 USDT)
    // =========================================================================
    let cfg_path = dir.path().join("soak-maker.json");
    let state_path = dir.path().join("soak-state.json");
    let quotes_path = dir.path().join("soak-quotes.json");
    let ks_path = dir.path().join("SOAK_KILL_SWITCH");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.markets.push(MarketConfig::default_for(
        MakerChain::EthSepolia,
        MakerAsset::Usdt,
        10_000_000_000,
    ));
    cfg.risk.require_dual_rpc = true;
    cfg.risk.kill_switch_file = Some(ks_path.clone());
    assert_eq!(cfg.eth_chain_asset_modes(MakerChain::EthSepolia), (true, true));
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    MakerState::new(&params, 11_000_000_000)
        .unwrap()
        .save(&state_path)
        .unwrap();

    let noid_hash = "ab".repeat(32);
    let make_noid_srv = || {
        let hash = noid_hash.clone();
        MockHttpServer::spawn_rpc(move |method, _| match method {
            "paranoid_blockCount" => Ok(json!(300_500u64)),
            "paranoid_getContractProtocol" => Ok(json!({
                "tip_height": 300_500u64,
                "activation_height": 279_370u64,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30u64,
                "abi_version": 3u16,
                "instructions": 16usize,
                "persistent_registers": 2usize,
                "classes": [
                    { "class": "default", "pages": 1usize, "live_inputs": 1usize, "contract_calls": 1usize }
                ]
            })),
            "paranoid_getPeerCount" => Ok(json!(6u64)),
            "paranoid_getNodeStatus" => Ok(json!({
                "synced": true,
                "testnet": false,
                "isolated_mining": false,
                "p2p_healthy": true,
                "p2p_connected_peers": 6usize,
                "p2p_dispatchable_peers": 6usize
            })),
            "paranoid_getChainInfo" => Ok(json!({
                "height": 300_500u64,
                "best_hash": hash,
                "active_slot_count": 1000u64,
                "log_slots": 24u32
            })),
            _ => Err((-32601, "method not found".to_string())),
        })
    };
    let noid1 = make_noid_srv();
    let noid2 = make_noid_srv();

    // Dual-RPC ETH Sepolia servers serving BOTH HTLCPoseidonV2 and HTLCPoseidonERC20 bytecodes!
    let eth1_seen = Arc::new(Mutex::new(Vec::new()));
    let eth2_seen = Arc::new(Mutex::new(Vec::new()));
    let make_eth_srv = |block_num: u64, seen: Arc<Mutex<Vec<String>>>| {
        let v2 = v2_code.clone();
        let erc20 = erc20_code.clone();
        let h100 = format!("0x{}", "cc".repeat(32));
        let h101 = format!("0x{}", "dd".repeat(32));
        MockHttpServer::spawn_rpc(move |method, params| match method {
            "eth_chainId" => Ok(json!("0xaa36a7")),
            "eth_gasPrice" => Ok(json!("0x989680")), // v0.8.0 P1-5 gas oracle: 0.01 gwei
            "eth_getBlockByNumber" => {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_secs();
                let ts = format!("0x{:x}", now.saturating_sub(15));
                let tag = params.get(0).and_then(Value::as_str).unwrap_or("");
                match tag {
                    "finalized" => Ok(json!({
                        "number": format!("0x{block_num:x}"),
                        "hash": if block_num == 100 { &h100 } else { &h101 },
                        "timestamp": ts
                    })),
                    "0x64" => Ok(json!({
                        "number": "0x64",
                        "hash": h100,
                        "timestamp": ts
                    })),
                    _ => Ok(Value::Null),
                }
            }
            "eth_getCode" => {
                let addr = params.get(0).and_then(Value::as_str).unwrap_or("");
                seen.lock().unwrap().push(addr.to_string());
                if addr.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_HTLC_ADDR) {
                    Ok(json!(v2))
                } else if addr.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR) {
                    Ok(json!(erc20))
                } else {
                    Ok(json!("0x"))
                }
            }
            other => Err((-32601, format!("unknown {other}"))),
        })
    };
    let eth1 = make_eth_srv(100, Arc::clone(&eth1_seen));
    let eth2 = make_eth_srv(101, Arc::clone(&eth2_seen));

    // Mutable SafeTrade loopback price server that transitions across ticks 1..=4
    // and captures on-disk --quotes-out snapshots right after Tick 1 and Tick 2!
    let tick_calls = Arc::new(AtomicUsize::new(0));
    let captured_snaps: Arc<Mutex<Vec<(usize, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let price_srv = MockHttpServer::spawn({
        let tick_calls = Arc::clone(&tick_calls);
        let captured_snaps = Arc::clone(&captured_snaps);
        let quotes_path = quotes_path.clone();
        let ks_path = ks_path.clone();
        move |_verb, _body| {
            let call_num = tick_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            if call_num == 2 {
                // Tick 1 has completed and written --quotes-out atomically.
                let snap = std::fs::read_to_string(&quotes_path)
                    .expect("Tick 1 must have written --quotes-out");
                captured_snaps.lock().unwrap().push((1, snap));
            } else if call_num == 3 {
                // Tick 2 has completed and written --quotes-out atomically; now drop kill switch
                // BEFORE Tick 3 evaluates so Tick 3 halts and withdraws Tick 2's quotes!
                let snap = std::fs::read_to_string(&quotes_path)
                    .expect("Tick 2 must have written --quotes-out");
                captured_snaps.lock().unwrap().push((2, snap));
                std::fs::write(&ks_path, b"SOAK_HALT\n").expect("create kill switch");
            }
            let (bid, ask) = match call_num {
                1 => ("0.1200", "0.1204"),
                2 | 3 => ("0.1240", "0.1244"), // +3.3% shift: well inside 15% jump limit, re-prices all quotes
                _ => ("0.1260", "0.1264"),     // Tick 4 recovery after kill switch removed
            };
            serde_json::to_string(&json!({
                "observed_at": now.saturating_sub(2),
                "venue": "safetrade",
                "noid_usd": { "bid": bid, "ask": ask },
                "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
                "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
                "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
            }))
            .unwrap()
        }
    });

    // Embed secret tokens in every URL to verify zero leakage in stdout, state, and --quotes-out!
    let price_url = format!("{}/v2/SOAK_PRICE_SECRET?api_key=PRICE_KEY_777", price_srv.url);
    let noid1_url = format!("{}/v2/SOAK_NOID1_SECRET?token=NOID_TOK_111", noid1.url);
    let noid2_url = format!("{}/v2/SOAK_NOID2_SECRET?token=NOID_TOK_222", noid2.url);
    let eth1_url = format!("{}/v2/SOAK_ETH1_SECRET?api_key=ETH_KEY_333", eth1.url);
    let eth2_url = format!("{}/v2/SOAK_ETH2_SECRET?api_key=ETH_KEY_444", eth2.url);

    // Safety guard sanity: `--live` STILL refuses `--interval-secs 0`!
    let (ok_zero, _, err_zero) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_url,
        "--noid-rpc",
        &noid1_url,
        "--noid-rpc-2",
        &noid2_url,
        "--eth-rpc",
        &eth1_url,
        "--eth-rpc-2",
        &eth2_url,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--interval-secs",
        "0",
        "--max-ticks",
        "4",
        "--live",
        "--i-understand-live-maker",
        "--allow-plain-http",
    ]);
    assert!(!ok_zero && err_zero.contains("--interval-secs must be >= 1 in --live mode"), "{err_zero}");
    assert_eq!(tick_calls.load(Ordering::SeqCst), 0, "must fail before any network tick");

    // Phase 1 (Ticks 1 -> 2 -> 3 kill-switch halt): real live `maker run` loop!
    let (ok_run1, out_run1, err_run1) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_url,
        "--noid-rpc",
        &noid1_url,
        "--noid-rpc-2",
        &noid2_url,
        "--eth-rpc",
        &eth1_url,
        "--eth-rpc-2",
        &eth2_url,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--interval-secs",
        "1",
        "--max-ticks",
        "4",
        "--write",
        "--live",
        "--i-understand-live-maker",
        "--allow-plain-http",
    ]);
    assert!(ok_run1, "live maker run soak phase 1 failed: {err_run1}");
    let sum1: Value = serde_json::from_str(&out_run1).unwrap();
    assert_eq!(sum1["ticks_executed"], 3, "{sum1}");
    assert_eq!(sum1["halted_ticks"], 1, "{sum1}");
    assert_eq!(sum1["stopped_reason"], "kill_switch", "{sum1}");
    assert_eq!(sum1["mode"], "dry-run");
    assert_eq!(sum1["consecutive_errors"], 1);

    // Inspect captured Tick 1 and Tick 2 on-disk --quotes-out snapshots!
    let snaps = captured_snaps.lock().unwrap().clone();
    assert_eq!(snaps.len(), 2, "expected captured Tick 1 and Tick 2 snapshots");
    assert_eq!(snaps[0].0, 1);
    assert_eq!(snaps[1].0, 2);

    let q1: Value = serde_json::from_str(&snaps[0].1).unwrap();
    assert_eq!(q1["version"], 1);
    assert_eq!(q1["mode"], "live");
    assert_eq!(q1["simulated"], false);
    assert_eq!(q1["halted"], false);
    let q1_quotes = q1["quotes"].as_array().unwrap();
    assert!(q1_quotes.iter().any(|q| q["chain"] == "eth" && q["network"] == "sepolia" && q["asset"] == "ETH"));
    assert!(q1_quotes.iter().any(|q| q["chain"] == "eth" && q["network"] == "sepolia" && q["asset"] == "USDT"));
    let q1_ids: HashSet<String> = q1_quotes
        .iter()
        .map(|q| q["quote_id"].as_str().unwrap().to_string())
        .collect();

    let q2: Value = serde_json::from_str(&snaps[1].1).unwrap();
    assert_eq!(q2["mode"], "live");
    assert_eq!(q2["simulated"], false);
    assert_eq!(q2["halted"], false);
    let q2_quotes = q2["quotes"].as_array().unwrap();
    assert!(q2_quotes.iter().any(|q| q["asset"] == "ETH"));
    assert!(q2_quotes.iter().any(|q| q["asset"] == "USDT"));
    let q2_ids: HashSet<String> = q2_quotes
        .iter()
        .map(|q| q["quote_id"].as_str().unwrap().to_string())
        .collect();
    assert!(
        q1_ids.is_disjoint(&q2_ids),
        "shifted SafeTrade mid-price on Tick 2 must re-price to fresh quote IDs: q1={q1_ids:?} q2={q2_ids:?}"
    );
    let q2_withdrawn: HashSet<String> = q2["withdraw_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(q2_withdrawn, q1_ids, "Tick 2 must withdraw replaced Tick 1 quote IDs");

    // Inspect Tick 3 on-disk --quotes-out snapshot (kill switch active -> halted + Tick 2 withdrawn)!
    let q3_raw = std::fs::read_to_string(&quotes_path).unwrap();
    let q3: Value = serde_json::from_str(&q3_raw).unwrap();
    assert_eq!(q3["mode"], "dry-run");
    assert_eq!(q3["simulated"], true);
    assert_eq!(q3["halted"], true);
    assert_eq!(q3["quotes"], json!([]));
    let q3_withdrawn: HashSet<String> = q3["withdraw_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        q3_withdrawn, q2_ids,
        "Tick 3 kill switch must withdraw all Tick 2 active quote IDs"
    );

    // Verify 0600 file permissions on --quotes-out and persisted MakerState (Unix).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let q_mode = std::fs::metadata(&quotes_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(q_mode, 0o600, "--quotes-out must be 0600, got {:04o}", q_mode);
        let st_mode = std::fs::metadata(&state_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(st_mode, 0o600, "state file must be 0600, got {:04o}", st_mode);
    }

    // Phase 2 (Tick 4): remove kill switch and verify clean recovery back to `--live` quotes!
    std::fs::remove_file(&ks_path).unwrap();
    let (ok_run2, out_run2, err_run2) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_url,
        "--noid-rpc",
        &noid1_url,
        "--noid-rpc-2",
        &noid2_url,
        "--eth-rpc",
        &eth1_url,
        "--eth-rpc-2",
        &eth2_url,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--interval-secs",
        "1",
        "--max-ticks",
        "1",
        "--write",
        "--live",
        "--i-understand-live-maker",
        "--allow-plain-http",
    ]);
    assert!(ok_run2, "live maker run soak Tick 4 recovery failed: {err_run2}");
    let sum2: Value = serde_json::from_str(&out_run2).unwrap();
    assert_eq!(sum2["ticks_executed"], 1);
    assert_eq!(sum2["halted_ticks"], 0);
    assert_eq!(sum2["stopped_reason"], "max_ticks");
    assert_eq!(sum2["mode"], "live");
    assert_eq!(sum2["consecutive_errors"], 0);

    let q4_raw = std::fs::read_to_string(&quotes_path).unwrap();
    let q4: Value = serde_json::from_str(&q4_raw).unwrap();
    assert_eq!(q4["mode"], "live");
    assert_eq!(q4["simulated"], false);
    assert_eq!(q4["halted"], false);
    let q4_quotes = q4["quotes"].as_array().unwrap();
    assert!(q4_quotes.iter().any(|q| q["chain"] == "eth" && q["network"] == "sepolia" && q["asset"] == "ETH"));
    assert!(q4_quotes.iter().any(|q| q["chain"] == "eth" && q["network"] == "sepolia" && q["asset"] == "USDT"));

    // Verify BOTH ETH RPCs queried BOTH native HTLC and ERC-20 HTLC contracts on every tick (4 ticks x 2 addrs = 8 calls each)!
    for (label, seen) in [("eth1", eth1_seen), ("eth2", eth2_seen)] {
        let addrs = seen.lock().unwrap();
        let nat_cnt = addrs
            .iter()
            .filter(|a| a.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_HTLC_ADDR))
            .count();
        let erc_cnt = addrs
            .iter()
            .filter(|a| a.eq_ignore_ascii_case(DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR))
            .count();
        assert_eq!(nat_cnt, 4, "{label} must verify native ETH HTLC on all 4 ticks");
        assert_eq!(erc_cnt, 4, "{label} must verify ERC-20 HTLC on all 4 ticks");
    }

    // Verify persisted MakerState on disk reflects all 4 ticks accurately.
    let persisted = MakerState::load(&state_path).unwrap();
    assert_eq!(persisted.consecutive_errors, 0);
    assert_eq!(persisted.last_halt_reason, None);
    assert_eq!(persisted.vault_state.last_noid_tip, 300_500);
    assert_eq!(persisted.active_quotes.len(), q4_quotes.len());
    assert_eq!(persisted.last_noid_mid_e8, Some(12_620_000)); // mid(0.1260, 0.1264) = 0.1262e8

    // Confirm ZERO secret/API-key leakage in stdout, stderr, persisted state, or --quotes-out!
    let state_raw = std::fs::read_to_string(&state_path).unwrap();
    for secret in [
        "SOAK_PRICE_SECRET",
        "PRICE_KEY_777",
        "SOAK_NOID1_SECRET",
        "NOID_TOK_111",
        "SOAK_NOID2_SECRET",
        "NOID_TOK_222",
        "SOAK_ETH1_SECRET",
        "ETH_KEY_333",
        "SOAK_ETH2_SECRET",
        "ETH_KEY_444",
    ] {
        assert!(!out_run1.contains(secret), "run1 stdout leaked {secret}");
        assert!(!err_run1.contains(secret), "run1 stderr leaked {secret}");
        assert!(!out_run2.contains(secret), "run2 stdout leaked {secret}");
        assert!(!err_run2.contains(secret), "run2 stderr leaked {secret}");
        assert!(!state_raw.contains(secret), "state file leaked {secret}");
        assert!(!q3_raw.contains(secret), "Tick 3 quotes-out leaked {secret}");
        assert!(!q4_raw.contains(secret), "Tick 4 quotes-out leaked {secret}");
    }
}

// ---------------------------------------------------------------------------
// Step 3A Independent Adversarial Audit Regression Tests (a3b83671: M-3, M-4, I-1)
// ---------------------------------------------------------------------------

#[test]
fn stage3a_audit_m3_i1_kill_switch_toctou_and_sleep_halt_active_swap_checks() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker.json");
    let state_path = dir.path().join("maker-state.json");
    let quotes_path = dir.path().join("quotes.json");
    let ks_path = dir.path().join("KS_M3");
    let noid_path = dir.path().join("noid.json");
    let noid2_path = dir.path().join("noid2.json");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.require_dual_rpc = false;
    cfg.risk.kill_switch_file = Some(ks_path.clone());
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();

    let open_swap = OpenMakerSwap {
        swap_id: "swap-open-i1".to_string(),
        side: QuoteSide::SellNoid,
        chain: MakerChain::EthSepolia,
        asset: MakerAsset::Eth,
        noid_micro: 1_000_000,
        quote_units: 50_000_000_000_000_000,
        hashlock_hex: "ab".repeat(32),
        created_at: NOW_UNIX - 120,
        phase: "locked".to_string(),
        swap_file: None,
    };
    let expected_swap_line = "monitor open swap swap-open-i1 (sell-noid eth-sepolia/eth noid_micro=1000000 quote_units=50000000000000000 phase=locked)";

    let mut st = MakerState::new(&params, 11_000_000_000).unwrap();
    st.register_open_swap(open_swap.clone()).unwrap();
    st.save(&state_path).unwrap();

    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);
    write_noid_fixture(&noid2_path, 300_500, &"aa".repeat(32), true, 4);

    let price_srv = MockHttpServer::spawn(move |_v, _b| {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        serde_json::to_string(&json!({
            "observed_at": now.saturating_sub(2),
            "venue": "safetrade",
            "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
            "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
            "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
            "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
        }))
        .unwrap()
    });

    // Subtest A: Drop kill switch DURING sleep_watching_kill_switch -> immediate halted withdrawal
    //            snapshot preserving Tick 1's withdrawn IDs AND [I-1] active_swap_checks!
    let child = Command::new(bin())
        .args([
            "maker",
            "run",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-url",
            &price_srv.url,
            "--noid-fixture",
            noid_path.to_str().unwrap(),
            "--noid-fixture-2",
            noid2_path.to_str().unwrap(),
            "--quotes-out",
            quotes_path.to_str().unwrap(),
            "--interval-secs",
            "2",
            "--max-ticks",
            "5",
            "--write",
            "--allow-plain-http",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn maker run");

    // Wait up to 5s for Tick 1 to write healthy quotes to --quotes-out, then drop kill switch mid-sleep.
    let mut tick1_ids: HashSet<String> = HashSet::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if let Ok(raw) = std::fs::read_to_string(&quotes_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v["halted"] == false {
                    if let Some(arr) = v["quotes"].as_array() {
                        if !arr.is_empty() {
                            tick1_ids = arr
                                .iter()
                                .map(|q| q["quote_id"].as_str().unwrap().to_string())
                                .collect();
                            break;
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!tick1_ids.is_empty(), "Tick 1 must write active quotes before sleep");
    std::fs::write(&ks_path, b"HALT_IN_SLEEP\n").unwrap();

    let out = child.wait_with_output().expect("wait maker run");
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(out.status.success(), "sleep kill-switch run failed: {stderr}");

    let sum: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(sum["stopped_reason"], "kill_switch", "{sum}");
    assert_eq!(sum["ticks_executed"], 2, "{sum}");
    assert_eq!(sum["halted_ticks"], 1, "{sum}");

    // [I-1]: sleep-interrupted synthetic_error_report MUST preserve open-swap monitoring lines!
    let checks: Vec<&str> = sum["final_report"]["active_swap_checks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(checks, vec![expected_swap_line], "{sum}");

    let q_halted: Value =
        serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_halted["halted"], true);
    assert_eq!(q_halted["quotes"], json!([]));
    let withdrawn: HashSet<String> = q_halted["withdraw_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(withdrawn, tick1_ids, "sleep kill-switch must withdraw Tick 1 active quotes");

    // Subtest B: [M-3] --interval-secs 0 with kill switch dropped before Tick 2 stops on Tick 2
    //            with stopped_reason="kill_switch" and never overwrites withdrawn IDs on Tick 3!
    std::fs::remove_file(&ks_path).unwrap();
    let mut st2 = MakerState::new(&params, 11_000_000_000).unwrap();
    st2.register_open_swap(open_swap.clone()).unwrap();
    st2.save(&state_path).unwrap();

    let calls = Arc::new(AtomicUsize::new(0));
    let t1_ids_slot = Arc::new(Mutex::new(HashSet::<String>::new()));
    let price_srv_zero = MockHttpServer::spawn({
        let calls = Arc::clone(&calls);
        let ks_path = ks_path.clone();
        let quotes_path = quotes_path.clone();
        let t1_ids_slot = Arc::clone(&t1_ids_slot);
        move |_v, _b| {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 2 {
                let raw = std::fs::read_to_string(&quotes_path).unwrap();
                let v: Value = serde_json::from_str(&raw).unwrap();
                let ids: HashSet<String> = v["quotes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|q| q["quote_id"].as_str().unwrap().to_string())
                    .collect();
                *t1_ids_slot.lock().unwrap() = ids;
                std::fs::write(&ks_path, b"HALT_BEFORE_T2\n").unwrap();
            }
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            serde_json::to_string(&json!({
                "observed_at": now.saturating_sub(2),
                "venue": "safetrade",
                "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
                "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
                "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
                "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
            }))
            .unwrap()
        }
    });

    let (ok_z, out_z, err_z) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_srv_zero.url,
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--interval-secs",
        "0",
        "--max-ticks",
        "5",
        "--write",
        "--allow-plain-http",
    ]);
    assert!(ok_z, "interval=0 kill-switch run failed: {err_z}");
    let sum_z: Value = serde_json::from_str(&out_z).unwrap();
    assert_eq!(sum_z["stopped_reason"], "kill_switch", "{sum_z}");
    assert_eq!(sum_z["ticks_executed"], 2, "{sum_z}");
    assert_eq!(sum_z["halted_ticks"], 1, "{sum_z}");
    let q_z: Value = serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_z["halted"], true);
    assert_eq!(q_z["quotes"], json!([]));
    let withdrawn_z: HashSet<String> = q_z["withdraw_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(withdrawn_z, *t1_ids_slot.lock().unwrap());

    // Subtest C: [I-1] gather_tick_inputs error path in cmd_run also populates active_swap_checks!
    std::fs::remove_file(&ks_path).unwrap();
    let missing_noid = dir.path().join("missing-noid.json");
    let price_fix = dir.path().join("prices.json");
    write_price_fixture(&price_fix, NOW_UNIX - 5, "0.1200", "0.1204");
    let (ok_err, out_err, err_err) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_fix.to_str().unwrap(),
        "--noid-fixture",
        missing_noid.to_str().unwrap(),
        "--now",
        &NOW_UNIX.to_string(),
        "--interval-secs",
        "0",
        "--max-ticks",
        "1",
    ]);
    assert!(ok_err, "transient error run must emit JSON summary: {err_err}");
    let sum_err: Value = serde_json::from_str(&out_err).unwrap();
    let err_checks: Vec<&str> = sum_err["final_report"]["active_swap_checks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(err_checks, vec![expected_swap_line], "{sum_err}");
}

#[cfg(unix)]
#[test]
fn stage3a_audit_m4_halted_quotes_out_written_even_when_state_save_fails() {
    use std::os::unix::fs::PermissionsExt as _;

    struct RestoreDirPerms(PathBuf);
    impl Drop for RestoreDirPerms {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }

    let dir = TempDir::new().unwrap();
    let state_dir = dir.path().join("state-dir");
    let quotes_dir = dir.path().join("quotes-dir");
    std::fs::create_dir(&state_dir).unwrap();
    std::fs::create_dir(&quotes_dir).unwrap();
    let _restore = RestoreDirPerms(state_dir.clone());

    let cfg_path = dir.path().join("maker.json");
    let state_path = state_dir.join("maker-state.json");
    let quotes_path = quotes_dir.join("quotes.json");
    let ks_path = dir.path().join("KS_M4");
    let noid_path = dir.path().join("noid.json");
    let noid2_path = dir.path().join("noid2.json");

    let mut cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    cfg.risk.require_dual_rpc = false;
    cfg.risk.kill_switch_file = Some(ks_path.clone());
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    write_noid_fixture(&noid_path, 300_500, &"aa".repeat(32), true, 4);
    write_noid_fixture(&noid2_path, 300_500, &"aa".repeat(32), true, 4);

    let seed_state_and_stale_live_quotes = || {
        std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut st = MakerState::new(&params, 11_000_000_000).unwrap();
        st.active_quotes = vec![
            ActiveQuoteRecord::from_quote(
                &sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 1),
                NOW_UNIX - 20,
            ),
            ActiveQuoteRecord::from_quote(
                &sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 2),
                NOW_UNIX - 20,
            ),
        ];
        st.save(&state_path).unwrap();
        let mut live_rep = empty_tick_report(MakerMode::Live, false);
        live_rep.planned_quotes = vec![
            sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 1),
            sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 2),
        ];
        write_quotes_snapshot(&quotes_path, &live_rep, NOW_UNIX - 20).unwrap();
    };

    // Price server that makes state_dir read-only (0o500) AFTER SwapLock::acquire & MakerState::load,
    // and returns a stale price so MakerEngine::tick halts while state.save fails!
    let stale_price_srv = MockHttpServer::spawn({
        let state_dir = state_dir.clone();
        move |_v, _b| {
            std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            serde_json::to_string(&json!({
                "observed_at": now.saturating_sub(600), // triggers stale-price halt!
                "venue": "safetrade",
                "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
                "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
                "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
                "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
            }))
            .unwrap()
        }
    });

    // 1. cmd_tick --write: state.save fails, MUST STILL write halted withdrawal snapshot to --quotes-out!
    seed_state_and_stale_live_quotes();
    let (ok_t, _, err_t) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &stale_price_srv.url,
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--write",
        "--allow-plain-http",
    ]);
    assert!(!ok_t, "state.save failure in cmd_tick must return non-zero");
    assert!(
        err_t.contains("Permission denied") || err_t.contains("create temp"),
        "{err_t}"
    );
    let q_t: Value = serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_t["halted"], true, "cmd_tick must overwrite stale live quotes on halt");
    assert_eq!(q_t["mode"], "dry-run");
    assert_eq!(q_t["simulated"], true);
    assert_eq!(q_t["quotes"], json!([]));
    assert_eq!(q_t["withdraw_quote_ids"], json!(["q-1", "q-2"]));

    // 2. cmd_run --write tick loop: state.save fails, MUST STILL write halted withdrawal snapshot!
    seed_state_and_stale_live_quotes();
    let (ok_r, _, err_r) = run_cli(&[
        "maker",
        "run",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &stale_price_srv.url,
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--interval-secs",
        "0",
        "--max-ticks",
        "2",
        "--write",
        "--allow-plain-http",
    ]);
    assert!(!ok_r, "state.save failure in cmd_run must return non-zero");
    assert!(
        err_r.contains("Permission denied") || err_r.contains("create temp"),
        "{err_r}"
    );
    let q_r: Value = serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_r["halted"], true, "cmd_run must overwrite stale live quotes on halt");
    assert_eq!(q_r["quotes"], json!([]));
    assert_eq!(q_r["withdraw_quote_ids"], json!(["q-1", "q-2"]));

    // 3. cmd_run --write kill-switch-during-sleep branch: state.save fails, MUST STILL write halted snapshot!
    seed_state_and_stale_live_quotes();
    let healthy_price_srv = MockHttpServer::spawn(move |_v, _b| {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        serde_json::to_string(&json!({
            "observed_at": now.saturating_sub(2),
            "venue": "safetrade",
            "noid_usd": { "bid": "0.1200", "ask": "0.1204" },
            "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
            "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
            "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
        }))
        .unwrap()
    });
    let child = Command::new(bin())
        .args([
            "maker",
            "run",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-url",
            &healthy_price_srv.url,
            "--noid-fixture",
            noid_path.to_str().unwrap(),
            "--noid-fixture-2",
            noid2_path.to_str().unwrap(),
            "--quotes-out",
            quotes_path.to_str().unwrap(),
            "--interval-secs",
            "2",
            "--max-ticks",
            "5",
            "--write",
            "--allow-plain-http",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn maker run");

    let mut t1_ids: HashSet<String> = HashSet::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if let Ok(raw) = std::fs::read_to_string(&quotes_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v["halted"] == false && v["mode"] == "dry-run" {
                    if let Some(arr) = v["quotes"].as_array() {
                        if !arr.is_empty() {
                            t1_ids = arr
                                .iter()
                                .map(|q| q["quote_id"].as_str().unwrap().to_string())
                                .collect();
                            break;
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!t1_ids.is_empty(), "Tick 1 must write active quotes before sleep");
    // Lock state_dir read-only AND drop kill switch during sleep!
    std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    std::fs::write(&ks_path, b"HALT_M4_SLEEP\n").unwrap();

    let out_s = child.wait_with_output().expect("wait maker run");
    let err_s = String::from_utf8_lossy(&out_s.stderr).to_string();
    assert!(!out_s.status.success(), "state.save failure during sleep halt must return non-zero");
    assert!(
        err_s.contains("Permission denied") || err_s.contains("create temp"),
        "{err_s}"
    );
    let q_s: Value = serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_s["halted"], true, "sleep halt must still write halted --quotes-out when state.save fails");
    assert_eq!(q_s["quotes"], json!([]));
    let withdrawn_s: HashSet<String> = q_s["withdraw_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(withdrawn_s, t1_ids);
}

// =========================================================================
// Step 4A: Bitcoin (`btc-signet` + fail-closed `btc-mainnet`) Maker Tests
// =========================================================================

const BTC_PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

fn write_btc_price_fixture(
    path: &Path,
    observed_at: u64,
    noid_bid: &str,
    noid_ask: &str,
    btc_bid: &str,
    btc_ask: &str,
) {
    let payload = json!({
        "observed_at": observed_at,
        "venue": "safetrade",
        "noid_usd": { "bid": noid_bid, "ask": noid_ask },
        "eth_usd": { "bid": "2500.00", "ask": "2505.00" },
        "sol_usd": { "bid": "150.00", "ask": "150.50" },
        "btc_usd": { "bid": btc_bid, "ask": btc_ask },
        "usdt_usd": { "bid": "0.9998", "ask": "1.0002" },
        "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
    });
    std::fs::write(path, serde_json::to_vec_pretty(&payload).unwrap()).unwrap();
}

#[test]
fn stage4a_btc_signet_init_preflight_tick_quotes_out_status_and_halt() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("btc-maker.json");
    let state_path = dir.path().join("btc-state.json");
    let quotes_path = dir.path().join("btc-quotes.json");
    let ks_path = dir.path().join("BTC_KILL");
    let price_path = dir.path().join("btc-prices.json");
    let noid1_path = dir.path().join("noid1.json");
    let noid2_path = dir.path().join("noid2.json");
    let ch_path = dir.path().join("chain-health.json");

    let signet_addr = btckey::encode_p2wpkh_address(&[0x42; 20], BtcNetwork::Signet);

    // 1. `maker init --chain btc-signet` with validated btc-pubkey & btc-address
    let (ok_init, out_init, err_init) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
        "--chain",
        "btc-signet",
        "--btc-pubkey",
        BTC_PUB_G,
        "--btc-address",
        &signet_addr,
        "--kill-switch-file",
        ks_path.to_str().unwrap(),
    ]);
    assert!(ok_init, "btc-signet maker init failed: {err_init}");
    let init_v: Value = serde_json::from_str(&out_init).unwrap();
    assert_eq!(init_v["ok"], true);
    assert_eq!(init_v["mode"], "dry-run");
    assert_eq!(init_v["chain"], "btc-signet");
    assert_eq!(init_v["asset"], "btc");
    assert_eq!(init_v["btc_pubkey"], BTC_PUB_G);
    assert_eq!(init_v["btc_address"], signet_addr);

    // Configure $10 and $25 tiers so both an unclamped and a max_noid_micro-clamped BTC tier appear.
    let mut cfg = MakerConfig::load(&cfg_path).unwrap();
    cfg.markets[0].tiers_usd_cents = vec![1_000, 2_500];
    cfg.markets[0].skew_bps_per_10pct = 0;
    cfg.save(&cfg_path, true).unwrap();

    write_noid_fixture(&noid1_path, 300_500, &"aa".repeat(32), true, 4);
    write_noid_fixture(&noid2_path, 300_500, &"aa".repeat(32), true, 4);
    write_btc_price_fixture(
        &price_path,
        NOW_UNIX - 5,
        "1.0000",
        "1.0020",
        "100000.00",
        "100100.00",
    );
    write_chain_health_fixture(
        &ch_path,
        &[ChainHealth {
            chain: MakerChain::BtcSignet,
            dual_rpc_ok: true,
            program_immutable_ok: true,
            issues: Vec::new(),
        }],
    );

    // 2. `maker preflight` (offline config + Parano1d + chain-health fixture)
    let (ok_pf, out_pf, err_pf) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &NOW_UNIX.to_string(),
    ]);
    assert!(ok_pf, "btc-signet preflight failed: {err_pf}");
    let pf_v: Value = serde_json::from_str(&out_pf).unwrap();
    assert_eq!(pf_v["ok"], true);
    assert_eq!(pf_v["btc_mainnet_enabled"], true);
    assert_eq!(pf_v["enabled_markets"], json!(["btc-signet/btc"]));
    assert_eq!(pf_v["btc_pubkey"], BTC_PUB_G);
    assert_eq!(pf_v["btc_address"], signet_addr);

    // 3. `maker tick --quotes-out ... --write` (dry-run default!)
    let (ok_tick, out_tick, err_tick) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--now",
        &NOW_UNIX.to_string(),
        "--write",
    ]);
    assert!(ok_tick, "btc-signet maker tick failed: {err_tick}");
    let tick_v: Value = serde_json::from_str(&out_tick).unwrap();
    assert_eq!(tick_v["mode"], "dry-run");
    assert_eq!(tick_v["simulated"], true);
    assert_eq!(tick_v["live_authorized"], false);
    assert_eq!(tick_v["halted"], false);

    // Verify exported quotes.json schema matches Orderbook expectations cleanly!
    let q_doc: Value =
        serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_doc["version"], 1);
    assert_eq!(q_doc["mode"], "dry-run");
    assert_eq!(q_doc["simulated"], true);
    assert_eq!(q_doc["halted"], false);
    let q_arr = q_doc["quotes"].as_array().unwrap();
    assert_eq!(q_arr.len(), 4, "expected 2 buy-noid + 2 sell-noid BTC quotes: {q_doc}");

    let buys: Vec<&Value> = q_arr.iter().filter(|q| q["side"] == "buy-noid").collect();
    let sells: Vec<&Value> = q_arr.iter().filter(|q| q["side"] == "sell-noid").collect();
    assert_eq!(buys.len(), 2);
    assert_eq!(sells.len(), 2);

    let btc_bid_e8: u128 = 10_000_000_000_000;
    let btc_ask_e8: u128 = 10_010_000_000_000;
    let mut active_ids = HashSet::new();
    for q in q_arr {
        assert_eq!(q["chain"], "btc");
        assert_eq!(q["network"], "signet");
        assert_eq!(q["asset"], "BTC");
        assert_eq!(q["btc_pubkey"], BTC_PUB_G);
        assert_eq!(q["btc_address"], signet_addr);
        active_ids.insert(q["quote_id"].as_str().unwrap().to_string());

        // Exact base-10 integer string amounts!
        let noid_micro: u64 = q["noid_micro"].as_str().unwrap().parse().unwrap();
        let sats: u128 = q["quote_units"].as_str().unwrap().parse().unwrap();
        let eff_price_e8: u128 = q["eff_price_e8"].as_str().unwrap().parse().unwrap();
        assert!(noid_micro >= MIN_NOID_DUST_MICRO && noid_micro <= BTC_SIGNET.max_noid_micro);
        assert!(sats >= u128::from(BTC_SIGNET.min_lock_sats));
        assert!(sats <= u128::from(BTC_SIGNET.max_lock_sats));

        if q["side"] == "buy-noid" {
            assert!(sats * btc_ask_e8 <= u128::from(noid_micro) * 100u128 * eff_price_e8);
            assert!((sats + 1) * btc_ask_e8 > u128::from(noid_micro) * 100u128 * eff_price_e8);
        } else {
            assert!(sats * btc_bid_e8 >= u128::from(noid_micro) * 100u128 * eff_price_e8);
            assert!((sats - 1) * btc_bid_e8 < u128::from(noid_micro) * 100u128 * eff_price_e8);
        }
    }

    // 4. `maker status` reports last_btc_mid_e8 and BTC metadata
    let (ok_st, out_st, err_st) = run_cli(&[
        "maker",
        "status",
        "--state",
        state_path.to_str().unwrap(),
        "--config",
        cfg_path.to_str().unwrap(),
    ]);
    assert!(ok_st, "btc-signet maker status failed: {err_st}");
    let st_v: Value = serde_json::from_str(&out_st).unwrap();
    assert_eq!(st_v["last_btc_mid_e8"], 10_005_000_000_000u64);
    assert_eq!(st_v["active_quotes_count"], 4);
    assert_eq!(st_v["btc_pubkey"], BTC_PUB_G);
    assert_eq!(st_v["btc_address"], signet_addr);
    assert_eq!(st_v["kill_switch_active"], false);

    // 5. `maker halt` creates kill-switch sentinel, withdraws active quotes, and updates --quotes-out!
    let (ok_halt, out_halt, err_halt) = run_cli(&[
        "maker",
        "halt",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--reason",
        "operator rehearsal stop",
        "--now",
        &(NOW_UNIX + 10).to_string(),
    ]);
    assert!(ok_halt, "btc-signet maker halt failed: {err_halt}");
    let halt_v: Value = serde_json::from_str(&out_halt).unwrap();
    assert_eq!(halt_v["ok"], true);
    assert_eq!(halt_v["halted"], true);
    assert_eq!(halt_v["state_updated"], true);
    assert_eq!(halt_v["quotes_out_written"], true);
    assert!(ks_path.exists(), "kill-switch file must be created on disk");
    let withdrawn_ids: HashSet<String> = halt_v["withdrawn_quote_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(withdrawn_ids, active_ids);

    let q_halted: Value =
        serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
    assert_eq!(q_halted["halted"], true);
    assert_eq!(q_halted["quotes"], json!([]));

    // Subsequent tick stays halted while kill switch exists!
    let (ok_tick2, out_tick2, err_tick2) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid1_path.to_str().unwrap(),
        "--noid-fixture-2",
        noid2_path.to_str().unwrap(),
        "--chain-health-fixture",
        ch_path.to_str().unwrap(),
        "--now",
        &(NOW_UNIX + 15).to_string(),
    ]);
    assert!(ok_tick2, "halted tick should emit halted JSON report: {err_tick2}");
    let tick2_v: Value = serde_json::from_str(&out_tick2).unwrap();
    assert_eq!(tick2_v["halted"], true);
    assert!(tick2_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap_or("").contains("kill switch")));
}

#[test]
fn stage4a_btc_mainnet_v060_activation_and_guardrails() {
    assert!(BTC_MAINNET_ENABLED, "BTC_MAINNET_ENABLED MUST be true in v0.6.0");

    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("btc-mainnet.json");
    let bad_cfg_path = dir.path().join("btc-mainnet-single.json");
    let state_path = dir.path().join("btc-mainnet-state.json");
    let quotes_path = dir.path().join("btc-mainnet-quotes.json");

    // 1. CLI `maker init --chain btc-mainnet` succeeds and pins require_dual_rpc = true
    let (ok_init, _, err_init) = run_cli(&[
        "maker",
        "init",
        "--out",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--spending-key",
        SPENDING_KEY_HEX,
        "--recovery-key",
        RECOVERY_KEY_HEX,
        "--chain",
        "btc-mainnet",
    ]);
    assert!(ok_init, "maker init btc-mainnet failed: {err_init}");
    assert!(cfg_path.exists());
    let loaded_cfg = MakerConfig::load(&cfg_path).unwrap();
    assert_eq!(loaded_cfg.markets[0].chain, MakerChain::BtcMainnet);
    assert!(loaded_cfg.risk.require_dual_rpc);

    // 2. Single-node btc-mainnet config MUST fail config.validate() AND MakerEngine::tick!
    let mut single_cfg = loaded_cfg.clone();
    single_cfg.risk.require_dual_rpc = false;
    assert!(single_cfg.validate().is_err());

    let params = loaded_cfg.validate().unwrap();
    let mut st = MakerState::new(&params, 11_000_000_000).unwrap();
    let rep_single = MakerEngine::tick(
        &single_cfg,
        &mut st,
        &healthy_tick_inputs(MakerChain::BtcMainnet, 300_500),
        LiveAuthorization::full_live(),
    );
    assert!(rep_single.halted);
    assert!(!rep_single.live_authorized);
    assert_eq!(rep_single.mode, MakerMode::DryRun);
    assert!(rep_single.planned_quotes.is_empty());

    // Valid dual-node btc-mainnet config ticks cleanly
    let rep_ok = MakerEngine::tick(
        &loaded_cfg,
        &mut st,
        &healthy_tick_inputs(MakerChain::BtcMainnet, 300_500),
        LiveAuthorization::dry_run(),
    );
    assert!(!rep_ok.halted, "{:?}", rep_ok.halt_reasons);

    // 3. write_quotes_snapshot accepts a BtcMainnet quote when BTC_MAINNET_ENABLED = true
    let mut main_rep = empty_tick_report(MakerMode::DryRun, false);
    main_rep.planned_quotes = vec![sample_quote_level(MakerChain::BtcMainnet, MakerAsset::Btc, 0)];
    write_quotes_snapshot(&quotes_path, &main_rep, NOW_UNIX).unwrap();
    assert!(quotes_path.exists());

    // 4. poll_btc_chain_health on BtcMainnet: dual + pinned mainnet genesis passes; single-node or signet genesis fails closed!
    struct DummyBtc(&'static str);
    impl BtcEsploraSource for DummyBtc {
        fn block_hash_at(&self, _: u64) -> Result<String, String> {
            Ok(self.0.to_string())
        }
        fn tip_height(&self) -> Result<u64, String> {
            Ok(900_000)
        }
        fn tip_hash(&self) -> Result<String, String> {
            Ok("aa".repeat(32))
        }
        fn block_header_meta(&self, _: &str) -> Result<(u64, u64), String> {
            Ok((900_000, NOW_UNIX - 30))
        }
    }
    let ch_ok = poll_btc_chain_health(
        MakerChain::BtcMainnet,
        &DummyBtc(BTC_MAINNET_GENESIS),
        Some(&DummyBtc(BTC_MAINNET_GENESIS)),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(ch_ok.dual_rpc_ok && ch_ok.program_immutable_ok, "{:?}", ch_ok.issues);

    let ch_single = poll_btc_chain_health(
        MakerChain::BtcMainnet,
        &DummyBtc(BTC_MAINNET_GENESIS),
        None,
        NOW_UNIX,
        false,
        &[],
    );
    assert!(!ch_single.dual_rpc_ok, "mainnet must require dual explorers even when require_dual=false");

    let ch_wrong_gen = poll_btc_chain_health(
        MakerChain::BtcMainnet,
        &DummyBtc(BTC_SIGNET_GENESIS),
        Some(&DummyBtc(BTC_MAINNET_GENESIS)),
        NOW_UNIX,
        true,
        &[],
    );
    assert!(!ch_wrong_gen.dual_rpc_ok || !ch_wrong_gen.program_immutable_ok);
    assert!(ch_wrong_gen.issues.iter().any(|i| i.contains("genesis")));

    // 5. CLI `maker check` accepts valid dual-node btc-mainnet config and refuses single-node btc-mainnet config
    let (ok_chk, _, err_chk) = run_cli(&["maker", "check", "--config", cfg_path.to_str().unwrap()]);
    assert!(ok_chk, "{err_chk}");

    std::fs::write(&bad_cfg_path, serde_json::to_vec_pretty(&single_cfg).unwrap()).unwrap();
    let (ok_bad, _, _) = run_cli(&["maker", "check", "--config", bad_cfg_path.to_str().unwrap()]);
    assert!(!ok_bad, "maker check must refuse single-node btc-mainnet config");
}

#[test]
fn stage4a_btc_asset_chain_allowlists_and_legacy_config_compat() {
    let dir = TempDir::new().unwrap();

    // Non-BTC assets refused on btc-signet and btc-mainnet via CLI `maker init` & `validate_asset`
    for bad_asset in ["eth", "sol", "usdc", "usdt"] {
        let cfg_p = dir.path().join(format!("bad-{bad_asset}.json"));
        let st_p = dir.path().join(format!("bad-{bad_asset}-state.json"));
        let (ok, _, err) = run_cli(&[
            "maker",
            "init",
            "--out",
            cfg_p.to_str().unwrap(),
            "--state",
            st_p.to_str().unwrap(),
            "--spending-key",
            SPENDING_KEY_HEX,
            "--recovery-key",
            RECOVERY_KEY_HEX,
            "--chain",
            "btc-signet",
            "--asset",
            bad_asset,
        ]);
        assert!(!ok, "must reject {bad_asset} on btc-signet");
        assert!(err.contains("not valid on Bitcoin chain"), "{err}");
    }

    // BTC asset refused on all ETH & SOL chains
    for non_btc_chain in [
        "eth-mainnet",
        "eth-sepolia",
        "eth-rehearsal",
        "sol-mainnet",
        "sol-devnet",
        "sol-rehearsal",
    ] {
        let cfg_p = dir.path().join(format!("bad-btc-on-{non_btc_chain}.json"));
        let st_p = dir.path().join(format!("bad-btc-on-{non_btc_chain}-state.json"));
        let (ok, _, err) = run_cli(&[
            "maker",
            "init",
            "--out",
            cfg_p.to_str().unwrap(),
            "--state",
            st_p.to_str().unwrap(),
            "--spending-key",
            SPENDING_KEY_HEX,
            "--recovery-key",
            RECOVERY_KEY_HEX,
            "--chain",
            non_btc_chain,
            "--asset",
            "btc",
        ]);
        assert!(!ok, "must reject btc on {non_btc_chain}");
        assert!(err.contains("not valid"), "{err}");
    }

    // Verify exact caps mirrored from btc_params.rs
    assert_eq!(MakerChain::BtcSignet.min_quote_units(MakerAsset::Btc), u128::from(BTC_SIGNET.min_lock_sats));
    assert_eq!(MakerChain::BtcSignet.profile_max_quote_units(MakerAsset::Btc), Some(u128::from(BTC_SIGNET.max_lock_sats)));
    assert_eq!(MakerChain::BtcSignet.profile_max_noid_micro(), Some(BTC_SIGNET.max_noid_micro));
    assert_eq!(MakerChain::BtcMainnet.min_quote_units(MakerAsset::Btc), u128::from(BTC_MAINNET.min_lock_sats));
    assert_eq!(MakerChain::BtcMainnet.profile_max_quote_units(MakerAsset::Btc), Some(u128::from(BTC_MAINNET.max_lock_sats)));
    assert_eq!(MakerChain::BtcMainnet.profile_max_noid_micro(), Some(BTC_MAINNET.max_noid_micro));

    // Legacy ETH config/state JSON without BTC fields loads cleanly and emits ETH quotes WITHOUT btc_pubkey/btc_address!
    let eth_cfg = sample_config(MakerChain::EthSepolia, MakerAsset::Eth);
    let mut eth_cfg_val = serde_json::to_value(&eth_cfg).unwrap();
    assert!(eth_cfg_val.get("btc_pubkey").is_none());
    assert!(eth_cfg_val.get("btc_address").is_none());
    eth_cfg_val["btc_pubkey"] = json!(BTC_PUB_G);
    let eth_cfg_with_btc_meta: MakerConfig = serde_json::from_value(eth_cfg_val).unwrap();
    let mut eth_rep = empty_tick_report(MakerMode::DryRun, false);
    eth_rep.planned_quotes = vec![sample_quote_level(MakerChain::EthSepolia, MakerAsset::Eth, 0)];
    let q_eth_path = dir.path().join("eth-quotes.json");
    write_quotes_snapshot_with_config(&q_eth_path, &eth_rep, NOW_UNIX, Some(&eth_cfg_with_btc_meta))
        .unwrap();
    let q_eth: Value = serde_json::from_str(&std::fs::read_to_string(&q_eth_path).unwrap()).unwrap();
    assert!(
        q_eth["quotes"][0].get("btc_pubkey").is_none()
            && q_eth["quotes"][0].get("btc_address").is_none(),
        "ETH quotes must never carry BTC metadata fields: {q_eth}"
    );
}

#[test]
fn stage4a_btc_esplora_live_dual_explorer_preflight_and_tick_guards() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("btc-live.json");
    let state_path = dir.path().join("btc-live-state.json");
    let quotes_path = dir.path().join("btc-live-quotes.json");

    let signet_addr = btckey::encode_p2wpkh_address(&[0x55; 20], BtcNetwork::Signet);
    let mut cfg = sample_config(MakerChain::BtcSignet, MakerAsset::Btc);
    cfg.risk.require_dual_rpc = true;
    cfg.markets[0].tiers_usd_cents = vec![1_000, 2_500];
    cfg.btc_pubkey = Some(BTC_PUB_G.to_string());
    cfg.btc_address = Some(signet_addr.clone());
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    let state = MakerState::new(&params, 11_000_000_000).unwrap();
    state.save(&state_path).unwrap();

    let now = system_now_unix();
    let h_common = "11".repeat(32);
    let h_next = "22".repeat(32);
    let h_fork = "33".repeat(32);
    let noid_hash = "aa".repeat(32);

    // Helper to spawn a mock Esplora Signet server on loopback.
    let spawn_esplora = |genesis: &'static str,
                         tip_h: u64,
                         tip_hash: String,
                         common_h: Option<(u64, String)>,
                         tip_time: u64| {
        MockHttpServer::spawn_path(move |_verb, path, _body| {
            let rel = path.strip_prefix("/signet/api").unwrap_or(path);
            if rel == "/block-height/0" {
                (200, genesis.to_string())
            } else if rel == "/blocks/tip/height" {
                (200, tip_h.to_string())
            } else if rel == "/blocks/tip/hash" {
                (200, tip_hash.clone())
            } else if rel == format!("/block/{tip_hash}") {
                (
                    200,
                    json!({
                        "id": tip_hash,
                        "height": tip_h,
                        "timestamp": tip_time,
                    })
                    .to_string(),
                )
            } else if let Some((ch, ref chash)) = common_h {
                if rel == format!("/block-height/{ch}") {
                    (200, chash.clone())
                } else {
                    (404, "not found".to_string())
                }
            } else {
                (404, "not found".to_string())
            }
        })
    };

    // Dual Parano1d mock servers + SafeTrade price mock server
    let make_noid = |h_str: String| {
        MockHttpServer::spawn_rpc(move |method, _params| match method {
            "paranoid_blockCount" => Ok(json!(300_500u64)),
            "paranoid_getContractProtocol" => Ok(json!({
                "tip_height": 300_500u64,
                "activation_height": 279_370u64,
                "active_at_next_block": true,
                "runtime_available": true,
                "next_block_time_seconds": 30u64,
                "abi_version": 3u16,
                "instructions": 16usize,
                "persistent_registers": 2usize,
                "classes": [
                    { "class": "default", "pages": 1usize, "live_inputs": 1usize, "contract_calls": 1usize }
                ]
            })),
            "paranoid_getPeerCount" => Ok(json!(4u64)),
            "paranoid_getNodeStatus" => Ok(json!({
                "synced": true,
                "testnet": false,
                "isolated_mining": false,
                "p2p_healthy": true,
                "p2p_connected_peers": 4u64,
                "p2p_dispatchable_peers": 4u64
            })),
            "paranoid_getChainInfo" => Ok(json!({
                "height": 300_500u64,
                "best_hash": h_str,
                "active_slot_count": 1000u64,
                "log_slots": 24u32
            })),
            other => Err((-32601, format!("unexpected noid rpc {other}"))),
        })
    };
    let noid1 = make_noid(noid_hash.clone());
    let noid2 = make_noid(noid_hash);
    let price_srv = MockHttpServer::spawn(move |_v, _b| {
        let t = system_now_unix();
        json!({
            "observed_at": t.saturating_sub(2),
            "venue": "safetrade",
            "noid_usd": { "bid": "1.0000", "ask": "1.0020" },
            "btc_usd": { "bid": "100000.00", "ask": "100100.00" },
            "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
            "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
        })
        .to_string()
    });

    // Healthy dual Signet explorers (tip 200 vs 201, matching common ancestor at 200!)
    let esp1 = spawn_esplora(
        BTC_SIGNET_GENESIS,
        200,
        h_common.clone(),
        Some((200, h_common.clone())),
        now.saturating_sub(120),
    );
    let esp2 = spawn_esplora(
        BTC_SIGNET_GENESIS,
        201,
        h_next.clone(),
        Some((200, h_common.clone())),
        now.saturating_sub(60),
    );
    let esp1_url = format!("{}/signet/api", esp1.url);
    let esp2_url = format!("{}/signet/api", esp2.url);

    // 1. Live `maker preflight --btc-api ... --btc-api-2 ...` PASSES!
    let (ok_pf, out_pf, err_pf) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp1_url,
        "--btc-api-2",
        &esp2_url,
        "--noid-rpc",
        &noid1.url,
        "--noid-rpc-2",
        &noid2.url,
    ]);
    assert!(ok_pf, "live dual-explorer BTC preflight failed: {err_pf}");
    let pf_v: Value = serde_json::from_str(&out_pf).unwrap();
    assert_eq!(pf_v["ok"], true);
    assert_eq!(pf_v["chain_health"][0]["chain"], "btc-signet");
    assert_eq!(pf_v["chain_health"][0]["dual_rpc_ok"], true);

    // 2. Live `maker tick --live --i-understand-live-maker` with BOTH explorers PASSES & writes quotes!
    let (ok_live, out_live, err_live) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_srv.url,
        "--noid-rpc",
        &noid1.url,
        "--noid-rpc-2",
        &noid2.url,
        "--btc-api",
        &esp1_url,
        "--btc-api-2",
        &esp2_url,
        "--quotes-out",
        quotes_path.to_str().unwrap(),
        "--live",
        "--i-understand-live-maker",
    ]);
    assert!(ok_live, "live dual-explorer BTC tick failed: {err_live}");
    let live_v: Value = serde_json::from_str(&out_live).unwrap();
    assert_eq!(live_v["mode"], "live");
    assert_eq!(live_v["live_authorized"], true);
    assert_eq!(live_v["simulated"], false);
    assert_eq!(live_v["halted"], false);
    assert!(!live_v["planned_quotes"].as_array().unwrap().is_empty());

    // 3. Single explorer under `--live --i-understand-live-maker` MUST HALT and refuse live mode!
    let (ok_single, out_single, err_single) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-url",
        &price_srv.url,
        "--noid-rpc",
        &noid1.url,
        "--noid-rpc-2",
        &noid2.url,
        "--btc-api",
        &esp1_url,
        "--live",
        "--i-understand-live-maker",
    ]);
    assert!(ok_single, "expected halted JSON report for single explorer: {err_single}");
    let single_v: Value = serde_json::from_str(&out_single).unwrap();
    assert_eq!(single_v["halted"], true);
    assert_eq!(single_v["live_authorized"], false);
    assert_eq!(single_v["mode"], "dry-run");
    assert!(single_v["halt_reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r.as_str().unwrap_or("").contains("second independent BTC Esplora")));

    // 4. Non-/signet/ URL refused BEFORE contacting server!
    let non_signet_url = format!("{}/api", esp1.url);
    let (ok_ns, _, err_ns) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &non_signet_url,
    ]);
    assert!(!ok_ns && err_ns.contains("/signet/"), "{err_ns}");

    // 5. Non-loopback plain HTTP & credential scrubbing check
    assert!(validate_btc_esplora_url(
        MakerChain::BtcSignet,
        "--btc-api",
        "http://mempool.space/signet/api"
    )
    .unwrap_err()
    .contains("https://"));
    let cred_err = validate_btc_esplora_url(
        MakerChain::BtcSignet,
        "--btc-api",
        "https://user:SUPERSECRET42@mempool.space/signet/api",
    )
    .unwrap_err();
    assert!(!cred_err.contains("SUPERSECRET42"), "{cred_err}");

    // 6. Wrong genesis (mainnet genesis served by explorer) -> preflight & tick fail closed!
    let esp_wrong_gen = spawn_esplora(
        BTC_MAINNET_GENESIS,
        200,
        h_common.clone(),
        Some((200, h_common.clone())),
        now.saturating_sub(60),
    );
    let esp_wrong_gen_url = format!("{}/signet/api", esp_wrong_gen.url);
    let (ok_wg, _, err_wg) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp_wrong_gen_url,
        "--btc-api-2",
        &esp2_url,
    ]);
    assert!(!ok_wg && err_wg.contains("genesis hash"), "{err_wg}");

    // 7. Tip skew > BTC_SIGNET.max_tip_skew (205 vs 200) -> preflight fails closed!
    let esp_skew = spawn_esplora(
        BTC_SIGNET_GENESIS,
        205,
        h_next.clone(),
        Some((200, h_common.clone())),
        now.saturating_sub(60),
    );
    let esp_skew_url = format!("{}/signet/api", esp_skew.url);
    let (ok_sk, _, err_sk) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp1_url,
        "--btc-api-2",
        &esp_skew_url,
    ]);
    assert!(!ok_sk && err_sk.contains("tip height skew"), "{err_sk}");

    // 8. Fork at common height 200 -> preflight fails closed!
    let esp_fork = spawn_esplora(
        BTC_SIGNET_GENESIS,
        201,
        h_next,
        Some((200, h_fork)),
        now.saturating_sub(60),
    );
    let esp_fork_url = format!("{}/signet/api", esp_fork.url);
    let (ok_fk, _, err_fk) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp1_url,
        "--btc-api-2",
        &esp_fork_url,
    ]);
    assert!(!ok_fk && err_fk.contains("fork detected"), "{err_fk}");

    // 9. Stale header (> BTC_SIGNET.max_tip_age_s = 3600s) -> preflight fails closed!
    let esp_stale = spawn_esplora(
        BTC_SIGNET_GENESIS,
        200,
        h_common.clone(),
        Some((200, h_common)),
        now.saturating_sub(BTC_SIGNET.max_tip_age_s + 120),
    );
    let esp_stale_url = format!("{}/signet/api", esp_stale.url);
    let (ok_st, _, err_st) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp_stale_url,
        "--btc-api-2",
        &esp2_url,
    ]);
    assert!(!ok_st && err_st.contains("stale BTC tip header"), "{err_st}");
}

#[test]
fn audit_medium2_and_low2_btc_dry_run_health_enforcement_and_required_block_id() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("btc-dry.json");
    let state_path = dir.path().join("btc-dry-state.json");
    let price_path = dir.path().join("prices.json");
    let noid_path = dir.path().join("noid.json");
    let quotes_path = dir.path().join("quotes.json");

    let signet_addr = btckey::encode_p2wpkh_address(&[0x55; 20], BtcNetwork::Signet);
    let mut cfg = sample_config(MakerChain::BtcSignet, MakerAsset::Btc);
    cfg.risk.require_dual_rpc = false; // dry-run single-node / offline config
    cfg.markets[0].tiers_usd_cents = vec![1_000];
    cfg.btc_pubkey = Some(BTC_PUB_G.to_string());
    cfg.btc_address = Some(signet_addr);
    let params = cfg.validate().unwrap();
    cfg.save(&cfg_path, true).unwrap();
    let state = MakerState::new(&params, 11_000_000_000).unwrap();
    state.save(&state_path).unwrap();

    let noid_hash = "aa".repeat(32);
    write_noid_fixture(&noid_path, 300_500, &noid_hash, true, 4);
    std::fs::write(
        &price_path,
        json!({
            "observed_at": NOW_UNIX - 5,
            "venue": "safetrade",
            "noid_usd": { "bid": "1.0000", "ask": "1.0020" },
            "btc_usd": { "bid": "100000.00", "ask": "100100.00" },
            "usdt_usd": { "bid": "0.9999", "ask": "1.0001" },
            "usdc_usd": { "bid": "0.9999", "ask": "1.0001" }
        })
        .to_string(),
    )
    .unwrap();
    let now_str = NOW_UNIX.to_string();

    // 1. Offline dry-run WITHOUT --chain-health-fixture / --btc-api still succeeds (empty [] attestation allowed in dry-run)
    let (ok_offline, out_offline, err_offline) = run_cli(&[
        "maker",
        "tick",
        "--config",
        cfg_path.to_str().unwrap(),
        "--state",
        state_path.to_str().unwrap(),
        "--price-fixture",
        price_path.to_str().unwrap(),
        "--noid-fixture",
        noid_path.to_str().unwrap(),
        "--now",
        &now_str,
    ]);
    assert!(ok_offline, "offline dry-run btc-signet tick failed: {err_offline}");
    let offline_v: Value = serde_json::from_str(&out_offline).unwrap();
    assert_eq!(offline_v["halted"], false);
    assert!(!offline_v["planned_quotes"].as_array().unwrap().is_empty());

    // 2. MEDIUM-2: When a ChainHealth entry IS present for btc-signet with dual_rpc_ok=false OR
    //    program_immutable_ok=false, dry-run tick MUST HALT (zero quotes) and preflight MUST fail!
    for (label, dual_ok, immut_ok, issue_txt) in [
        ("dual_false", false, true, "tip height skew exceeded"),
        ("immut_false", true, false, "genesis hash mismatch"),
        ("both_false", false, false, "wrong BTC network genesis"),
    ] {
        let ch_path = dir.path().join(format!("ch_{label}.json"));
        write_chain_health_fixture(
            &ch_path,
            &[ChainHealth {
                chain: MakerChain::BtcSignet,
                dual_rpc_ok: dual_ok,
                program_immutable_ok: immut_ok,
                issues: vec![issue_txt.to_string()],
            }],
        );

        // preflight --chain-health-fixture MUST fail (!ok)
        let (ok_pf, _, err_pf) = run_cli(&[
            "maker",
            "preflight",
            "--config",
            cfg_path.to_str().unwrap(),
            "--chain-health-fixture",
            ch_path.to_str().unwrap(),
        ]);
        assert!(
            !ok_pf,
            "preflight --chain-health-fixture MUST fail for {label} (require_dual_rpc=false)"
        );
        assert!(
            err_pf.contains(issue_txt),
            "expected issue text '{issue_txt}' in preflight err for {label}: {err_pf}"
        );

        // dry-run tick MUST halt with zero quotes written to --quotes-out!
        let (ok_tick, out_tick, err_tick) = run_cli(&[
            "maker",
            "tick",
            "--config",
            cfg_path.to_str().unwrap(),
            "--state",
            state_path.to_str().unwrap(),
            "--price-fixture",
            price_path.to_str().unwrap(),
            "--noid-fixture",
            noid_path.to_str().unwrap(),
            "--chain-health-fixture",
            ch_path.to_str().unwrap(),
            "--quotes-out",
            quotes_path.to_str().unwrap(),
            "--now",
            &now_str,
        ]);
        assert!(ok_tick, "halted dry-run tick should return JSON report ({label}): {err_tick}");
        let tick_v: Value = serde_json::from_str(&out_tick).unwrap();
        assert_eq!(tick_v["halted"], true, "dry-run tick must halt on {label}: {out_tick}");
        assert!(
            tick_v["planned_quotes"].as_array().unwrap().is_empty(),
            "zero planned quotes on halted dry-run tick ({label})"
        );
        let exported: Value =
            serde_json::from_str(&std::fs::read_to_string(&quotes_path).unwrap()).unwrap();
        assert_eq!(exported["halted"], true);
        assert!(exported["quotes"].as_array().unwrap().is_empty());
    }

    // 3. LOW-2: Esplora `/block/{hash}` omitting `"id"` (or returning non-string `"id"`) MUST fail closed!
    let now = system_now_unix();
    let tip_hash = "44".repeat(32);
    let tip_hash_srv = tip_hash.clone();
    let esp_missing_id = MockHttpServer::spawn_path(move |_verb, path, _body| {
        let rel = path.strip_prefix("/signet/api").unwrap_or(path);
        if rel == "/block-height/0" {
            (200, BTC_SIGNET_GENESIS.to_string())
        } else if rel == "/blocks/tip/height" {
            (200, "200".to_string())
        } else if rel == "/blocks/tip/hash" {
            (200, tip_hash_srv.clone())
        } else if rel == format!("/block/{tip_hash_srv}") {
            // Deliberately omit `"id"` field!
            (200, json!({ "height": 200, "timestamp": now.saturating_sub(60) }).to_string())
        } else {
            (404, "not found".to_string())
        }
    });
    let esp_missing_id_url = format!("{}/signet/api", esp_missing_id.url);
    let (ok_mid, _, err_mid) = run_cli(&[
        "maker",
        "preflight",
        "--config",
        cfg_path.to_str().unwrap(),
        "--btc-api",
        &esp_missing_id_url,
    ]);
    assert!(!ok_mid, "preflight must fail when Esplora /block/{{hash}} omits string `id`");
    assert!(
        err_mid.contains("missing string `id`"),
        "expected missing string `id` error: {err_mid}"
    );
}

/// v0.8.0 P1 deadline slack: `maker take-check` answers on stdout with exit 0, accept or refuse; Solana by its own profile, Bitcoin refused. Each Ethereum
/// profile is judged by its own slack (mainnet 1,800 s / 60 blocks; the test networks smaller), and no flag overrides it.
#[test]
fn take_check_judges_each_profile_by_its_own_slack_and_refuses_other_chains() {
    let tip = (htlc_harness::V2_1_ACTIVATION_HEIGHT + 100_000).to_string();
    let now = NOW_UNIX.to_string();
    let (ok, out, err) = run_cli(&["maker", "take-check", "--chain", "eth-mainnet", "--noid-tip", &tip, "--now", &now]);
    assert!(ok, "{err}");
    let v: serde_json::Value = serde_json::from_str(&out).expect("json");
    assert_eq!(v["ok"], true, "{out}");
    assert_eq!(v["window"]["reveal_cutoff_s"], 7_540);
    assert_eq!(v["policy"]["deadline_slack_s"], 1_800);
    assert_eq!(v["policy"]["lock_by_slack_blocks"], 60);

    assert_eq!(v["profile"], "production");

    for (chain, profile, slack_s, slack_blocks, cutoff_s) in
        [("eth-sepolia", "sepolia", 30, 10, 3_400), ("eth-rehearsal", "rehearsal", 300, 10, 1_360)]
    {
        let (ok, out, err) = run_cli(&["maker", "take-check", "--chain", chain, "--noid-tip", &tip, "--now", &now]);
        assert!(ok, "{err}");
        let v: serde_json::Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["ok"], true, "{out}");
        assert_eq!(v["profile"], profile);
        assert_eq!(v["policy"]["deadline_slack_s"], slack_s);
        assert_eq!(v["policy"]["lock_by_slack_blocks"], slack_blocks);
        assert_eq!(v["window"]["reveal_cutoff_s"], cutoff_s);
    }

    // no override: any slack flag is a usage error, on mainnet as on the test networks
    for chain in ["eth-mainnet", "eth-sepolia"] {
        for extra in [
            ["--deadline-slack-s", "0"],
            ["--lock-by-slack-blocks", "0"],
            ["--slack-profile", "sepolia"],
            ["--policy", "testnet"],
        ] {
            let mut a = vec!["maker", "take-check", "--chain", chain, "--noid-tip", &tip, "--now", &now];
            a.extend(extra);
            let (ok, out, _) = run_cli(&a);
            assert!(!ok, "{chain} {extra:?} must be refused: {out}");
            assert!(out.trim().is_empty(), "no answer on a refused override: {out}");
        }
    }

    // Solana is judged by its own profile's slack since the L2/Solana maker; Bitcoin is still refused
    let (ok, out, err) = run_cli(&["maker", "take-check", "--chain", "sol-mainnet", "--noid-tip", &tip, "--now", &now]);
    assert!(ok, "{err}");
    let v: serde_json::Value = serde_json::from_str(&out).expect("json");
    assert_eq!(v["ok"], true, "{out}");
    assert_eq!(v["chain"], "sol-mainnet");
    assert_eq!(v["profile"], "sol-mainnet");

    for chain in ["btc-mainnet", "btc-signet"] {
        let (ok, out, _) = run_cli(&["maker", "take-check", "--chain", chain, "--noid-tip", &tip]);
        assert!(ok);
        let v: serde_json::Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["ok"], false, "{chain}");
        assert_eq!(v["code"], "unsupported_chain");
    }
    let (ok, _, _) = run_cli(&["maker", "take-check", "--chain", "eth-base", "--noid-tip", &tip]);
    assert!(!ok, "an unknown chain name is a usage error");
    let (ok, _, _) = run_cli(&["maker", "take-check", "--chain", "eth-mainnet"]);
    assert!(!ok, "--noid-tip is required");
}

/// Audit H-1: `maker reserve` and `maker ledger --check` decide remote mode from the Parano1d URLs alone. A URL a naive host splitter reads
/// as loopback (`https://evil.com\@127.0.0.1`, `http://[::1]evil.com`, userinfo) must count as remote, so the reservation gets the remote
/// policy (sell-noid only, one swap, the remote caps) and is recorded `remote: true`.
#[test]
fn reserve_and_ledger_check_treat_parser_differential_urls_as_remote() {
    let dir = TempDir::new().unwrap();
    let cfg_path = dir.path().join("maker-config.json");
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&sample_config(MakerChain::EthSepolia, MakerAsset::Eth)).unwrap()).unwrap();
    let cfg = cfg_path.to_str().unwrap().to_string();
    let now = NOW_UNIX.to_string();
    let reserve = |ledger: &str, id: &str, side: &str, url: &str| {
        run_cli(&[
            "maker", "reserve", "--config", &cfg, "--ledger", ledger, "--id", id, "--side", side, "--chain", "eth-sepolia", "--asset", "eth",
            "--noid-micro", "1000000", "--quote-units", "1000000000000", "--noid-rpc", url, "--now", &now,
        ])
    };
    let bypasses = [
        "https://evil.com\\@127.0.0.1",
        "http://[::1]evil.com",
        "http://[::1]evil.com:9999",
        "http://user:pw@127.0.0.1:9999",
        "http://127.0.0.1:9999#x",
    ];
    for (i, url) in bypasses.iter().enumerate() {
        let ledger = dir.path().join(format!("ledger-{i}.json"));
        let ledger = ledger.to_str().unwrap();
        // remote mode quotes sell-noid only: a buy-noid reservation is refused
        let (ok, out, err) = reserve(ledger, "buy-1", "buy-noid", url);
        assert!(!ok, "{url}: a buy-noid reservation must be refused in remote mode: {out}");
        assert!(err.contains("remote"), "{url}: {err}");
        // a sell-noid one is accepted and recorded as remote
        let (ok, out, err) = reserve(ledger, "sell-1", "sell-noid", url);
        assert!(ok, "{url}: {err}");
        let (ok, out2, err) = run_cli(&["maker", "ledger", "--ledger", ledger, "--check", "sell-1", "--noid-rpc", url, "--now", &now]);
        assert!(ok, "{url}: {err}");
        let v: serde_json::Value = serde_json::from_str(&out2).expect("json");
        assert_eq!(v["remote"], true, "{url}: {out2}");
        assert_eq!(v["reservations"][0]["remote"], true, "{url}: {out} {out2}");
        // and a second open swap is refused (one at a time remotely)
        let (ok, _, err) = reserve(ledger, "sell-2", "sell-noid", url);
        assert!(!ok, "{url}: a second remote swap must be refused");
        assert!(err.contains("remote"), "{url}: {err}");
    }
    // a real loopback endpoint stays local: both sides may reserve
    let ledger = dir.path().join("ledger-local.json");
    let ledger = ledger.to_str().unwrap();
    let (ok, _, err) = reserve(ledger, "buy-1", "buy-noid", "http://127.0.0.1:9999");
    assert!(ok, "{err}");
    let (ok, out, err) = run_cli(&["maker", "ledger", "--ledger", ledger, "--noid-rpc", "http://[::1]:9999", "--now", &now]);
    assert!(ok, "{err}");
    let v: serde_json::Value = serde_json::from_str(&out).expect("json");
    assert_eq!(v["remote"], false, "{out}");
}

/// Re-audit H1: Verify live maker engine ticks emit exact `gas_reserved_wei` aligned with
/// `eth/scripts/live.js` & `evm-chains.js` (`ARBITRUM_SWEEP_GAS_CAP = 2_000_000`) and the
/// conservative `0.000025 ETH` (`25_000_000_000_000` wei) L2 L1-data fee floor.
#[test]
fn v080_h1_arbitrum_and_base_gas_reserves_match_live_js_caps() {
    use swap_cli::maker::pricing::{
        maker_eth_gas_units_per_swap, maker_eth_l1_data_fee_floor_wei, GasQuote,
        MAKER_L2_L1_DATA_FEE_FLOOR_WEI,
    };

    assert_eq!(MAKER_L2_L1_DATA_FEE_FLOOR_WEI, 25_000_000_000_000);
    assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::ArbitrumMainnet), 25_000_000_000_000);
    assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::BaseMainnet), 25_000_000_000_000);
    assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::EthMainnet), 0);
    assert_eq!(
        maker_eth_gas_units_per_swap(MakerChain::ArbitrumMainnet, MakerAsset::Usdc, QuoteSide::SellNoid),
        3_550_000
    );
    assert_eq!(
        maker_eth_gas_units_per_swap(MakerChain::ArbitrumMainnet, MakerAsset::Usdc, QuoteSide::BuyNoid),
        3_750_000
    );

    // Run live MakerEngine ticks at 0.1 gwei (100_000_000 wei) across EthMainnet, BaseMainnet, ArbitrumMainnet:
    // - EthMainnet enforces the 1 gwei L1 floor (`effective_gas_price = 1_000_000_000 wei`).
    // - BaseMainnet / ArbitrumMainnet apply 1.25x headroom (`effective_gas_price = 125_000_000 wei`) + L1 data fee floor (250e12 wei).
    let gas_01_gwei = GasQuote {
        gas_price_wei: 100_000_000, // 0.1 gwei
        observed_at: NOW_UNIX - 5,
        l1_data_fee_wei: None,
    };
    let cases = [
        // (chain, asset, sell_reserved_wei, buy_reserved_wei)
        // EthMainnet (1 gwei L1 floor, no L1 data floor):
        //   ETH:  1_000_000 * 1 gwei = 1_000e12;   900_000 * 1 gwei = 900e12
        //   USDC: 1_850_000 * 1 gwei = 1_850e12; 2_050_000 * 1 gwei = 2_050e12
        (MakerChain::EthMainnet, MakerAsset::Eth, "1000000000000000", "900000000000000"),
        (MakerChain::EthMainnet, MakerAsset::Usdc, "1850000000000000", "2050000000000000"),
        // BaseMainnet (0.125 gwei effective + 25e12 wei L1 data floor):
        //   ETH:  125e12 + 25e12 = 150e12;      112.5e12 + 25e12 = 137.5e12
        //   USDC: 231.25e12 + 25e12 = 256.25e12; 256.25e12 + 25e12 = 281.25e12
        (MakerChain::BaseMainnet, MakerAsset::Eth, "150000000000000", "137500000000000"),
        (MakerChain::BaseMainnet, MakerAsset::Usdc, "256250000000000", "281250000000000"),
        // ArbitrumMainnet (2M Arbitrum sweep cap, 3.75M ERC-20 BuyNoid, 0.125 gwei effective + 25e12 wei L1 data floor):
        //   ETH:  2_650_000 * 0.125 gwei + 25e12 = 356.25e12;  2_550_000 * 0.125 gwei + 25e12 = 343.75e12
        //   USDC: 3_550_000 * 0.125 gwei + 25e12 = 468.75e12;  3_750_000 * 0.125 gwei + 25e12 = 493.75e12
        (MakerChain::ArbitrumMainnet, MakerAsset::Eth, "356250000000000", "343750000000000"),
        (MakerChain::ArbitrumMainnet, MakerAsset::Usdc, "468750000000000", "493750000000000"),
    ];

    for (chain, asset, expected_sell_wei, expected_buy_wei) in cases {
        let mut cfg = sample_config(chain, asset);
        cfg.mode = MakerMode::Live;
        cfg.markets[0].buy_noid_enabled = true;
        cfg.markets[0].sell_noid_enabled = true;
        cfg.markets[0].tiers_usd_cents = vec![10_000]; // $100 tier
        let mm_params = cfg.validate().unwrap();
        let mut state = MakerState::new(&mm_params, 10_000_000_000).unwrap();
        let mut inputs = healthy_tick_inputs(chain, 300_500);
        inputs.eth_gas = Some(gas_01_gwei);
        let report = MakerEngine::tick(
            &cfg,
            &mut state,
            &inputs,
            LiveAuthorization {
                live_flag: true,
                understood_live_maker_flag: true,
            },
        );
        assert!(!report.halted, "{chain}/{asset} unexpectedly halted: {:?}", report.halt_reasons);

        let sell = report
            .planned_quotes
            .iter()
            .find(|q| q.side == QuoteSide::SellNoid)
            .unwrap_or_else(|| panic!("missing SellNoid quote for {chain}/{asset}: {:?}", report.warnings));
        assert_eq!(
            sell.gas_reserved_wei.as_deref(),
            Some(expected_sell_wei),
            "{chain}/{asset} SellNoid gas_reserved_wei"
        );

        let buy = report
            .planned_quotes
            .iter()
            .find(|q| q.side == QuoteSide::BuyNoid)
            .unwrap_or_else(|| panic!("missing BuyNoid quote for {chain}/{asset}: {:?}", report.warnings));
        assert_eq!(
            buy.gas_reserved_wei.as_deref(),
            Some(expected_buy_wei),
            "{chain}/{asset} BuyNoid gas_reserved_wei"
        );
    }
}
