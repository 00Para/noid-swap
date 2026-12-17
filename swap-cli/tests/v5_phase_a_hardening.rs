//! V5 Phase A fork-readiness hardening tests (T1, Trap R2, T6 maker/vault I5, T8 H-guard, T9 MM-vault).

use htlc_harness::mm_vault::MIN_CONTINUING_PAYMENT_FEE_BASE;
use htlc_harness::{addr, seq_bytes};
use noid_tx::OwnerAuthorizationVersion;
use swap_cli::btc_params::{BtcGateError, BtcProfileName, BTC_MAINNET, BTC_REGTEST, BTC_SIGNET};
use swap_cli::btc_swapfile::{BtcBobTerms, BtcSwapBuildArgs, BtcSwapFile, BtcSwapPublic};
use swap_cli::bundle::CheckedBundle;
use swap_cli::maker::config::{MakerAsset, MakerChain, MakerConfig, MmVaultConfig};
use swap_cli::maker::daemon::{
    check_maker_chain_i5, check_maker_chain_i5_with_boundaries, ChainHealth, LiveAuthorization,
    MakerEngine, MakerTickInputs,
};
use swap_cli::maker::pricing::{PricePair, QuoteSide, ReferencePrices};
use swap_cli::maker::state::{MakerState, OpenMakerSwap};
use swap_cli::mm_vault_cli::{
    check_pending_retry_auth_version, check_pending_retry_auth_version_with,
    verify_alice_bundle_for_vault_with_boundaries,
};
use swap_cli::mm_vault_store::{MmVaultState, PendingVaultSend, VaultTxKind};
use swap_cli::params::{
    self, auth_boundary_guard, auth_boundary_guard_in, auth_boundary_guard_with_blocks,
    i5_load_status_json, next_auth_boundary, next_auth_boundary_in, ContractVersion, EthAsset,
    GateError, ProfileName, RotationGuard, AUTH_BOUNDARIES, B_EPOCH, HTLC_POSEIDON_V2_CODE_HASH,
    NOID_FINALITY_DEPTH, PRODUCTION, REHEARSAL, ROTATION_GUARD_BLOCKS, SEPOLIA, TRIAL_START_HEIGHT,
    V2_1_ACTIVATION_HEIGHT,
};
use swap_cli::secret::{LockKind, Secret, Variant};
use swap_cli::sol_params::{
    SolAsset, SolGateError, SolProfileName, SOL_DEVNET, SOL_MAINNET, SOL_REHEARSAL,
};
use swap_cli::sol_swapfile::{SolBobTerms, SolSwapFile, SolSwapPublic};
use swap_cli::swapfile::{BobTerms, EthParams, SwapFile, SwapPublic};
use swap_cli::wallet::chain::WalletSlot;
use swap_cli::wallet::persist::{next_step_with_boundaries, Next, SendKind, SendRecord, RECORD_VERSION};

// =========================================================================
// T1: Re-vendor parity sweep against vendored noid_chain
// =========================================================================

#[test]
fn t1_auth_version_at_matches_noid_chain_consensus_params() {
    assert_eq!(
        Some(htlc_harness::V2_1_ACTIVATION_HEIGHT),
        noid_chain::consensus::params::MAINNET_V2_1_ACTIVATION_HEIGHT,
        "harness V2_1_ACTIVATION_HEIGHT drifted from noid_chain::consensus::params"
    );
    assert_eq!(V2_1_ACTIVATION_HEIGHT, htlc_harness::V2_1_ACTIVATION_HEIGHT);
    assert_eq!(AUTH_BOUNDARIES, &[V2_1_ACTIVATION_HEIGHT]);

    // Sweep densely around V2_1_ACTIVATION_HEIGHT plus boundary extremes.
    let lo = V2_1_ACTIVATION_HEIGHT.saturating_sub(10_000);
    let hi = V2_1_ACTIVATION_HEIGHT.saturating_add(10_000);
    for h in lo..=hi {
        let vendor = noid_chain::consensus::params::owner_authorization_version(h);
        assert_eq!(
            htlc_harness::auth_version_at(h),
            vendor,
            "htlc_harness::auth_version_at({h}) drifted from noid_chain"
        );
        assert_eq!(
            params::auth_version_at(h),
            vendor,
            "params::auth_version_at({h}) drifted from noid_chain"
        );
    }

    for h in [0u64, 1, 100_000, 1_000_000, 10_000_000, u64::MAX / 2, u64::MAX] {
        let vendor = noid_chain::consensus::params::owner_authorization_version(h);
        assert_eq!(htlc_harness::auth_version_at(h), vendor, "height {h}");
        assert_eq!(params::auth_version_at(h), vendor, "height {h}");
    }
}

// =========================================================================
// Boundary list & next_auth_boundary helpers
// =========================================================================

#[test]
fn boundary_helpers_select_smallest_strictly_greater_boundary() {
    assert_eq!(next_auth_boundary_in(0, &[]), None);
    assert_eq!(
        next_auth_boundary(V2_1_ACTIVATION_HEIGHT - 1),
        Some(V2_1_ACTIVATION_HEIGHT)
    );
    assert_eq!(next_auth_boundary(V2_1_ACTIVATION_HEIGHT), None);
    assert_eq!(next_auth_boundary(V2_1_ACTIVATION_HEIGHT + 1), None);

    // Unsorted multi-boundary list returns smallest b > h.
    let boundaries = [700_000, V2_1_ACTIVATION_HEIGHT, 500_000];
    assert_eq!(next_auth_boundary_in(0, &boundaries), Some(V2_1_ACTIVATION_HEIGHT));
    assert_eq!(
        next_auth_boundary_in(V2_1_ACTIVATION_HEIGHT - 1, &boundaries),
        Some(V2_1_ACTIVATION_HEIGHT)
    );
    assert_eq!(
        next_auth_boundary_in(V2_1_ACTIVATION_HEIGHT, &boundaries),
        Some(500_000)
    );
    assert_eq!(next_auth_boundary_in(499_999, &boundaries), Some(500_000));
    assert_eq!(next_auth_boundary_in(500_000, &boundaries), Some(700_000));
    assert_eq!(next_auth_boundary_in(699_999, &boundaries), Some(700_000));
    assert_eq!(next_auth_boundary_in(700_000, &boundaries), None);
}

