//! Comprehensive offline unit, adversarial, and CLI integration tests for
//! Priority 2 Workstream B: Headless Automated Market Maker Daemon (`swap-cli maker`),
//! including full regression coverage for all 18 Priority 2 adversarial audit findings.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use htlc_harness::mm_vault::{build_mm_vault, MIN_CONTINUING_PAYMENT_FEE_BASE};
use noid_poseidon2b::primitives::Address;
use serde_json::{json, Value};
use swap_cli::maker::cli::scrub_sensitive_urls;
use swap_cli::maker::config::{
    MakerAsset, MakerChain, MakerConfig, MakerMode, MakerRiskLimits, MarketConfig, MmVaultConfig,
    MAKER_CONFIG_VERSION,
};
use swap_cli::maker::daemon::{
    ChainHealth, LiveAuthorization, MakerEngine, MakerTickInputs,
};
use swap_cli::maker::pricing::{
    compute_quote_ladder, compute_quote_ladder_detailed, mul_div_u128, parse_decimal_e8,
    parse_safetrade_prices_json, validate_price_breakers, HttpPriceFeed, LadderContext, PriceFeed,
    PricePair, QuoteSide, ReferencePrices,
};
use swap_cli::maker::state::{
    MakerState, OpenMakerSwap, MAKER_STATE_VERSION, MAX_STATE_FILE_BYTES,
};
use swap_cli::maker::{MIN_NOID_DUST_MICRO, PRICE_SCALE};
use swap_cli::sol_params::SOLANA_RENT_EXEMPT_ZERO_BYTES;
use swap_cli::swapfile::SwapLock;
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
                "timestamp": NOW_UNIX - 10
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
    let err = sol_main.validate().unwrap_err();
    assert!(
        err.contains("FAIL-CLOSED") && err.contains("pinned_program_id"),
        "{err}"
    );

    for chain in [
        MakerChain::SolDevnet,
        MakerChain::SolRehearsal,
        MakerChain::EthSepolia,
    ] {
        let mut cfg = sample_config(MakerChain::EthRehearsal, MakerAsset::Eth);
        cfg.markets[0].chain = chain;
        cfg.markets[0].asset = MakerAsset::Usdt;
        let err = cfg.validate().unwrap_err();
        assert!(err.contains("USDT"), "expected USDT refusal on {chain}: {err}");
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
            current_noid_inventory_micro: 10_000_000_000,
            current_open_noid_micro: 0,
            vault_remaining_budget_micronoid: 10_000_000_000,
            vault_balance_micronoid: 11_000_000_000,
            disabled_chains: &[],
            disable_sell_noid: false,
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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: remaining_budget,
        vault_balance_micronoid: 20_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
    let regular_file = dir.path().join("not_a_dir");
    std::fs::write(&regular_file, b"x").unwrap();
    // Path traversing through a regular file triggers ENOTDIR on symlink_metadata -> MUST fail closed!
    let impossible_path = regular_file.join("KILL_SWITCH");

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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
        current_noid_inventory_micro: 10_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 10_000_000_000,
        vault_balance_micronoid: 11_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
        current_noid_inventory_micro: 100_000_000_000,
        current_open_noid_micro: 0,
        vault_remaining_budget_micronoid: 100_000_000_000,
        vault_balance_micronoid: 101_000_000_000,
        disabled_chains: &[],
        disable_sell_noid: false,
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