// =========================================================================
// Trap R2: check_i5_create vs check_i5_load across ETH, BTC, SOL
// =========================================================================

#[test]
fn trap_r2_split_i5_eth_btc_sol_gates() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];

    // --- ETH (Production) ---
    let eth_span = PRODUCTION.d_offset + PRODUCTION.b_post();
    let h_clear_before = h_future - eth_span - 1;
    let h_edge_start = h_future - eth_span;
    let h_mid = h_future - 200;
    let h_at = h_future;
    let h_after = h_future + 1;

    // Creation refuses [h_edge_start ..= h_at] and passes outside.
    assert!(PRODUCTION
        .check_i5_create_with_boundaries(
            h_clear_before,
            h_clear_before + PRODUCTION.d_offset,
            &boundaries
        )
        .is_ok());
    for h in [h_edge_start, h_mid, h_at] {
        let d = h + PRODUCTION.d_offset;
        assert!(matches!(
            PRODUCTION.check_i5_create_with_boundaries(h, d, &boundaries),
            Err(GateError::VersionBoundaryInWindow { boundary, .. }) if boundary == h_future
        ));
        assert!(matches!(
            PRODUCTION.check_i5_with_boundaries(h, d, &boundaries),
            Err(GateError::VersionBoundaryInWindow { boundary, .. }) if boundary == h_future
        ));
        // Load MUST NOT refuse future boundary: returns Ok(Some(warning)).
        let warn = PRODUCTION
            .check_i5_load_with_boundaries(h, d, &boundaries)
            .expect("check_i5_load must not refuse future boundary");
        let msg = warn.expect("check_i5_load must return a warning for future boundary");
        assert!(msg.contains("500000"), "warning should name boundary: {msg}");
    }
    assert_eq!(
        PRODUCTION
            .check_i5_load_with_boundaries(h_after, h_after + PRODUCTION.d_offset, &boundaries)
            .unwrap(),
        None
    );
    // Load STILL hard-refuses v2.1 boundary and pre-trial start!
    assert!(matches!(
        PRODUCTION.check_i5_load_with_boundaries(
            V2_1_ACTIVATION_HEIGHT,
            V2_1_ACTIVATION_HEIGHT + PRODUCTION.d_offset,
            &boundaries
        ),
        Err(GateError::VersionBoundaryInWindow { boundary, .. }) if boundary == V2_1_ACTIVATION_HEIGHT
    ));
    assert!(matches!(
        PRODUCTION.check_i5_load_with_boundaries(
            TRIAL_START_HEIGHT - 1,
            TRIAL_START_HEIGHT - 1 + PRODUCTION.d_offset,
            &boundaries
        ),
        Err(GateError::BeforeTrialStart { .. })
    ));

    // --- BTC (Mainnet / Signet / Regtest) ---
    for g in [&BTC_MAINNET, &BTC_SIGNET, &BTC_REGTEST] {
        let span = g.d_offset + g.b_post();
        let h_ok = h_future - span - 1;
        let h_hit = h_future - span;
        assert!(g
            .check_i5_create_with_boundaries(h_ok, h_ok + g.d_offset, &boundaries)
            .is_ok());
        assert!(matches!(
            g.check_i5_create_with_boundaries(h_hit, h_hit + g.d_offset, &boundaries),
            Err(BtcGateError::VersionBoundaryInWindow { boundary, .. }) if boundary == h_future
        ));
        let warn = g
            .check_i5_load_with_boundaries(h_hit, h_hit + g.d_offset, &boundaries)
            .expect("BTC check_i5_load must keep future-boundary swap loadable");
        assert!(warn.unwrap().contains("500000"));
        assert!(matches!(
            g.check_i5_load_with_boundaries(
                V2_1_ACTIVATION_HEIGHT,
                V2_1_ACTIVATION_HEIGHT + g.d_offset,
                &boundaries
            ),
            Err(BtcGateError::VersionBoundaryInWindow { boundary, .. }) if boundary == V2_1_ACTIVATION_HEIGHT
        ));
        assert!(matches!(
            g.check_i5_load_with_boundaries(
                TRIAL_START_HEIGHT - 1,
                TRIAL_START_HEIGHT - 1 + g.d_offset,
                &boundaries
            ),
            Err(BtcGateError::BeforeTrialStart { .. })
        ));
    }

    // --- SOL (Mainnet / Devnet / Rehearsal) ---
    for g in [&SOL_MAINNET, &SOL_DEVNET, &SOL_REHEARSAL] {
        let span = g.d_offset + g.b_post();
        let h_ok = h_future - span - 1;
        let h_hit = h_future - span;
        assert!(g
            .check_i5_create_with_boundaries(h_ok, h_ok + g.d_offset, &boundaries)
            .is_ok());
        assert!(matches!(
            g.check_i5_create_with_boundaries(h_hit, h_hit + g.d_offset, &boundaries),
            Err(SolGateError::VersionBoundaryInWindow { boundary, .. }) if boundary == h_future
        ));
        let warn = g
            .check_i5_load_with_boundaries(h_hit, h_hit + g.d_offset, &boundaries)
            .expect("SOL check_i5_load must keep future-boundary swap loadable");
        assert!(warn.unwrap().contains("500000"));
        assert!(matches!(
            g.check_i5_load_with_boundaries(
                V2_1_ACTIVATION_HEIGHT,
                V2_1_ACTIVATION_HEIGHT + g.d_offset,
                &boundaries
            ),
            Err(SolGateError::VersionBoundaryInWindow { boundary, .. }) if boundary == V2_1_ACTIVATION_HEIGHT
        ));
        assert!(matches!(
            g.check_i5_load_with_boundaries(
                TRIAL_START_HEIGHT - 1,
                TRIAL_START_HEIGHT - 1 + g.d_offset,
                &boundaries
            ),
            Err(SolGateError::BeforeTrialStart { .. })
        ));
    }
}

#[test]
fn trap_r2_swapfiles_surface_future_boundary_load_warning_without_refusing() {
    let secret = Secret::from_bytes(seq_bytes(0x55));
    let alice = addr(seq_bytes(0x41));
    let bob = addr(seq_bytes(0x61));
    let h_create = 499_950u64;
    let h_future = 500_000u64;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];

    // 1. ETH SwapPublic
    let eth_pub = SwapPublic::build_with_options(
        &secret,
        Variant::Raw,
        ProfileName::Sepolia,
        ContractVersion::V2,
        &alice,
        &bob,
        10_000_000,
        5_800,
        h_create,
        EthParams {
            chain_id: 11_155_111,
            contract: [0x11; 20],
            asset: EthAsset::Eth,
            token: None,
            amount_wei: 1_000_000_000_000_000,
            alice_receiver: [0x22; 20],
            bob_sender: [0x33; 20],
            lock_kind: LockKind::Poseidon,
            code_hash: None,
        },
    )
    .expect("ETH swap builds when H is not yet in AUTH_BOUNDARIES");
    assert_eq!(eth_pub.check_i5_load_warning().unwrap(), None);
    let warn = eth_pub
        .check_i5_load_warning_with_boundaries(&boundaries)
        .expect("load warning hook must not refuse future H")
        .expect("warning expected when window spans H");
    assert!(warn.contains("500000"), "{warn}");

    // 2. SOL SolSwapPublic
    let sol_prog = sol_htlc::encode_base58_32(&[0x44; 32]).as_str().to_string();
    let sol_alice = sol_htlc::encode_base58_32(&[0x55; 32]).as_str().to_string();
    let sol_bob = sol_htlc::encode_base58_32(&[0x66; 32]).as_str().to_string();
    let sol_pub = SolSwapPublic::build_alice(
        &secret,
        SolProfileName::SolDevnet,
        SolAsset::Sol,
        100_000_000,
        &sol_prog,
        &sol_alice,
        &sol_bob,
        None,
        &alice,
        &bob,
        10_000_000,
        5_800,
        h_create,
    )
    .expect("SOL swap builds when H is not yet in AUTH_BOUNDARIES");
    assert_eq!(sol_pub.check_i5_load_warning().unwrap(), None);
    let warn = sol_pub
        .check_i5_load_warning_with_boundaries(&boundaries)
        .expect("SOL load warning hook must not refuse future H")
        .expect("warning expected when window spans H");
    assert!(warn.contains("500000"), "{warn}");

    // 3. BTC BtcSwapPublic
    let alice_btc_pk = swap_cli::btckey::derive_compressed_pubkey(&seq_bytes(0x71)).unwrap();
    let bob_btc_pk = swap_cli::btckey::derive_compressed_pubkey(&seq_bytes(0x81)).unwrap();
    let btc_pub = BtcSwapPublic::build(BtcSwapBuildArgs {
        profile: BtcProfileName::BtcSignet,
        variant: Variant::Raw,
        contract_version: ContractVersion::V2,
        secret: &secret,
        alice_noid: &alice,
        bob_noid: &bob,
        amount_micronoid: 10_000_000,
        fee_estimate_1_1: 5_800,
        h_create,
        sats: 100_000,
        locktime: 250_000,
        alice_btc_pubkey: alice_btc_pk,
        bob_btc_pubkey: bob_btc_pk,
    })
    .expect("BTC swap builds when H is not yet in AUTH_BOUNDARIES");
    assert_eq!(btc_pub.check_i5_load_warning().unwrap(), None);
    let warn = btc_pub
        .check_i5_load_warning_with_boundaries(&boundaries)
        .expect("BTC load warning hook must not refuse future H")
        .expect("warning expected when window spans H");
    assert!(warn.contains("500000"), "{warn}");

    // Also verify mm-vault fund-htlc bundle gate refuses the ETH bundle against future H!
    let dir = tempfile::tempdir().unwrap();
    let bundle_path = dir.path().join("alice.bundle.json");
    let wrapped = CheckedBundle::new(&eth_pub).unwrap().to_pretty_json().unwrap();
    std::fs::write(&bundle_path, wrapped).unwrap();
    assert!(
        verify_alice_bundle_for_vault_with_boundaries(&bundle_path, false, AUTH_BOUNDARIES).is_ok()
    );
    let err = verify_alice_bundle_for_vault_with_boundaries(&bundle_path, false, &boundaries)
        .expect_err("mm-vault fund-htlc must refuse funding a new swap spanning H");
    assert!(err.contains("(I5)") && err.contains("500000"), "{err}");
}

// =========================================================================
// T6: Open Item #1 — Unattended Maker I5 Gate
// =========================================================================

fn sample_maker_config(chain: MakerChain) -> MakerConfig {
    let spending_key = hex::encode(addr(seq_bytes(0x11)).0);
    let recovery_key = hex::encode(addr(seq_bytes(0x22)).0);
    let payout_recipient = Some(hex::encode(addr(seq_bytes(0x33)).0));
    let cfg = MakerConfig::default_single_market(
        chain,
        chain.default_asset(),
        spending_key,
        recovery_key,
        payout_recipient,
        300_000,
        2_880,
        20_000_000_000,
        5_000_000_000,
        50_000,
        1_000_000,
        600_000,
        MIN_CONTINUING_PAYMENT_FEE_BASE,
        10_000_000_000,
    )
    .expect("valid default maker config");
    cfg
}

fn healthy_maker_inputs(chains: &[MakerChain], tip: u64) -> MakerTickInputs {
    let now = 1_750_000_000u64;
    let prices = ReferencePrices {
        observed_at: now,
        max_observed_at: now,
        venue: "fixture".to_string(),
        noid_usd: PricePair::new(9_900_000, 10_100_000).unwrap(),
        eth_usd: Some(PricePair::new(299_000_000_000, 301_000_000_000).unwrap()),
        sol_usd: Some(PricePair::new(14_900_000_000, 15_100_000_000).unwrap()),
        btc_usd: Some(PricePair::new(9_990_000_000_000, 10_010_000_000_000).unwrap()),
        usdt_usd: PricePair::new(99_950_000, 100_050_000).unwrap(),
        usdc_usd: PricePair::new(99_950_000, 100_050_000).unwrap(),
        usdt_usd_observed: true,
        usdc_usd_observed: true,
        usdt_quoted_without_usd_peg: false,
    };
    MakerTickInputs {
        now_unix: now,
        noid_tip: tip,
        noid_dual_ok: true,
        noid_dual_issues: Vec::new(),
        preflight_ok: true,
        preflight_issues: Vec::new(),
        t21_top_producer_share_bps: Some(1_000),
        t21_producer_marker_tripped: false,
        chain_health: chains
            .iter()
            .map(|&chain| ChainHealth {
                chain,
                dual_rpc_ok: true,
                program_immutable_ok: true,
                issues: Vec::new(),
            })
            .collect(),
        price_result: Ok(prices),
        kill_switch_active: false,
        proof_pool_ready_count: Some(4),
        // v0.8.0 P1-5: live Ethereum quoting needs a fresh gas price (0.01 gwei here)
        eth_gas: chains.iter().any(|c| c.is_eth()).then_some(swap_cli::maker::pricing::GasQuote { gas_price_wei: 10_000_000, observed_at: now, l1_data_fee_wei: None }),
    }
}

#[test]
fn t6_maker_i5_gate_refuses_offers_spanning_auth_boundary_and_keeps_open_swaps_monitored() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];

    // Direct helper covers ETH, SOL, and BTC chains.
    for chain in [
        MakerChain::EthMainnet,
        MakerChain::EthSepolia,
        MakerChain::SolMainnet,
        MakerChain::SolDevnet,
        MakerChain::BtcSignet,
        MakerChain::BtcMainnet,
    ] {
        assert!(check_maker_chain_i5(chain, 300_500).is_ok());
        assert!(
            check_maker_chain_i5_with_boundaries(chain, h_future - 10, &boundaries).is_err(),
            "{chain} must refuse new offer spanning H={h_future}"
        );
        assert!(
            check_maker_chain_i5_with_boundaries(chain, h_future, &boundaries).is_err(),
            "{chain} must refuse new offer starting right on H={h_future}"
        );
        assert!(
            check_maker_chain_i5_with_boundaries(chain, h_future + 1, &boundaries).is_ok(),
            "{chain} must allow new offer after H={h_future}"
        );
    }

    // End-to-end MakerEngine::tick_with_auth_boundaries lifecycle across H.
    let cfg = sample_maker_config(MakerChain::EthMainnet);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();
    // Register an existing open swap to prove monitoring continues during I5 blackout halt.
    state
        .register_open_swap(OpenMakerSwap {
            swap_id: "swap-in-flight-1".to_string(),
            side: QuoteSide::SellNoid,
            chain: MakerChain::EthMainnet,
            asset: MakerAsset::Eth,
            noid_micro: 10_000_000,
            quote_units: 1_000_000_000_000_000,
            hashlock_hex: "aa".repeat(32),
            phase: "Funded".to_string(),
            created_at: 1_749_999_000,
            swap_file: None,
        })
        .unwrap();

    // 1. Before blackout window (Production window = d_offset 738 + b_post 254 = 992 blocks).
    let pre_blackout_tip = h_future - (PRODUCTION.d_offset + PRODUCTION.b_post()) - 1;
    let rep_ok = MakerEngine::tick_with_auth_boundaries(
        &cfg,
        &mut state,
        &healthy_maker_inputs(&[MakerChain::EthMainnet], pre_blackout_tip),
        LiveAuthorization::full_live(),
        &boundaries,
    );
    assert!(
        !rep_ok.halted,
        "expected active quoting before blackout: {:?}",
        rep_ok.halt_reasons
    );
    assert!(rep_ok.live_authorized);
    assert!(!rep_ok.planned_quotes.is_empty());

    // 2. First block of blackout window: clean (I5) blackout pause — withdraws previous quotes,
    //    emits zero new quotes, surfaces (I5) warning, keeps `consecutive_errors == 0` so
    //    `maker run` does not die via `max_consecutive_errors`, and STILL reports active_swap_checks.
    let blackout_start_tip = h_future - (PRODUCTION.d_offset + PRODUCTION.b_post());
    let rep_pause = MakerEngine::tick_with_auth_boundaries(
        &cfg,
        &mut state,
        &healthy_maker_inputs(&[MakerChain::EthMainnet], blackout_start_tip),
        LiveAuthorization::full_live(),
        &boundaries,
    );
    assert!(
        !rep_pause.halted,
        "scheduled all-chain (I5) blackout must be a clean pause, not a fatal error halt: {:?}",
        rep_pause.halt_reasons
    );
    assert_eq!(
        state.consecutive_errors, 0,
        "scheduled (I5) blackout must not increment consecutive_errors"
    );
    assert!(rep_pause.planned_quotes.is_empty());
    assert!(
        !rep_pause.withdraw_quote_ids.is_empty(),
        "previously published quotes must be withdrawn on I5 blackout"
    );
    assert!(
        rep_pause
            .warnings
            .iter()
            .any(|w| w.contains("(I5)") && w.contains("500000")),
        "expected I5 warning naming 500000, got {:?}",
        rep_pause.warnings
    );
    assert_eq!(
        rep_pause.active_swap_checks.len(),
        1,
        "in-flight open swap must remain monitored during I5 blackout"
    );

    // 3. 10 consecutive ticks inside the all-chain (I5) blackout: `consecutive_errors` stays 0,
    //    zero quotes are emitted, and open swaps stay monitored throughout!
    for offset in 1..=10u64 {
        let rep_tick = MakerEngine::tick_with_auth_boundaries(
            &cfg,
            &mut state,
            &healthy_maker_inputs(&[MakerChain::EthMainnet], blackout_start_tip + offset),
            LiveAuthorization::full_live(),
            &boundaries,
        );
        assert!(!rep_tick.halted, "tick {offset} in I5 blackout must not hard-halt");
        assert_eq!(
            state.consecutive_errors, 0,
            "tick {offset} in I5 blackout must keep consecutive_errors == 0"
        );
        assert!(
            rep_tick.planned_quotes.is_empty(),
            "tick {offset} in I5 blackout must not emit quotes"
        );
        assert_eq!(
            rep_tick.active_swap_checks.len(),
            1,
            "tick {offset} in I5 blackout must keep monitoring open swaps"
        );
    }

    // 4. After H passes (h_future + 1): resumes quoting cleanly!
    let rep_resume = MakerEngine::tick_with_auth_boundaries(
        &cfg,
        &mut state,
        &healthy_maker_inputs(&[MakerChain::EthMainnet], h_future + 1),
        LiveAuthorization::full_live(),
        &boundaries,
    );
    assert!(
        !rep_resume.halted,
        "maker must resume after H: {:?}",
        rep_resume.halt_reasons
    );
    assert_eq!(state.consecutive_errors, 0);
    assert!(rep_resume.live_authorized);
    assert!(!rep_resume.planned_quotes.is_empty());
}

#[test]
fn t6_maker_i5_gate_disables_only_affected_chain_in_multichain_config() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];

    let mut cfg = sample_maker_config(MakerChain::EthMainnet);
    let mut sep_market = cfg.markets[0].clone();
    sep_market.chain = MakerChain::EthSepolia;
    cfg.markets.push(sep_market);
    let params = cfg.validate().unwrap();
    let mut state = MakerState::new(&params, 11_000_000_000).unwrap();

    // Production window = 992 blocks; Sepolia window = 302 + 34 = 336 blocks.
    // At H - 500, EthMainnet spans H (disabled), while EthSepolia ends at H - 164 (still safe!).
    let tip = h_future - 500;
    let rep = MakerEngine::tick_with_auth_boundaries(
        &cfg,
        &mut state,
        &healthy_maker_inputs(&[MakerChain::EthMainnet, MakerChain::EthSepolia], tip),
        LiveAuthorization::dry_run(),
        &boundaries,
    );
    assert!(
        !rep.halted,
        "only EthMainnet should pause at H-500: {:?}",
        rep.halt_reasons
    );
    assert!(!rep.planned_quotes.is_empty());
    assert!(rep
        .planned_quotes
        .iter()
        .all(|q| q.chain == MakerChain::EthSepolia));
    assert!(rep
        .warnings
        .iter()
        .any(|w| w.contains("(I5)") && w.contains("eth-mainnet")));
}

// =========================================================================
// T8: H-guard (next to rotation_guard)
// =========================================================================

#[test]
fn t8_auth_boundary_guard_waits_within_guard_blocks_and_proves_at_boundary() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];
    let guard = ROTATION_GUARD_BLOCKS; // 4 blocks in production
    assert_eq!(guard, 4);

    // Free function helpers
    assert_eq!(
        auth_boundary_guard_in(h_future - guard - 1, &boundaries),
        RotationGuard::ProveNow
    );
    assert_eq!(
        auth_boundary_guard_in(h_future - guard, &boundaries),
        RotationGuard::WaitForBoundary { blocks: guard }
    );
    assert_eq!(
        auth_boundary_guard_in(h_future - 1, &boundaries),
        RotationGuard::WaitForBoundary { blocks: 1 }
    );
    // At exact boundary H, next_auth_boundary(H) is None -> ProveNow (using new version!).
    assert_eq!(auth_boundary_guard_in(h_future, &boundaries), RotationGuard::ProveNow);
    assert_eq!(
        auth_boundary_guard_in(h_future + 1, &boundaries),
        RotationGuard::ProveNow
    );

    // Mainnet default (H = None) is a no-op above V2_1_ACTIVATION_HEIGHT.
    assert_eq!(
        auth_boundary_guard(V2_1_ACTIVATION_HEIGHT),
        RotationGuard::ProveNow
    );
    assert_eq!(auth_boundary_guard(300_000), RotationGuard::ProveNow);
    assert_eq!(
        auth_boundary_guard(V2_1_ACTIVATION_HEIGHT - 1),
        RotationGuard::WaitForBoundary { blocks: 1 }
    );

    // Profile methods across ETH, BTC, SOL all use their own rotation_guard_blocks().
    for g in [&PRODUCTION, &REHEARSAL, &SEPOLIA] {
        let gb = g.rotation_guard_blocks();
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb - 1, &boundaries),
            RotationGuard::ProveNow
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb, &boundaries),
            RotationGuard::WaitForBoundary { blocks: gb }
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future, &boundaries),
            RotationGuard::ProveNow
        );
    }
    for g in [&BTC_MAINNET, &BTC_SIGNET, &BTC_REGTEST] {
        let gb = g.rotation_guard_blocks();
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb - 1, &boundaries),
            RotationGuard::ProveNow
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb, &boundaries),
            RotationGuard::WaitForBoundary { blocks: gb }
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future, &boundaries),
            RotationGuard::ProveNow
        );
    }
    for g in [&SOL_MAINNET, &SOL_DEVNET, &SOL_REHEARSAL] {
        let gb = g.rotation_guard_blocks();
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb - 1, &boundaries),
            RotationGuard::ProveNow
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future - gb, &boundaries),
            RotationGuard::WaitForBoundary { blocks: gb }
        );
        assert_eq!(
            g.auth_boundary_guard_in(h_future, &boundaries),
            RotationGuard::ProveNow
        );
    }

    // Custom guard_blocks = 0 never waits.
    assert_eq!(
        auth_boundary_guard_with_blocks(h_future - 1, 0, &boundaries),
        RotationGuard::ProveNow
    );
}

// =========================================================================
// T9: MM-Vault retry window clamping & stale-version retry refusal
// =========================================================================

fn sample_vault_state(start_height: u64, period_blocks: u64, recover_at: u64) -> MmVaultState {
    let cfg = MmVaultConfig {
        spending_key_hex: hex::encode(addr(seq_bytes(0x11)).0),
        recovery_key_hex: hex::encode(addr(seq_bytes(0x22)).0),
        payout_recipient_hex: Some(hex::encode(addr(seq_bytes(0x33)).0)),
        start_height,
        period_blocks,
        budget_micronoid: 1_000_000_000,
        max_payout_micronoid: 100_000_000,
        max_fee_micronoid: 50_000,
        min_retained_micronoid: 1_000_000,
        recover_at,
        expected_claim_fee_micronoid: MIN_CONTINUING_PAYMENT_FEE_BASE,
    };
    MmVaultState::new("vault-t9".to_string(), cfg).expect("valid vault state")
}

fn sample_pending(kind: VaultTxKind, call_height: u64, anchor_height: u64) -> PendingVaultSend {
    PendingVaultSend {
        kind,
        txid: "ab".repeat(32),
        intent_hex: "00".repeat(32),
        epoch_anchor: "cd".repeat(32),
        anchor_height,
        call_height,
        payout_recipient: addr(seq_bytes(0x33)).to_bech32(),
        payout_micronoid: 10_000_000,
        fee_micronoid: MIN_CONTINUING_PAYMENT_FEE_BASE,
        expected_successor_opening_hex: None,
        expected_successor_root: None,
        expected_successor_slot: None,
        input_slot: Some(1),
        input_creation_id: Some(1),
        input_amount_micronoid: Some(5_000_000_000),
        observed_confirmed_tip: None,
        observed_successor_creation_id: None,
        observed_inclusion_height: None,
        observed_block_hash: None,
    }
}

#[test]
fn t9_mm_vault_effective_last_valid_height_clamps_to_boundary_minus_one() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];
    let state = sample_vault_state(499_000, 2_880, 550_000);
    // anchor = 499_968 => epoch_end = 499_968 + 144 = 500_112 > h_future.
    let anchor = (499_990 / B_EPOCH) * B_EPOCH;
    assert_eq!(anchor + B_EPOCH, 500_112);

    // 1. FundHtlc inside period before H: clamped to H - 1 = 499_999.
    let p_fund = sample_pending(VaultTxKind::FundHtlc, 499_990, anchor);
    assert_eq!(p_fund.effective_last_valid_height(&state), 500_112); // mainnet H=None unchanged
    assert_eq!(
        p_fund.effective_last_valid_height_with_boundaries(&state, &boundaries),
        h_future - 1
    );
    assert_eq!(
        p_fund.effective_final_after_tip_with_boundaries(&state, &boundaries),
        (h_future - 1) + NOID_FINALITY_DEPTH
    );

    // 2. Recover before H: also clamped to H - 1 = 499_999.
    let p_rec = sample_pending(VaultTxKind::Recover, 499_990, anchor);
    assert_eq!(p_rec.effective_last_valid_height(&state), 500_112);
    assert_eq!(
        p_rec.effective_last_valid_height_with_boundaries(&state, &boundaries),
        h_future - 1
    );

    // 3. FundHtlc resetting period (call_height >= next_boundary_height): already clamped to call_height.
    let mut state_reset = sample_vault_state(497_000, 2_880, 550_000);
    // next_boundary_height = 499_880; call_height = 499_990 >= 499_880 => raw = 499_990 < 499_999.
    assert_eq!(state_reset.accounting.next_boundary_height, 499_880);
    assert_eq!(
        p_fund.effective_last_valid_height_with_boundaries(&state_reset, &boundaries),
        499_990
    );
    // And if built at or after H, NO clamping occurs.
    let p_post = sample_pending(VaultTxKind::FundHtlc, h_future, anchor);
    state_reset.accounting.next_boundary_height = h_future + 2_880;
    assert_eq!(
        p_post.effective_last_valid_height_with_boundaries(&state_reset, &boundaries),
        anchor + B_EPOCH
    );
}

#[test]
fn t9_mm_vault_retry_refuses_stale_auth_version_across_boundary() {
    // 1. Real V3 -> V4 boundary at V2_1_ACTIVATION_HEIGHT (279_370).
    let p_v3 = sample_pending(
        VaultTxKind::FundHtlc,
        V2_1_ACTIVATION_HEIGHT - 1,
        (V2_1_ACTIVATION_HEIGHT - 1) / B_EPOCH * B_EPOCH,
    );
    assert!(check_pending_retry_auth_version(&p_v3, V2_1_ACTIVATION_HEIGHT - 1).is_ok());
    let err = check_pending_retry_auth_version(&p_v3, V2_1_ACTIVATION_HEIGHT)
        .expect_err("retry across V3->V4 boundary must be refused");
    assert!(
        err.contains("owner-authorization version change")
            && err.contains("V3")
            && err.contains("V4"),
        "{err}"
    );

    // Same version on post-v2.1 heights succeeds.
    let p_v4 = sample_pending(VaultTxKind::FundHtlc, 300_000, 299_952);
    assert!(check_pending_retry_auth_version(&p_v4, 300_050).is_ok());

    // 2. Synthetic future boundary H = 500_000 (both FundHtlc and Recover).
    let h_future: u64 = 500_000;
    let synthetic_version_at = |h: u64| {
        if h >= h_future {
            OwnerAuthorizationVersion::V4
        } else {
            OwnerAuthorizationVersion::V3
        }
    };
    for kind in [VaultTxKind::FundHtlc, VaultTxKind::Recover] {
        let p = sample_pending(kind, h_future - 5, 499_968);
        assert!(
            check_pending_retry_auth_version_with(&p, h_future - 1, synthetic_version_at).is_ok()
        );
        let err = check_pending_retry_auth_version_with(&p, h_future, synthetic_version_at)
            .expect_err("stale-version retry across future H must be refused");
        assert!(err.contains("owner-authorization version change"), "{err}");
    }
}

// =========================================================================
// Review Fix 1: Structured "i5" JSON helper for ETH / SOL / BTC tick
// =========================================================================

#[test]
fn f1_tick_i5_load_status_json_covers_pass_closing_and_fail() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];

    let ok_none = PRODUCTION.check_i5_load_with_boundaries(300_000, 300_738, &boundaries);
    assert_eq!(
        i5_load_status_json(&ok_none),
        serde_json::json!({"state": "pass", "ok": true})
    );

    let ok_warn = PRODUCTION.check_i5_load_with_boundaries(499_500, 499_500 + PRODUCTION.d_offset, &boundaries);
    let warn_json = i5_load_status_json(&ok_warn);
    assert_eq!(warn_json["state"], "closing");
    assert_eq!(warn_json["ok"], true);
    assert!(warn_json["detail"].as_str().unwrap().contains("500000"));

    let err_v21 = PRODUCTION.check_i5_load_with_boundaries(
        V2_1_ACTIVATION_HEIGHT,
        V2_1_ACTIVATION_HEIGHT + PRODUCTION.d_offset,
        &boundaries,
    );
    let fail_json = i5_load_status_json(&err_v21);
    assert_eq!(fail_json["state"], "fail");
    assert_eq!(fail_json["ok"], false);
    assert!(fail_json["detail"].as_str().unwrap().contains("279370"));
}

// =========================================================================
// Review Fix 2: Bob new_bob creation gate across ETH / SOL / BTC
// =========================================================================

#[test]
fn f2_new_bob_refuses_future_boundary_across_eth_sol_btc_while_load_succeeds() {
    let secret = Secret::from_bytes(seq_bytes(0x56));
    let alice = addr(seq_bytes(0x42));
    let bob = addr(seq_bytes(0x62));
    let h_create = 499_950u64;
    let h_future = 500_000u64;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];
    let dir = tempfile::tempdir().unwrap();

    // --- 1. ETH SwapFile::new_bob_with_boundaries ---
    let eth_pub = SwapPublic::build_with_options(
        &secret,
        Variant::Raw,
        ProfileName::Sepolia,
        ContractVersion::V2,
        &alice,
        &bob,
        10_000_000,
        5_800,
        h_create,
        EthParams {
            chain_id: 11_155_111,
            contract: [0x11; 20],
            asset: EthAsset::Eth,
            token: None,
            amount_wei: 1_000_000_000_000_000,
            alice_receiver: [0x22; 20],
            bob_sender: [0x33; 20],
            lock_kind: LockKind::Poseidon,
            code_hash: None,
        },
    )
    .unwrap();
    let eth_terms = BobTerms {
        variant: Variant::Raw,
        profile: ProfileName::Sepolia,
        contract_version: ContractVersion::V2,
        lock_kind: LockKind::Poseidon,
        eth_asset: EthAsset::Eth,
        eth_token: None,
        bob_noid: bob,
        amount_micronoid: 10_000_000,
        eth_chain_id: 11_155_111,
        eth_contract: [0x11; 20],
        eth_code_hash: HTLC_POSEIDON_V2_CODE_HASH,
        eth_amount_wei: 1_000_000_000_000_000,
        bob_sender: [0x33; 20],
    };
    let eth_err = SwapFile::new_bob_with_boundaries(eth_pub.clone(), &eth_terms, None, 1_750_000_000, &boundaries)
        .expect_err("ETH new_bob must refuse bundle straddling future H");
    assert!(eth_err.to_string().contains("500000"), "{eth_err}");
    // Created before H was known -> saves and reloads cleanly via check_i5_load!
    let eth_bob = SwapFile::new_bob_with(eth_pub, &eth_terms, None, 1_750_000_000).unwrap();
    let eth_path = dir.path().join("bob-eth.swap.json");
    eth_bob.save(&eth_path).unwrap();
    let eth_reloaded = SwapFile::load(&eth_path).unwrap();
    assert!(eth_reloaded
        .public
        .check_i5_load_warning_with_boundaries(&boundaries)
        .unwrap()
        .is_some());

    // --- 2. SOL SolSwapFile::new_bob_with_boundaries ---
    let sol_prog = sol_htlc::encode_base58_32(&[0x44; 32]).as_str().to_string();
    let sol_alice = sol_htlc::encode_base58_32(&[0x55; 32]).as_str().to_string();
    let sol_bob_pk = sol_htlc::encode_base58_32(&[0x66; 32]).as_str().to_string();
    let sol_pub = SolSwapPublic::build_alice(
        &secret,
        SolProfileName::SolDevnet,
        SolAsset::Sol,
        100_000_000,
        &sol_prog,
        &sol_alice,
        &sol_bob_pk,
        None,
        &alice,
        &bob,
        10_000_000,
        5_800,
        h_create,
    )
    .unwrap();
    let sol_terms = SolBobTerms {
        profile: SolProfileName::SolDevnet,
        asset: SolAsset::Sol,
        amount_units: 100_000_000,
        amount_micronoid: 10_000_000,
        program_id: sol_prog,
        bob_noid: bob,
        bob_sender: sol_bob_pk,
        alice_receiver: Some(sol_alice),
        timelock: None,
    };
    let sol_err =
        SolSwapFile::new_bob_with_boundaries(sol_pub.clone(), Some(&sol_terms), 1_750_000_000, &boundaries)
            .expect_err("SOL new_bob must refuse bundle straddling future H");
    assert!(sol_err.to_string().contains("500000"), "{sol_err}");
    let sol_bob = SolSwapFile::new_bob(sol_pub, Some(&sol_terms), 1_750_000_000).unwrap();
    let sol_path = dir.path().join("bob-sol.sol.json");
    sol_bob.save(&sol_path).unwrap();
    let sol_reloaded = SolSwapFile::load(&sol_path).unwrap();
    assert!(sol_reloaded
        .public
        .check_i5_load_warning_with_boundaries(&boundaries)
        .unwrap()
        .is_some());

    // --- 3. BTC BtcSwapFile::new_bob_with_boundaries ---
    let alice_btc_pk = swap_cli::btckey::derive_compressed_pubkey(&seq_bytes(0x72)).unwrap();
    let bob_btc_pk = swap_cli::btckey::derive_compressed_pubkey(&seq_bytes(0x82)).unwrap();
    let btc_pub = BtcSwapPublic::build(BtcSwapBuildArgs {
        profile: BtcProfileName::BtcSignet,
        variant: Variant::Raw,
        contract_version: ContractVersion::V2,
        secret: &secret,
        alice_noid: &alice,
        bob_noid: &bob,
        amount_micronoid: 10_000_000,
        fee_estimate_1_1: 5_800,
        h_create,
        sats: 100_000,
        locktime: 250_000,
        alice_btc_pubkey: alice_btc_pk,
        bob_btc_pubkey: bob_btc_pk,
    })
    .unwrap();
    let btc_terms = BtcBobTerms {
        profile: BtcProfileName::BtcSignet,
        variant: Some(Variant::Raw),
        contract_version: Some(ContractVersion::V2),
        bob_noid: bob,
        amount_micronoid: 10_000_000,
        sats: 100_000,
        locktime: 250_000,
        alice_btc_pubkey: alice_btc_pk,
        bob_btc_pubkey: bob_btc_pk,
    };
    let btc_err = BtcSwapFile::new_bob_with_boundaries(
        btc_pub.clone(),
        &btc_terms,
        None,
        None,
        false,
        1_750_000_000,
        &boundaries,
    )
    .expect_err("BTC new_bob must refuse bundle straddling future H");
    assert!(btc_err.to_string().contains("500000"), "{btc_err}");
    let btc_bob = BtcSwapFile::new_bob(btc_pub, &btc_terms, None, None, false, 1_750_000_000).unwrap();
    let btc_path = dir.path().join("bob-btc.btc.json");
    btc_bob.save(&btc_path).unwrap();
    let btc_reloaded = BtcSwapFile::load(&btc_path).unwrap();
    assert!(btc_reloaded
        .public
        .check_i5_load_warning_with_boundaries(&boundaries)
        .unwrap()
        .is_some());
}

// =========================================================================
// Review Fix 4: Swap wallet SendRecord::last_valid_height clamping
// =========================================================================

#[test]
fn f4_wallet_send_record_clamps_last_valid_height_and_rebuilds_at_boundary() {
    let h_future: u64 = 500_000;
    let boundaries = [V2_1_ACTIVATION_HEIGHT, h_future];
    let child_height = 499_990u64;
    let anchor_height = params::epoch_anchor_height_for_child(child_height); // 499_968
    assert_eq!(anchor_height + B_EPOCH, 500_112);

    let rec = SendRecord {
        version: RECORD_VERSION,
        kind: SendKind::Fund,
        swap_digest: [0x11; 32],
        created_at: 1_750_000_000,
        txid: "aa".repeat(32),
        intent_hex: "00".repeat(32),
        epoch_anchor: [0x22; 32],
        anchor_height,
        child_height,
        inputs: vec![WalletSlot {
            slot_index: 1,
            amount: 10_000_000,
            creation_id: 1,
        }],
        target: addr(seq_bytes(0x33)).to_bech32(),
        amount: 10_000_000,
        fee: 5_800,
        output_slot: Some(2),
    };

    // Mainnet default (H = None): unchanged raw anchor_height + B_EPOCH.
    assert_eq!(rec.last_valid_height(), 500_112);
    // With future boundary H = 500_000: clamped to H - 1 = 499_999.
    assert_eq!(rec.last_valid_height_with_boundaries(&boundaries), h_future - 1);
    assert_eq!(
        rec.final_after_tip_with_boundaries(&boundaries),
        (h_future - 1) + NOID_FINALITY_DEPTH
    );

    // Unspent inputs: Resend while tip + 1 <= H - 1, Rebuild once tip + 1 >= H!
    assert_eq!(
        next_step_with_boundaries(&rec, h_future - 2, true, None, &boundaries),
        Next::Resend
    );
    assert_eq!(
        next_step_with_boundaries(&rec, h_future - 1, true, None, &boundaries),
        Next::Rebuild
    );
    assert_eq!(
        next_step_with_boundaries(&rec, h_future, true, None, &boundaries),
        Next::Rebuild
    );

    // Spent inputs: Wait until clamped final_after_tip ((H - 1) + 18), then Judge.
    let clamped_final = (h_future - 1) + NOID_FINALITY_DEPTH;
    assert_eq!(
        next_step_with_boundaries(&rec, clamped_final - 1, false, None, &boundaries),
        Next::Wait {
            until_tip: clamped_final
        }
    );
    assert_eq!(
        next_step_with_boundaries(&rec, clamped_final, false, None, &boundaries),
        Next::Judge
    );

    // A record built at or after H is NOT clamped.
    let mut post_rec = rec;
    post_rec.child_height = h_future;
    assert_eq!(post_rec.last_valid_height_with_boundaries(&boundaries), 500_112);
}
