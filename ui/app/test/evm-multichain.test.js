"use strict";
/*
 * Multi-EVM support test suite for ui/app (Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain + testnets).
 * Verifies 100% parity with eth/scripts/evm-chains.js, fail-closed null mainnet pins, 6-dec & 18-dec ERC-20 math,
 * backwards-compatible settings migration, cross-chain mismatch refusal, per-chain gas/margin bounds, and BSC custodian notices.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const evmChains = require("../../../eth/scripts/evm-chains");
const swapform = require("../lib/swapform");
const invitation = require("../lib/invitation");
const marketref = require("../lib/marketref");
const orderbook = require("../lib/orderbook");
const orderbookView = require("../lib/orderbook-view");
const programsettings = require("../lib/programsettings");
const production = require("../lib/production");
const runsettings = require("../lib/runsettings");
const launchfacts = require("../lib/launchfacts");
const phases = require("../lib/phases");
const gate = require("../lib/gate");
const needtext = require("../lib/needtext");
const viewmodel = require("../lib/viewmodel");
const autopilot = require("../lib/autopilot");
const quit = require("../../../desktop/lib/quit");
const commonSteps = require("../lib/steps/common");
const { createWatch } = require("../lib/steps/watch");
const { ActionRunner } = require("../lib/actions");
const { SwapSet } = require("../lib/swapset");
const { BoardHost } = require("../lib/board/host");
const { createRestorer } = require("../lib/restore");
const backupset = require("../lib/backupset");
const toolhash = require("../lib/toolhash");
const note = require("../lib/board/note");
const { mine } = require("../lib/board/pow");
const releaseScope = require("../release-scope");

const BOB_NOID = "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk";
const ALICE_NOID = "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2";
const BOB_ETH = "0x1111111111111111111111111111111111111111";
const ALICE_ETH = "0x2222222222222222222222222222222222222222";
const TEST_HTLC = "0x3333333333333333333333333333333333333333";
const TEST_ERC20_HTLC = "0x4444444444444444444444444444444444444444";
const TEST_MOCK_TOKEN = "0x5555555555555555555555555555555555555555";
const RUN_ID = "0123456789abcdef0123456789abcdef";

const NEW_MAINNETS = ["base", "optimism", "arbitrum", "polygon", "bsc"];
const NEW_TESTNETS = ["base-sepolia", "optimism-sepolia", "arbitrum-sepolia", "polygon-amoy", "bsc-testnet"];
const ALL_MAINNETS = ["production", ...NEW_MAINNETS];
const PINNED_L1_NATIVE = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const PINNED_MULTI_NATIVE = "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733";
const PINNED_MULTI_ERC20 = "0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8";
const EXPECTED_MAINNET_RPCS = {
  base: { rpc: "https://base-rpc.publicnode.com", rpc2: "https://base.gateway.tenderly.co" },
  optimism: { rpc: "https://mainnet.optimism.io", rpc2: "https://optimism-rpc.publicnode.com" },
  arbitrum: { rpc: "https://arb1.arbitrum.io/rpc", rpc2: "https://arbitrum.gateway.tenderly.co" },
  polygon: { rpc: "https://polygon-bor-rpc.publicnode.com", rpc2: "https://polygon.gateway.tenderly.co" },
  bsc: { rpc: "https://bsc-rpc.publicnode.com", rpc2: "https://bnb.gateway.tenderly.co" },
};

function baseRunFields(overrides = {}) {
  const profile = overrides.profile || "sepolia";
  const prof = swapform.PROGRAM_PROFILES[profile];
  const isMain = swapform.isMainnetProfile(profile);
  const isLegacy = prof.fee_model === "legacy_gas_price";
  return {
    v: 1,
    run_id: RUN_ID,
    role: "bob",
    profile,
    chain_id: prof.chain,
    contract: TEST_HTLC,
    lock_kind: "poseidon",
    variant: "raw",
    contract_version: 1,
    amount_micronoid: "5000000",
    amount_wei: "1000000000000000",
    alice_noid: null,
    bob_noid: BOB_NOID,
    alice_eth: null,
    bob_eth: null,
    noid_payout: null,
    eth_payout: BOB_ETH,
    noid_rpc: "http://127.0.0.1:9601",
    noid_rpc2: null,
    noid_rpc2_remote: false,
    eth_rpc: "https://rpc1.example.net",
    eth_rpc2: isMain ? "https://rpc2.example.net" : null,
    eth_rpc2_remote: false,
    single_node_ok: !isMain,
    rpc_timeout_s: 60,
    gas_price_gwei: isMain ? (profile === "polygon" ? "100" : isLegacy ? "5" : "1") : null,
    priority_fee_gwei: isMain ? (profile === "polygon" ? "30" : isLegacy ? null : "0.05") : null,
    deploy_block: null,
    eth_start_margin: runsettings.ethStartMarginFor(profile),
    hc_lead: 50,
    lock_precheck_timeout_s: null,
    handover: null,
    alert_url: null,
    ...overrides,
  };
}

// =================================================================================================
// 1. swapform.js — byte-for-byte parity with eth/scripts/evm-chains.js + fail-closed null pins
// =================================================================================================

test("swapform.js matches eth/scripts/evm-chains.js byte-for-byte across all 13 EVM profiles", () => {
  assert.equal(
    swapform.HTLC_POSEIDON_ERC20_V2_CODE_HASH,
    "0x3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3",
  );
  for (const [profile, chain] of Object.entries(evmChains.EVM_CHAINS)) {
    const p = swapform.PROGRAM_PROFILES[profile];
    assert.ok(p, `PROGRAM_PROFILES has ${profile}`);
    assert.equal(BigInt(p.chain), chain.chainId, `${profile} chainId`);
    assert.equal(p.mainnet, chain.isMainnet, `${profile} isMainnet`);
    assert.equal(p.native_asset, chain.nativeSymbol, `${profile} nativeSymbol`);
    assert.equal(p.fee_model, chain.feeModel, `${profile} feeModel`);
    assert.equal(p.erc20_decimals, chain.defaultErc20Decimals, `${profile} erc20Decimals`);
    assert.equal(p.max_eth_wei, chain.maxNativeWei, `${profile} maxNativeWei`);
    assert.equal(p.erc20_contract, chain.erc20Contract, `${profile} erc20Contract`);
    assert.equal(swapform.nativeAssetOf(profile), chain.nativeSymbol);
    assert.equal(swapform.erc20DecimalsOf(profile), chain.defaultErc20Decimals);
    assert.equal(swapform.isMainnetProfile(profile), chain.isMainnet);
    assert.equal(swapform.isMainnetChain(p.chain), chain.isMainnet);

    // Every allowlisted token in evm-chains.js matches ASSET_SPECS byte-for-byte
    for (const [symLower, tok] of Object.entries(chain.tokens)) {
      const sym = symLower.toUpperCase();
      const spec = swapform.assetSpecFor(profile, sym);
      assert.ok(spec, `${profile}.${sym} spec exists`);
      assert.equal(spec.token, tok.address, `${profile}.${sym} address`);
      assert.equal(spec.decimals, tok.decimals, `${profile}.${sym} decimals`);
      assert.equal(spec.maxBaseUnits, chain.maxErc20Units, `${profile}.${sym} maxBaseUnits`);
      assert.equal(
        spec.codeHash,
        chain.erc20Contract === "v2"
          ? swapform.HTLC_POSEIDON_ERC20_V2_CODE_HASH
          : swapform.HTLC_POSEIDON_ERC20_CODE_HASH,
        `${profile}.${sym} codeHash`,
      );
    }
  }

  // Exact eth_start_margin values
  assert.equal(swapform.PROGRAM_PROFILES.production.eth_start_margin, 2400);
  assert.equal(swapform.PROGRAM_PROFILES.sepolia.eth_start_margin, 2400);
  assert.equal(swapform.PROGRAM_PROFILES.rehearsal.eth_start_margin, 2400);
  assert.equal(swapform.PROGRAM_PROFILES.base.eth_start_margin, 1500);
  assert.equal(swapform.PROGRAM_PROFILES.optimism.eth_start_margin, 1500);
  assert.equal(swapform.PROGRAM_PROFILES.polygon.eth_start_margin, 1500);
  assert.equal(swapform.PROGRAM_PROFILES.arbitrum.eth_start_margin, 4000);
  assert.equal(swapform.PROGRAM_PROFILES.bsc.eth_start_margin, 1500);

  // MAINNET_PROFILES & MAINNET_CHAIN_IDS helpers
  assert.deepEqual([...swapform.MAINNET_PROFILES].sort(), ALL_MAINNETS.slice().sort());
  assert.deepEqual([...swapform.MAINNET_CHAIN_IDS].sort((a, b) => a - b), [1, 10, 56, 137, 8453, 42161]);
});

test("swapform.js mainnet pins: L1/sepolia unchanged, all 5 deployed EVM mainnets pinned and strictly non-overridable by settings", () => {
  assert.equal(swapform.PINNED_CONTRACT.production, "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70");
  assert.equal(swapform.PINNED_ERC20_CONTRACT.production, "0x921f6A054D99cAf681D74Ca1508476B914F98507");
  assert.equal(swapform.PINNED_CONTRACT.sepolia, "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF");
  assert.equal(swapform.PINNED_ERC20_CONTRACT.sepolia, "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33");

  for (const prof of NEW_MAINNETS) {
    const cid = String(swapform.PROGRAM_PROFILES[prof].chain);
    const attackerSettings = {
      board: {
        pinned_htlc: { [cid]: TEST_HTLC },
        pinned_htlc_erc20: { [cid]: TEST_ERC20_HTLC },
      },
    };
    const nativeSym = swapform.nativeAssetOf(prof);
    assert.equal(swapform.PINNED_CONTRACT[prof], PINNED_MULTI_NATIVE, `${prof} native pin`);
    assert.equal(swapform.PINNED_ERC20_CONTRACT[prof], PINNED_MULTI_ERC20, `${prof} ERC-20 pin`);
    assert.equal(swapform.programPinFor(prof, attackerSettings), PINNED_MULTI_NATIVE, `${prof} native pin ignores settings override`);
    assert.equal(swapform.programPinFor(prof, attackerSettings, nativeSym), PINNED_MULTI_NATIVE, `${prof} ${nativeSym} pin ignores settings override`);
    assert.equal(swapform.programPinFor(prof, attackerSettings, "USDC"), PINNED_MULTI_ERC20, `${prof} USDC pin ignores settings override`);
    assert.equal(swapform.assetSpecFor(prof, nativeSym).pinnedContract, PINNED_MULTI_NATIVE);
    assert.equal(swapform.assetSpecFor(prof, "USDC").pinnedContract, PINNED_MULTI_ERC20);
  }

  for (const prof of NEW_TESTNETS) {
    assert.equal(swapform.PINNED_CONTRACT[prof], null, `${prof} testnet native pin stays null`);
    assert.equal(swapform.PINNED_ERC20_CONTRACT[prof], null, `${prof} testnet ERC-20 pin stays null`);
  }

  // Testnets allow settings override (bsc-testnet supports native BNB only — no phantom ERC-20 tokens)
  const bscTestSettings = { board: { pinned_htlc: { "97": TEST_HTLC }, pinned_htlc_erc20: { "97": TEST_ERC20_HTLC } } };
  assert.equal(swapform.programPinFor("bsc-testnet", bscTestSettings, "BNB"), TEST_HTLC);
  assert.equal(swapform.programPinFor("bsc-testnet", bscTestSettings, "USDT"), null);
  assert.equal(swapform.programPinFor("bsc-testnet", bscTestSettings, "USDC"), null);
  assert.deepEqual(swapform.PROGRAM_PROFILES["bsc-testnet"].assets, ["BNB"]);
  assert.deepEqual(Object.keys(swapform.ASSET_SPECS["bsc-testnet"]), ["BNB"]);
  assert.equal(swapform.PROGRAM_PROFILES["bsc-testnet"].max_eth_wei, 50_000_000_000_000_000n);
  const baseSepSettings = { board: { pinned_htlc: { "84532": TEST_HTLC }, pinned_htlc_erc20: { "84532": TEST_ERC20_HTLC } } };
  assert.equal(swapform.programPinFor("base-sepolia", baseSepSettings, "ETH"), TEST_HTLC);
  assert.equal(swapform.programPinFor("base-sepolia", baseSepSettings, "USDC"), TEST_ERC20_HTLC);
});

// =================================================================================================
// 2. invitation.js — Multi-EVM round-trips, 18-dec BSC USDT/USDC, POL/BNB native, fail-closed mainnets
// =================================================================================================

test("invitation.js round-trips across Base/OP/Arbitrum/Polygon/BSC testnets including 18-dec BSC USDT/USDC", () => {
  // Native ETH-based L2 testnets (8-key backward-compatible fields)
  for (const profile of ["base-sepolia", "optimism-sepolia", "arbitrum-sepolia"]) {
    const settings = {
      role: "bob",
      profile,
      contract: TEST_HTLC,
      contract_version: 1,
      amount_micronoid: "10000000",
      amount_wei: "5000000000000000",
      bob_noid: BOB_NOID,
    };
    const code = invitation.encodeCode(settings, BOB_ETH);
    const dec = invitation.parseCode(code);
    assert.equal(dec.ok, true, `${profile} native decode: ${JSON.stringify(dec)}`);
    assert.equal(dec.fields.profile, profile);
    assert.equal(dec.fields.eth_amount, "0.005");
    assert.equal("eth_asset" in dec.fields, false, `${profile} keeps 8-key ETH-native fields`);
  }

  // Native POL (Polygon Amoy) and native BNB (BSC Testnet)
  for (const [profile, asset, wei, expectedDec] of [
    ["polygon-amoy", "POL", (25n * 10n ** 18n).toString(), "25"],
    ["bsc-testnet", "BNB", (5n * 10n ** 16n).toString(), "0.05"],
  ]) {
    const settings = {
      role: "bob",
      profile,
      contract: TEST_HTLC,
      contract_version: 1,
      amount_micronoid: "10000000",
      amount_wei: wei,
      bob_noid: BOB_NOID,
    };
    const code = invitation.encodeCode(settings, BOB_ETH);
    const dec = invitation.parseCode(code);
    assert.equal(dec.ok, true, `${profile} ${asset} decode: ${JSON.stringify(dec)}`);
    assert.equal(dec.fields.profile, profile);
    assert.equal(dec.fields.eth_asset, asset);
    assert.equal(dec.fields.eth_amount, expectedDec);
  }

  // 6-dec USDC on Base Sepolia, Optimism Sepolia, Arbitrum Sepolia, Polygon Amoy
  for (const profile of ["base-sepolia", "optimism-sepolia", "arbitrum-sepolia", "polygon-amoy"]) {
    const spec = swapform.assetSpecFor(profile, "USDC");
    const settings = {
      v: 2,
      role: "bob",
      profile,
      eth_asset: "USDC",
      eth_token: spec.token,
      eth_token_amount: "12500000",
      contract: TEST_ERC20_HTLC,
      contract_version: 1,
      amount_micronoid: "10000000",
      bob_noid: BOB_NOID,
    };
    const code = invitation.encodeCode(settings, BOB_ETH);
    const dec = invitation.parseCode(code);
    assert.equal(dec.ok, true, `${profile} USDC decode: ${JSON.stringify(dec)}`);
    assert.equal(dec.fields.eth_asset, "USDC");
    assert.equal(dec.fields.token_amount, "12.5");
  }

  // MED #9: bsc-testnet has no allowlisted ERC-20 tokens (refuses USDT/USDC invitations)
  for (const asset of ["USDT", "USDC"]) {
    const rawPayload = {
      kind: invitation.KIND,
      v: 2,
      network: "bsc-testnet",
      asset,
      token: TEST_MOCK_TOKEN,
      contract: TEST_ERC20_HTLC,
      contract_version: 1,
      noid_micronoid: "10000000",
      token_amount: "12500000000000000000",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    };
    assert.equal(invitation.parse(JSON.stringify(rawPayload)).ok, false, `bsc-testnet must reject ${asset} invitation`);
  }

  // fromDecimal / toDecimal exact round-trips for 6 and 18 decimals
  assert.equal(invitation.fromDecimal("12.5", 6), "12500000");
  assert.equal(invitation.fromDecimal("2500", 18), "2500000000000000000000");
  assert.equal(invitation.toDecimal("2500000000000000000000", 18), "2500");
  assert.equal(invitation.fromDecimal("0.000000000000000001", 18), "1");
  assert.equal(invitation.fromDecimal("0", 18), null);
  assert.equal(invitation.fromDecimal("1.1234567", 6), null);
});

test("invitation.js round-trips across all 5 pinned EVM mainnets and fails closed on wrong contract or unpinned foreign tokens", () => {
  for (const profile of NEW_MAINNETS) {
    const nativeSym = swapform.nativeAssetOf(profile);
    // Pinned native invitation succeeds
    const okNative = invitation.encodeCode(
      {
        role: "bob",
        profile,
        contract: PINNED_MULTI_NATIVE,
        contract_version: 1,
        amount_micronoid: "5000000",
        amount_wei: "1000000000000000",
        bob_noid: BOB_NOID,
      },
      BOB_ETH,
    );
    const decNative = invitation.parseCode(okNative);
    assert.equal(decNative.ok, true, `${profile} pinned native invite succeeds: ${JSON.stringify(decNative)}`);
    assert.equal(decNative.fields.profile, profile);
    assert.equal(decNative.fields.contract, PINNED_MULTI_NATIVE);
    if (nativeSym !== "ETH") assert.equal(decNative.fields.eth_asset, nativeSym);

    // Wrong contract override on native mainnet fails closed
    const badNativePayload = {
      kind: invitation.KIND,
      v: 1,
      network: profile,
      contract: TEST_HTLC,
      contract_version: 1,
      noid_micronoid: "5000000",
      eth_wei: "1000000000000000",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    };
    assert.equal(invitation.parse(JSON.stringify(badNativePayload)).ok, false, `${profile} wrong native contract must fail closed`);
    assert.equal(
      invitation.parse(JSON.stringify({ ...badNativePayload, contract: PINNED_MULTI_ERC20 })).ok,
      false,
      `${profile} ERC-20 pin used for native swap must fail closed`,
    );

    // Pinned ERC-20 USDC invitation succeeds (including 18-dec BSC USDC)
    const usdcSpec = swapform.assetSpecFor(profile, "USDC");
    const tokenAmt = usdcSpec.decimals === 18 ? "10000000000000000000" : "10000000";
    const okErc20 = invitation.encodeCode(
      {
        v: 2,
        role: "bob",
        profile,
        eth_asset: "USDC",
        eth_token: usdcSpec.token,
        eth_token_amount: tokenAmt,
        contract: PINNED_MULTI_ERC20,
        contract_version: 1,
        amount_micronoid: "5000000",
        bob_noid: BOB_NOID,
      },
      BOB_ETH,
    );
    const decErc20 = invitation.parseCode(okErc20);
    assert.equal(decErc20.ok, true, `${profile} pinned USDC invite succeeds: ${JSON.stringify(decErc20)}`);
    assert.equal(decErc20.fields.eth_asset, "USDC");
    assert.equal(decErc20.fields.token_amount, "10");
    assert.equal(decErc20.fields.contract, PINNED_MULTI_ERC20);

    // Wrong ERC-20 contract override & unpinned foreign token address fail closed
    const badErc20Payload = {
      kind: invitation.KIND,
      v: 2,
      network: profile,
      asset: "USDC",
      token: usdcSpec.token,
      contract: TEST_ERC20_HTLC,
      contract_version: 1,
      noid_micronoid: "5000000",
      token_amount: tokenAmt,
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    };
    assert.equal(invitation.parse(JSON.stringify(badErc20Payload)).ok, false, `${profile} wrong ERC-20 contract must fail closed`);
    assert.equal(
      invitation.parse(JSON.stringify({ ...badErc20Payload, contract: PINNED_MULTI_NATIVE })).ok,
      false,
      `${profile} native pin used for ERC-20 swap must fail closed`,
    );
    assert.equal(
      invitation.parse(JSON.stringify({ ...badErc20Payload, contract: PINNED_MULTI_ERC20, token: TEST_MOCK_TOKEN })).ok,
      false,
      `${profile} unpinned foreign token must fail closed`,
    );
  }
});

// =================================================================================================
// 3. marketref.js & orderbook.js — pol_usd/bnb_usd, multi-EVM CHAIN_SPECS, 18-dec refPriceFromMarketRef
// =================================================================================================

test("marketref.js validates optional pol_usd and bnb_usd while remaining backward-compatible when omitted", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const baseSnap = {
    v: 1,
    generated_at: "2026-12-06T11:55:00Z",
    eth_usd: 3200,
    noid_usd: 0.5,
    noid_usd_venue: "SmallEx",
    noid_volume_24h_usd: 25000,
    noid_price_ts: "2026-12-06T11:55:00Z",
    noid_price_stale: false,
  };
  const omitted = marketref.parse(JSON.stringify(baseSnap), now);
  assert.equal(omitted.ok, true);
  assert.equal("pol_usd" in omitted.ref, false);
  assert.equal("bnb_usd" in omitted.ref, false);

  const withMulti = marketref.parse(JSON.stringify({ ...baseSnap, pol_usd: 0.5, bnb_usd: 600 }), now);
  assert.equal(withMulti.ok, true);
  assert.equal(withMulti.ref.pol_usd, 0.5);
  assert.equal(withMulti.ref.bnb_usd, 600);

  // Invalid pol_usd / bnb_usd rejected
  assert.deepEqual(marketref.parse(JSON.stringify({ ...baseSnap, pol_usd: -1 }), now), { ok: false, why: "bad_pol" });
  assert.deepEqual(marketref.parse(JSON.stringify({ ...baseSnap, pol_usd: "0.5" }), now), { ok: false, why: "bad_pol" });
  assert.deepEqual(marketref.parse(JSON.stringify({ ...baseSnap, bnb_usd: 0 }), now), { ok: false, why: "bad_bnb" });

  // View formatting for POL & BNB
  const vPol = marketref.view(withMulti.ref, now, 1, { asset: "POL" });
  assert.equal(vPol.state, "ok");
  assert.match(vPol.ref_line, /1 POL ≈ 1 NOID/);
  const vBnb = marketref.view(withMulti.ref, now, 1200, { asset: "BNB" });
  assert.equal(vBnb.state, "ok");
  assert.match(vBnb.ref_line, /1 BNB ≈ 1,200 NOID/);
});

test("orderbook.js & orderbook-view.js Multi-EVM CHAIN_SPECS, pinned mainnets, POL/BNB display, 18-dec BSC refPriceFromMarketRef, and Binance-Peg warning", () => {
  for (const chain of NEW_MAINNETS) {
    const spec = orderbook.CHAIN_SPECS[chain];
    assert.ok(spec, `CHAIN_SPECS has ${chain}`);
    assert.equal(Object.getPrototypeOf(spec.networks), null);
    assert.equal(Object.isFrozen(spec.networks), true);
    assert.equal(spec.networks.mainnet.pinnedContract, PINNED_MULTI_NATIVE);
    assert.equal(spec.networks.mainnet.pinnedErc20Contract, PINNED_MULTI_ERC20);

    // Pinned mainnet resolves cleanly for native + USDC
    const nativeSym = swapform.nativeAssetOf(chain);
    const resNative = orderbook.resolveOrderSpec(chain, "mainnet", nativeSym);
    assert.equal(resNative.ok, true, `${chain} native mainnet resolves`);
    const resUsdc = orderbook.resolveOrderSpec(chain, "mainnet", "USDC");
    assert.equal(resUsdc.ok, true, `${chain} USDC mainnet resolves`);

    // Wrong asset for chain still fails closed (e.g. USDT on Base, ETH on Polygon/BSC)
    if (chain === "base") {
      assert.equal(orderbook.resolveOrderSpec("base", "mainnet", "USDT").ok, false);
    }
    if (chain === "polygon" || chain === "bsc") {
      assert.equal(orderbook.resolveOrderSpec(chain, "mainnet", "ETH").ok, false);
    }

    // Valid pinned mainnet order preview & invite cross-check succeed; address collision with pinned contracts fails closed
    const nativePreview = orderbook.previewOrder({
      side: "buy-noid",
      chain,
      network: "mainnet",
      asset: nativeSym,
      noid_micro: "10000000",
      quote_units: "1000000000000000",
      maker_noid: BOB_NOID,
      maker_quote_addr: BOB_ETH,
      contract_version: 1,
    });
    assert.ok(nativePreview && typeof nativePreview.digest === "string");
    assert.throws(
      () =>
        orderbook.previewOrder({
          side: "buy-noid",
          chain,
          network: "mainnet",
          asset: nativeSym,
          noid_micro: "10000000",
          quote_units: "1000000000000000",
          maker_noid: BOB_NOID,
          maker_quote_addr: PINNED_MULTI_NATIVE,
          contract_version: 1,
        }),
      /pinned HTLC/i,
    );
  }

  // orderbook-view.js cleanly supports POL and BNB in buildOrderbookView & parseMakerQuotesJson + Binance-Peg advisory
  const nowSec = 1_800_000_000;
  const polView = orderbookView.buildOrderbookView(
    {
      chain: "polygon",
      network: "mainnet",
      asset: "POL",
      now: nowSec,
      bids: [
        {
          id: "a".repeat(64),
          pubkey: "b".repeat(64),
          d: "c".repeat(32),
          side: "buy-noid",
          chain: "polygon",
          network: "mainnet",
          asset: "POL",
          contract_version: 1,
          noid_micro: 10_000_000n,
          quote_units: 20n * 10n ** 18n,
          maker_noid: BOB_NOID,
          maker_quote_addr: BOB_ETH,
          created_at: nowSec - 10,
          expiration: nowSec + 3600,
          pow_bits: 18,
        },
      ],
      asks: [],
      totalBidNoidMicro: 10_000_000n,
      totalAskNoidMicro: 0n,
    },
    { now: nowSec },
  );
  assert.equal(polView.pair.symbol, "NOID/POL");
  assert.equal(polView.sides.bids[0].quote_display, "20");
  assert.match(polView.sides.bids[0].summary, /20 POL/);

  const bscUsdtView = orderbookView.buildOrderbookView(
    { chain: "bsc", network: "mainnet", asset: "USDT", now: nowSec, bids: [], asks: [], totalBidNoidMicro: 0n, totalAskNoidMicro: 0n },
    { now: nowSec },
  );
  assert.ok(bscUsdtView.warnings.some((w) => /Binance-Peg/i.test(w)), "orderbook-view emits Binance-Peg advisory on BSC USDT");

  const makerRes = orderbookView.parseMakerQuotesJson({
    version: 1,
    mode: "dry-run",
    simulated: true,
    generated_at: nowSec,
    halted: false,
    halt_reasons: [],
    withdraw_quote_ids: [],
    quotes: [
      {
        quote_id: "q-pol-1",
        side: "buy-noid",
        chain: "polygon",
        network: "mainnet",
        asset: "pol",
        noid_micro: "10000000",
        quote_units: (25n * 10n ** 18n).toString(),
        tier_index: 0,
        tier_usd_cents: "1000",
        eff_price_e8: "50000000",
        expires_at: nowSec + 600,
      },
      {
        quote_id: "q-bnb-1",
        side: "sell-noid",
        chain: "bsc",
        network: "mainnet",
        asset: "bnb",
        noid_micro: "10000000",
        quote_units: (1n * 10n ** 17n).toString(),
        tier_index: 0,
        tier_usd_cents: "1000",
        eff_price_e8: "50000000",
        expires_at: nowSec + 600,
      },
    ],
  });
  assert.equal(makerRes.ok, true, JSON.stringify(makerRes));
  assert.equal(makerRes.data.quotes[0].asset, "POL");
  assert.equal(makerRes.data.quotes[1].asset, "BNB");

  // BSC mainnet USDT/USDC specs carry 18 decimals
  assert.equal(orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.USDT.decimals, 18);
  assert.equal(orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.USDC.decimals, 18);
  assert.equal(orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.BNB.decimals, 18);
  assert.equal(orderbook.CHAIN_SPECS.polygon.networks.mainnet.assets.POL.decimals, 18);

  // refPriceFromMarketRef uses assetSpec.decimals (18-dec BSC vs 6-dec ETH/L2)
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const ref = {
    eth_usd: 3200,
    pol_usd: 0.5,
    bnb_usd: 600,
    noid_usd: 0.5,
    venue: "SmallEx",
    volume: 25000,
    generated_ms: nowMs - 60_000,
    noid_ts_ms: nowMs - 60_000,
    noid_stale: false,
  };
  const ethUsdtRef = orderbook.refPriceFromMarketRef(ref, { asset: "USDT", chain: "eth", network: "mainnet", nowMs });
  assert.equal(ethUsdtRef.ok, true);
  assert.equal(ethUsdtRef.refPriceScaled, 500_000n, "6-dec USDT: 0.50 USD -> 500,000 base units per NOID");

  const bscUsdtRef = orderbook.refPriceFromMarketRef(ref, { asset: "USDT", chain: "bsc", network: "mainnet", nowMs });
  assert.equal(bscUsdtRef.ok, true);
  assert.equal(bscUsdtRef.refPriceScaled, 500_000_000_000_000_000n, "18-dec BSC USDT: 0.50 USD -> 0.5 * 10^18 base units per NOID");

  const bscViaSpec = orderbook.refPriceFromMarketRef(ref, {
    asset: "USDC",
    assetSpec: orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.USDC,
    nowMs,
  });
  assert.equal(bscViaSpec.ok, true);
  assert.equal(bscViaSpec.refPriceScaled, 500_000_000_000_000_000n);

  const polRef = orderbook.refPriceFromMarketRef(ref, { asset: "POL", nowMs });
  assert.equal(polRef.ok, true);
  assert.equal(polRef.refPriceScaled, 1_000_000_000_000_000_000n, "0.50 / 0.50 = 1 POL = 10^18 wei per NOID");

  const bnbRef = orderbook.refPriceFromMarketRef(ref, { asset: "BNB", nowMs });
  assert.equal(bnbRef.ok, true);
  assert.equal(bnbRef.refPriceScaled, 833_333_333_333_333n, "0.50 / 600 BNB per NOID");

  // MED #9: BSC Testnet only supports native BNB (no phantom USDT/USDC)
  assert.equal(orderbook.resolveOrderSpec("bsc", "testnet", "USDT").ok, false);
  assert.equal(orderbook.resolveOrderSpec("bsc", "testnet", "USDC").ok, false);
  const bnbPreview = orderbook.previewOrder({
    side: "buy-noid",
    chain: "bsc",
    network: "testnet",
    asset: "BNB",
    noid_micro: "10000000",
    quote_units: "50000000000000000", // 0.05 BNB
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_ETH,
    contract_version: 1,
  });
  assert.ok(bnbPreview && typeof bnbPreview.digest === "string");
  assert.equal(orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.USDT.issuer, "Binance-Peg");
  assert.equal(orderbook.CHAIN_SPECS.bsc.networks.mainnet.assets.USDC.issuer, "Binance-Peg");
});

// =================================================================================================
// 4. programsettings.js — backwards-compatible migration of legacy settings.json
// =================================================================================================

test("programsettings.js wires live-tested dual public HTTPS RPC defaults and backfills legacy settings.json", () => {
  const defs = programsettings.defaults();
  assert.deepEqual(programsettings.validate(defs), {});
  for (const p of NEW_MAINNETS) {
    assert.deepEqual(defs.eth[p], EXPECTED_MAINNET_RPCS[p], `${p} default dual HTTPS RPC pair`);
  }
  for (const p of NEW_TESTNETS) {
    assert.deepEqual(defs.eth[p], { rpc: null, rpc2: null }, `${p} testnet default remains null`);
  }

  // Legacy 3-profile settings.json (missing Multi-EVM profiles)
  const legacy = programsettings.defaults();
  for (const p of [...NEW_MAINNETS, ...NEW_TESTNETS]) delete legacy.eth[p];
  assert.deepEqual(Object.keys(legacy.eth).sort(), ["production", "rehearsal", "sepolia"]);
  assert.deepEqual(programsettings.validate(legacy), {});

  const loaded = programsettings.parseValid(JSON.stringify(legacy));
  for (const p of NEW_MAINNETS) {
    assert.deepEqual(loaded.eth[p], EXPECTED_MAINNET_RPCS[p], `${p} auto-backfilled to dual HTTPS RPCs`);
  }
  for (const p of NEW_TESTNETS) {
    assert.deepEqual(loaded.eth[p], { rpc: null, rpc2: null }, `${p} auto-backfilled to null`);
  }

  // Pre-pinning settings.json with { rpc: null, rpc2: null } on mainnets backfills to live-tested defaults, while custom RPCs are preserved
  const prePin = programsettings.defaults();
  for (const p of NEW_MAINNETS) prePin.eth[p] = { rpc: null, rpc2: null };
  prePin.eth.base = { rpc: "https://custom-base1.example", rpc2: "https://custom-base2.example" };
  const migrated = programsettings.parseValid(JSON.stringify(prePin));
  assert.deepEqual(migrated.eth.base, { rpc: "https://custom-base1.example", rpc2: "https://custom-base2.example" });
  for (const p of ["optimism", "arbitrum", "polygon", "bsc"]) {
    assert.deepEqual(migrated.eth[p], EXPECTED_MAINNET_RPCS[p], `${p} null-pair migrated to dual HTTPS RPCs`);
  }

  // Identical rpc/rpc2 or bad URL fails
  const dup = structuredClone(loaded);
  dup.eth.base.rpc2 = "https://base-rpc.publicnode.com/path";
  assert.ok(programsettings.validate(dup)["eth.base.rpc2"]);
});

// =================================================================================================
// 5. production.js — exact (profile, chain_id) enforcement prevents cross-chain mixing
// =================================================================================================

test("production.js enforces exact (profile, chain_id) match across mainnets so Base and Arbitrum can never mix", () => {
  const run = (terms, tick) => ({ terms, roles: { alice: null, bob: tick ? { tick } : null } });
  const base = { profile: "base", chain_id: 8453 };
  const arb = { profile: "arbitrum", chain_id: 42161 };
  const poly = { profile: "polygon", chain_id: 137 };
  const bsc = { profile: "bsc", chain_id: 56 };

  // Exact matches pass
  assert.equal(production.programNetworkReason(base, run({ profile: "base", profile_explicit: true, chain_id: 8453 }, { eth: { chain_id: 8453 } })), null);
  assert.equal(production.programNetworkReason(arb, run({ profile: "arbitrum", profile_explicit: true, chain_id: 42161 }, { eth: { chain_id: 42161 } })), null);

  // Cross-mainnet mismatches refused
  assert.equal(production.programNetworkReason(base, run({ profile: "arbitrum", profile_explicit: true, chain_id: 42161 }, null)), production.MIXED_TEXT);
  assert.equal(production.programNetworkReason(base, run(null, { eth: { chain_id: 42161 } })), production.MIXED_TEXT);
  assert.equal(production.programNetworkReason(base, run(null, { eth: { chain_id: 1 } })), production.MIXED_TEXT);
  assert.equal(production.programNetworkReason(poly, run(null, { swap_terms: { eth: { chain_id: 56 } } })), production.MIXED_TEXT);
  assert.equal(production.programNetworkReason(bsc, run({ profile: "production", profile_explicit: true, chain_id: 56 }, null)), production.MIXED_TEXT);

  // Testnet with any mainnet chain id refused
  assert.equal(production.programNetworkReason({ profile: "sepolia", chain_id: 11155111 }, run(null, { eth: { chain_id: 8453 } })), production.MIXED_TEXT);
  assert.equal(production.programNetworkReason({ profile: "base-sepolia", chain_id: 84532 }, run(null, { eth: { chain_id: 8453 } })), production.MIXED_TEXT);

  // viewmodel.isProduction detects all 6 mainnets
  for (const prof of ALL_MAINNETS) {
    assert.equal(viewmodel.isProduction({ profile: prof, profile_explicit: true }, null), true, `isProduction profile ${prof}`);
    assert.equal(viewmodel.isProduction(null, { eth: { chain_id: swapform.PROGRAM_PROFILES[prof].chain } }), true, `isProduction chain ${prof}`);
  }
  assert.equal(viewmodel.isProduction({ profile: "base-sepolia", profile_explicit: true, chain_id: 84532 }, null), false);
});

// =================================================================================================
// 6. runsettings.js — per-chain eth_start_margin & Polygon/BSC gas bounds & fail-closed mainnets
// =================================================================================================

test("runsettings.js enforces per-chain eth_start_margin, Polygon/BSC gas bounds, and fail-closed unpinned mainnets", () => {
  assert.equal(runsettings.ethStartMarginFor("production"), 2400);
  assert.equal(runsettings.ethStartMarginFor("base"), 1500);
  assert.equal(runsettings.ethStartMarginFor("optimism"), 1500);
  assert.equal(runsettings.ethStartMarginFor("polygon"), 1500);
  assert.equal(runsettings.ethStartMarginFor("arbitrum"), 4000);
  assert.equal(runsettings.ethStartMarginFor("bsc"), 1500);

  // Polygon gas bounds: 30..200 gwei tip, <= 1000 gwei cap
  const polyAmoyOk = baseRunFields({ profile: "polygon-amoy", gas_price_gwei: "500", priority_fee_gwei: "150", amount_wei: (50n * 10n ** 18n).toString() });
  assert.deepEqual(runsettings.validate(polyAmoyOk, { create: true }), []);
  assert.ok(runsettings.validate(baseRunFields({ profile: "polygon-amoy", gas_price_gwei: "500", priority_fee_gwei: "10" }), { create: true }).some((s) => s.startsWith("priority_fee_gwei:")));
  assert.ok(runsettings.validate(baseRunFields({ profile: "polygon-amoy", gas_price_gwei: "500", priority_fee_gwei: "250" }), { create: true }).some((s) => s.startsWith("priority_fee_gwei:")));

  // BSC legacy gas bounds: <= 50 gwei cap, priority_fee_gwei must be null
  const bscTestOk = baseRunFields({ profile: "bsc-testnet", gas_price_gwei: "50", priority_fee_gwei: null, amount_wei: (5n * 10n ** 16n).toString() });
  assert.deepEqual(runsettings.validate(bscTestOk, { create: true }), []);
  assert.ok(runsettings.validate(baseRunFields({ profile: "bsc-testnet", gas_price_gwei: "51", priority_fee_gwei: null }), { create: true }).some((s) => s.startsWith("gas_price_gwei:")));
  assert.ok(runsettings.validate(baseRunFields({ profile: "bsc-testnet", gas_price_gwei: "10", priority_fee_gwei: "1" }), { create: true }).some((s) => s.startsWith("priority_fee_gwei:")));

  // MED #9: BSC Testnet rejects ERC-20 USDT/USDC (native BNB only)
  const bscUsdt = baseRunFields({
    v: 2,
    profile: "bsc-testnet",
    contract: TEST_ERC20_HTLC,
    amount_wei: "0",
    eth_asset: "USDT",
    eth_token: TEST_MOCK_TOKEN,
    eth_token_amount: "25000000000000000000",
  });
  assert.ok(runsettings.validate(bscUsdt, { create: true }).some((s) => s.startsWith("eth_asset:")), "bsc-testnet rejects USDT");

  // All 5 deployed EVM mainnets accept exact pinned contracts (native v1 and ERC-20 v2), while failing closed on wrong chain_id, wrong contract, or foreign token
  for (const prof of NEW_MAINNETS) {
    const okNative = baseRunFields({ profile: prof, contract: PINNED_MULTI_NATIVE });
    assert.deepEqual(runsettings.validate(okNative, { create: true }), [], `${prof} pinned native passes`);

    const wrongContract = runsettings.validate(baseRunFields({ profile: prof, contract: TEST_HTLC }), { create: true });
    assert.ok(wrongContract.some((s) => s.startsWith("contract:") && /pinned mainnet/i.test(s)), `${prof} unpinned native fails closed: ${wrongContract}`);

    const wrongChain = runsettings.validate(baseRunFields({ profile: prof, chain_id: 1, contract: PINNED_MULTI_NATIVE }), { create: true });
    assert.ok(wrongChain.some((s) => s.startsWith("chain_id:")), `${prof} wrong chain_id fails closed: ${wrongChain}`);

    const usdcSpec = swapform.assetSpecFor(prof, "USDC");
    const tokenAmt = usdcSpec.decimals === 18 ? (10n * 10n ** 18n).toString() : "10000000";
    const okErc20 = baseRunFields({
      v: 2,
      profile: prof,
      contract: PINNED_MULTI_ERC20,
      amount_wei: "0",
      eth_asset: "USDC",
      eth_token: usdcSpec.token,
      eth_token_amount: tokenAmt,
    });
    assert.deepEqual(runsettings.validate(okErc20, { create: true }), [], `${prof} pinned USDC passes`);

    const wrongErc20Contract = runsettings.validate({ ...okErc20, contract: TEST_ERC20_HTLC }, { create: true });
    assert.ok(wrongErc20Contract.some((s) => s.startsWith("contract:") && /pinned mainnet/i.test(s)), `${prof} unpinned ERC-20 fails closed`);

    const foreignToken = runsettings.validate({ ...okErc20, eth_token: TEST_MOCK_TOKEN }, { create: true });
    assert.ok(foreignToken.some((s) => s.startsWith("eth_token:")), `${prof} foreign token fails closed: ${foreignToken}`);
  }
});

// =================================================================================================
// 7. launchfacts.js, viewmodel.js, autopilot.js, steps/common.js, release-scope.js
// =================================================================================================

test("launchfacts.js timing & fee metadata for L2s, Polygon, and BSC (including 18-dec BSC ERC-20)", () => {
  assert.equal(launchfacts.PROFILES.base.d_offset, 738);
  assert.equal(launchfacts.PROFILES.optimism.d_offset, 738);
  assert.equal(launchfacts.PROFILES.arbitrum.d_offset, 738);
  assert.equal(launchfacts.PROFILES.polygon.d_offset, 552);
  assert.equal(launchfacts.PROFILES.polygon.eth_finality_s, 300);
  assert.equal(launchfacts.PROFILES.bsc.d_offset, 552);
  assert.equal(launchfacts.PROFILES.bsc.eth_finality_s, 300);
  assert.equal(launchfacts.PROFILES.bsc.erc20_decimals, 18);

  const lBsc = launchfacts.launch({
    profile: "bsc",
    role: "alice",
    asset: "USDT",
    tokenAmount: "250000000000000000000", // 250 USDT (18 dec)
    amountMicro: "500000000", // 500 NOID
    amountWei: "0",
    capGwei: "5",
    tipGwei: null,
    baseFee: { base_fee_wei: "3000000000", at: 1000 },
    nowMs: 2000,
  });
  assert.equal(lBsc.mainnet, true);
  assert.equal(lBsc.get_after_fees, "250");
  assert.equal(lBsc.rate.noid_in_quote, "0.5");
  assert.equal(lBsc.rate.quote_in_noid, "2");
});

test("autopilot.js & viewmodel.js support 18-dec tokenPlain and explicit Binance-Peg custodian risk notice", () => {
  assert.equal(autopilot.tokenPlain("25000000", 6), "25");
  assert.equal(autopilot.tokenPlain("2500000000000000000000", 18), "2500");
  assert.equal(autopilot.tokenPlain("12500000000000000000", 18), "12.5");

  const bscStmt = autopilot.statementText("stablecoin_issuer_risk", null, { asset: "USDT", profile: "bsc" });
  assert.match(bscStmt, /Binance-Peg/i);
  assert.match(bscStmt, /custodian/i);

  const ethStmt = autopilot.statementText("stablecoin_issuer_risk", null, { asset: "USDT", profile: "production" });
  assert.doesNotMatch(ethStmt, /Binance-Peg/i);

  const v = viewmodel.buildView({
    role: "alice",
    now: 1_800_000_000,
    terms: {
      profile: "bsc-testnet",
      amount_micronoid: 10_000_000,
      eth: {
        chain_id: 97,
        asset: "USDT",
        token: TEST_MOCK_TOKEN,
        token_decimals: 18,
        token_amount: "12500000000000000000",
        contract: TEST_ERC20_HTLC,
      },
    },
  });
  assert.equal(v.quote_amount, "12.5");
  assert.equal(v.issuer, "Binance-Peg");
  assert.match(v.custodian_warning, /Binance-Peg/i);
  assert.ok(v.alarms.some((a) => a.id === "bsc-custodian-risk"));
});

test("steps/common.js passes --mainnet for all 6 mainnet EVM profiles and release-scope.js enables 8-chain v0.6.0 scope while keeping SOL_USDT/testnets gated", () => {
  for (const prof of ALL_MAINNETS) {
    const flags = commonSteps.feeFlags({ profile: prof, gas_price_gwei: "5", priority_fee_gwei: null });
    assert.deepEqual(flags, ["--mainnet", "--max-fee-gwei", "5"], `${prof} feeFlags passes --mainnet`);
    const resFlags = commonSteps.reserveFeeFlags({ profile: prof, gas_price_gwei: "5" });
    assert.deepEqual(resFlags, ["--mainnet", "--max-fee-gwei", "5"], `${prof} reserveFeeFlags passes --mainnet`);
  }
  for (const prof of ["sepolia", ...NEW_TESTNETS]) {
    const flags = commonSteps.feeFlags({ profile: prof, gas_price_gwei: "5", priority_fee_gwei: null });
    assert.deepEqual(flags, ["--gas-price-gwei", "5"], `${prof} testnet never passes --mainnet`);
  }

  assert.equal(releaseScope.EVM_L2_UI_ENABLED, true);
  assert.equal(releaseScope.BTC_UI_ENABLED, true);
  assert.equal(releaseScope.BTC_START_ON_MAINNET, true);
  assert.equal(releaseScope.SOL_USDT_UI_ENABLED, false);
  assert.equal(releaseScope.TEST_NETWORKS_HIDDEN, true);
  assert.equal(Object.isFrozen(releaseScope), true);
});

// =================================================================================================
// 8. Cross-Stack Adversarial Audit Regressions (HIGH #6, #7, #8 & MED #9, #10, #11, #12)
// =================================================================================================

test("HIGH #6 & MED #11: swapset widens ETH_DEC to 6 whole digits and applies per-profile fee defaults (Polygon 100/30, BSC 5/null)", () => {
  // Per-profile defaults pass tip <= cap & chain bounds
  assert.deepEqual(swapform.feeDefaultsFor("production"), { gas_price_gwei: "1", priority_fee_gwei: "0.05" });
  assert.deepEqual(swapform.feeDefaultsFor("base"), { gas_price_gwei: "1", priority_fee_gwei: "0.05" });
  assert.deepEqual(swapform.feeDefaultsFor("polygon"), { gas_price_gwei: "100", priority_fee_gwei: "30" });
  assert.deepEqual(swapform.feeDefaultsFor("polygon-amoy"), { gas_price_gwei: "100", priority_fee_gwei: "30" });
  assert.deepEqual(swapform.feeDefaultsFor("bsc"), { gas_price_gwei: "5", priority_fee_gwei: null });
  assert.deepEqual(swapform.feeDefaultsFor("bsc-testnet"), { gas_price_gwei: "5", priority_fee_gwei: null });

  const ps = programsettings.defaults();
  ps.eth["polygon-amoy"] = { rpc: "https://rpc-amoy.polygon.technology", rpc2: null };
  ps.eth.polygon = { rpc: "https://polygon-rpc.com", rpc2: "https://polygon.publicnode.com" };
  ps.eth.bsc = { rpc: "https://bsc-dataseed.binance.org", rpc2: "https://bsc.publicnode.com" };

  const set = new SwapSet({ program: { runsDir: os.tmpdir(), settings: () => ({ dir: os.tmpdir() }) } });

  // Polygon Amoy: 50 POL (2 whole digits) and 100+ POL (3 whole digits, caught by cap only, not ETH_DEC)
  const poly50 = set.validateForm(
    {
      role: "bob",
      profile: "polygon-amoy",
      contract_version: "1",
      noid_amount: "5",
      eth_amount: "50",
      contract: TEST_HTLC,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: true,
    },
    ps,
  );
  assert.equal(poly50.ok, true, JSON.stringify(poly50.errors));
  assert.equal(poly50.runFields.amount_wei, (50n * 10n ** 18n).toString());

  // Polygon mainnet: 5000 POL with pinned native contract passes both validateForm & runsettings; unpinned contract fails closed in runsettings
  const poly5000 = set.validateForm(
    {
      role: "bob",
      profile: "polygon",
      contract_version: "1",
      noid_amount: "500",
      eth_amount: "5000",
      contract: PINNED_MULTI_NATIVE,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    },
    ps,
  );
  assert.equal(poly5000.ok, true, `5000 POL with pinned contract passes: ${JSON.stringify(poly5000.errors)}`);
  assert.equal(poly5000.runFields.amount_wei, (5000n * 10n ** 18n).toString());
  assert.equal(poly5000.runFields.gas_price_gwei, "100");
  assert.equal(poly5000.runFields.priority_fee_gwei, "30");
  assert.deepEqual(runsettings.validate({ v: 1, run_id: RUN_ID, ...poly5000.runFields }, { create: true }), []);
  assert.ok(
    runsettings.validate({ v: 1, run_id: RUN_ID, ...poly5000.runFields, contract: TEST_HTLC }, { create: true }).some((s) => /pinned mainnet/i.test(s)),
    "unpinned Polygon native contract fails closed in runsettings",
  );

  // BSC mainnet: 2500 USDT (18 decimals) with pinned ERC-20 V2 contract passes validateForm & runsettings; wrong contract fails closed in validateForm
  const bsc2500 = set.validateForm(
    {
      role: "bob",
      profile: "bsc",
      eth_asset: "USDT",
      contract_version: "1",
      noid_amount: "500",
      token_amount: "2500",
      contract: PINNED_MULTI_ERC20,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    },
    ps,
  );
  assert.equal(bsc2500.ok, true, `2500 18-dec BSC USDT with pinned contract passes: ${JSON.stringify(bsc2500.errors)}`);
  assert.equal(bsc2500.runFields.eth_token_amount, (2500n * 10n ** 18n).toString());
  assert.equal(bsc2500.runFields.gas_price_gwei, "5");
  assert.equal(bsc2500.runFields.priority_fee_gwei, null);
  assert.deepEqual(runsettings.validate({ v: 2, run_id: RUN_ID, ...bsc2500.runFields }, { create: true }), []);

  const bscBadContract = set.validateForm(
    {
      role: "bob",
      profile: "bsc",
      eth_asset: "USDT",
      contract_version: "1",
      noid_amount: "500",
      token_amount: "2500",
      contract: TEST_ERC20_HTLC,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    },
    ps,
  );
  assert.equal(bscBadContract.ok, false);
  assert.match(bscBadContract.errors.contract, /pinned mainnet ERC-20/i);
});

test("HIGH #7: toolhash.TOOL_KEYS includes evm_chains_js and htlc_poseidon_erc20_v2_json", () => {
  assert.equal(toolhash.TOOL_KEYS.length, 12);
  assert.ok(toolhash.TOOL_KEYS.includes("evm_chains_js"));
  assert.ok(toolhash.TOOL_KEYS.includes("htlc_poseidon_erc20_v2_json"));
});

test("HIGH #8: all mainnet-aware guards cover base/optimism/arbitrum/polygon/bsc (watch, actions, restore, board/host, swapset, backupset)", async () => {
  // 1. steps/watch.js decideRound enters readOnly for Bob on non-L1 mainnets when lock intent is pending and no ack
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-watch-mc-"));
  try {
    fs.writeFileSync(
      path.join(watchDir, "last-tick-bob.json"),
      JSON.stringify({ phase_after: "funded", intent: { status: "held", intent: { action: "lock_eth" } } }),
    );
    for (const prof of ALL_MAINNETS) {
      const ctx = { runDir: watchDir, settings: { profile: prof, role: "bob" }, producerAck: () => [] };
      const w = createWatch(ctx, { lockEverSent: () => false });
      const r = w.decideRound(ctx, "bob");
      assert.equal(r.readOnly, true, `watch.decideRound readOnly on ${prof}`);
    }
    const sepCtx = { runDir: watchDir, settings: { profile: "base-sepolia", role: "bob" }, producerAck: () => [] };
    assert.equal(createWatch(sepCtx, { lockEverSent: () => false }).decideRound(sepCtx, "bob").readOnly, false);
  } finally {
    fs.rmSync(watchDir, { recursive: true, force: true });
  }

  // 2. actions.js newCapFor & newCapLimits enforce per-profile ceilings on all mainnets (never testnet fallback)
  const fakeRunner = (settings) => ({
    programMode: true,
    settingsSource: { load: () => ({ ok: true, settings }) },
  });
  for (const prof of ["production", "base", "optimism", "arbitrum"]) {
    const r = fakeRunner({ profile: prof, gas_price_gwei: "1" });
    assert.equal(ActionRunner.prototype.newCapLimits.call(r).max_gwei, "300", `${prof} replace ceiling is 300`);
    assert.equal(ActionRunner.prototype.newCapFor.call(r, "send-reveal-replace", "300").cap, "300");
    assert.throws(() => ActionRunner.prototype.newCapFor.call(r, "send-reveal-replace", "301"), (e) => e.status === 422);
  }
  const polyRunner = fakeRunner({ profile: "polygon", gas_price_gwei: "100" });
  assert.equal(ActionRunner.prototype.newCapLimits.call(polyRunner).max_gwei, "1000");
  assert.equal(ActionRunner.prototype.newCapFor.call(polyRunner, "send-reveal-replace", "1000").cap, "1000");
  assert.throws(() => ActionRunner.prototype.newCapFor.call(polyRunner, "send-reveal-replace", "1001"), (e) => e.status === 422);

  const bscRunner = fakeRunner({ profile: "bsc", gas_price_gwei: "5" });
  assert.equal(ActionRunner.prototype.newCapLimits.call(bscRunner).max_gwei, "50");
  assert.equal(ActionRunner.prototype.newCapFor.call(bscRunner, "send-reveal-replace", "50").cap, "50");
  assert.throws(() => ActionRunner.prototype.newCapFor.call(bscRunner, "send-reveal-replace", "51"), (e) => e.status === 422);

  // 3. board/host.js onMainnet() rejects all 6 mainnets (by profile AND by chain_id)
  for (const prof of ALL_MAINNETS) {
    const cid = swapform.PROGRAM_PROFILES[prof].chain;
    assert.equal(BoardHost.prototype.onMainnet.call({ settings: { profile: prof } }), true, `board host settings.profile ${prof}`);
    assert.equal(
      BoardHost.prototype.onMainnet.call({
        settings: { profile: "sepolia" },
        actions: { settingsSource: { load: () => ({ ok: true, settings: { profile: prof, chain_id: cid } }) } },
      }),
      true,
      `board host run.json profile ${prof}`,
    );
    assert.equal(
      BoardHost.prototype.onMainnet.call({
        settings: { profile: "sepolia" },
        actions: { settingsSource: { load: () => ({ ok: true, settings: { profile: "sepolia", chain_id: cid } }) } },
      }),
      true,
      `board host run.json chain_id ${cid}`,
    );
  }
  assert.equal(
    BoardHost.prototype.onMainnet.call({
      settings: { profile: "base-sepolia" },
      actions: { settingsSource: { load: () => ({ ok: true, settings: { profile: "base-sepolia", chain_id: 84532 } }) } },
    }),
    false,
  );

  // 4. swapset.js facts() marks all 6 mainnets as network: "mainnet" and formats POL/BNB/18-dec BSC accurately
  const fakeSet = new SwapSet({ program: { runsDir: os.tmpdir(), settings: () => ({ dir: os.tmpdir() }) } });
  const mkSwap = (settings) => ({
    id: RUN_ID,
    dir: os.tmpdir(),
    runner: {
      walletMarker: () => false,
      mayHaveSentIds: () => [],
      walletView: () => null,
    },
    settingsSource: { load: () => ({ ok: true, settings }) },
    autopilot: { needViews: () => [] },
    createdAt: 0,
  });
  for (const prof of ALL_MAINNETS) {
    const f = fakeSet.facts(
      mkSwap({
        v: 1,
        role: "bob",
        profile: prof,
        amount_micronoid: "10000000",
        amount_wei: (2n * 10n ** 18n).toString(),
      }),
    );
    assert.equal(f.network, "mainnet", `swapset.facts network on ${prof}`);
    assert.equal(f.asset, swapform.nativeAssetOf(prof), `swapset.facts native asset on ${prof}`);
  }
  const bscUsdtFacts = fakeSet.facts(
    mkSwap({
      v: 2,
      role: "bob",
      profile: "bsc",
      eth_asset: "USDT",
      eth_token: swapform.ASSET_SPECS.bsc.USDT.token,
      eth_token_amount: (250n * 10n ** 18n).toString(),
      amount_micronoid: "10000000",
      amount_wei: "0",
    }),
  );
  assert.equal(bscUsdtFacts.network, "mainnet");
  assert.equal(bscUsdtFacts.quote_amount, "250");
  assert.equal(bscUsdtFacts.issuer, "Binance-Peg");

  // 5. backupset.js falls back to PROGRAM_PROFILES[profile].chain when chain_id is omitted
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-bk-mc-"));
  const bkHome = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-bk-home-"));
  try {
    const hashlock = "a".repeat(64);
    const bobSender = "0x" + "11".repeat(20);
    const lockDir = path.join(bkHome, ".noid-swap", "lock-sent");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, `137-${"11".repeat(20)}-${hashlock}.json`), '{"sent":true}\n');
    fs.mkdirSync(path.join(bkDir, "bob"), { recursive: true });
    fs.writeFileSync(path.join(bkDir, "run.json"), JSON.stringify({ role: "bob", profile: "polygon" }));
    fs.writeFileSync(
      path.join(bkDir, "bob", "bob.swap.json"),
      JSON.stringify({
        role: "bob",
        phase: { phase: "created" },
        public: { hashlock, params: { profile: "polygon", eth: { bob_sender: bobSender } } },
      }),
    );
    const snap = backupset.readSnapshot(bkDir, "bob", { homeDir: bkHome });
    assert.ok(snap, "snapshot read");
    assert.equal(snap.home.length, 1, "polygon chain 137 lock-sent found via PROGRAM_PROFILES fallback");
    assert.equal(snap.home[0].path, `lock-sent/137-${"11".repeat(20)}-${hashlock}.json`);
  } finally {
    fs.rmSync(bkDir, { recursive: true, force: true });
    fs.rmSync(bkHome, { recursive: true, force: true });
  }

  // 6. restore.js enforces mainnet Bob loopback Parano1d node on Base/Polygon/BSC (not just production)
  const validBaseRun = baseRunFields({ profile: "base", noid_rpc: "http://127.0.0.1:9601" });
  const restorer = createRestorer({
    program: {
      runsDir: os.tmpdir(),
      version: "0.4.1",
      inspectBackupFile: () => ({ runId: RUN_ID, role: "bob", profile: "base", chainId: 8453, seq: 1 }),
      openBackupFile: async (_p, opts) => {
        const parsed = {
          run_id: RUN_ID,
          role: "bob",
          profile: "base",
          chain_id: 8453,
          files: [{ path: "run.json", bytes: Buffer.from(JSON.stringify(validBaseRun)) }],
          home: [],
          registry: { hashlock: "a".repeat(64), role: "bob" },
        };
        opts.validateParsed(parsed);
        return { parsed, adopted: false, commit: async () => {}, discard: async () => {} };
      },
    },
    verifySwap: async () => ({ ok: true }),
    readChainTick: async () => ({ ok: true }),
  });
  const resBase = await restorer.restore({ filePath: "/fake.no1dbackup", nodeOverrides: { noid_rpc: "https://remote.example:9601" } });
  assert.equal(resBase.ok, false);
  assert.equal(resBase.code, "invalid_node");
});

test("MED #10: launchfacts renders POL/BNB native tickers instead of hardcoded ETH", () => {
  const lPol = launchfacts.launch({
    profile: "polygon",
    role: "alice",
    amountMicro: "2000000", // 2 NOID
    amountWei: (4n * 10n ** 18n).toString(), // 4 POL
    capGwei: "100",
    tipGwei: "30",
    baseFee: { base_fee_wei: "30000000000", at: 1000 },
    nowMs: 2000,
  });
  assert.equal(lPol.asset, "POL");
  assert.deepEqual(launchfacts.rateParts(lPol.rate), ["1 NOID = 2 POL", "1 POL = 0.5 NOID"]);

  const lBnb = launchfacts.launch({
    profile: "bsc",
    role: "bob",
    amountMicro: "1000000000", // 1000 NOID
    amountWei: (2n * 10n ** 18n).toString(), // 2 BNB
    capGwei: "5",
    tipGwei: null,
    baseFee: { base_fee_wei: "3000000000", at: 1000 },
    nowMs: 2000,
  });
  assert.equal(lBnb.asset, "BNB");
  assert.deepEqual(launchfacts.rateParts(lBnb.rate), ["1 NOID = 0.002 BNB", "1 BNB = 500 NOID"]);
});

test("MED #12: orderbook.parseLegacyOfferEvent maps Multi-EVM profiles cleanly and fails closed on unpinned/undeployed chains", () => {
  const sk = "11".repeat(32);
  const pk = note.getPublicKey(sk);
  const now = 1_800_000_000;

  // Build a valid Polygon Amoy POL native invitation (unpinned -> must be rejected cleanly as unpinned, NOT misclassified as ERC-20)
  const polyCode = invitation.encodeCode(
    {
      role: "bob",
      profile: "polygon-amoy",
      contract: TEST_HTLC,
      contract_version: 1,
      amount_micronoid: "10000000",
      amount_wei: (10n * 10n ** 18n).toString(),
      bob_noid: BOB_NOID,
    },
    BOB_ETH,
  );
  const tpl = mine(
    {
      kind: 32871,
      created_at: now,
      tags: [
        ["d", "a".repeat(32)],
        ["t", "no1d-swap-web-v1"],
        ["expiration", String(now + 3600)],
        ["status", "open"],
        ["invite", polyCode],
      ],
      content: "",
    },
    pk,
    16,
  );
  const ev = note.finalizeEvent(tpl, sk);
  const res = orderbook.parseLegacyOfferEvent(ev, { now });
  assert.equal(res.ok, false);
  assert.match(res.reason, /legacy POL invite does not use the pinned HTLC contract/);
});

test("v0.5.0 Track 5B UI: program.js New Swap exposes all 6 EVM mainnets with pinned contracts, POL/BNB native tickers, and BSC 18-dec Binance-Peg note", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const profiles = {};
  for (const k of ALL_MAINNETS) {
    const p = swapform.PROGRAM_PROFILES[k];
    const specs = swapform.ASSET_SPECS[k];
    profiles[k] = {
      chain: p.chain,
      mainnet: true,
      native_asset: p.native_asset,
      erc20_decimals: p.erc20_decimals,
      max_noid: Number(p.max_noid_micro / 1_000_000n),
      max_eth: Number(p.max_eth_wei / 10n ** 18n),
      contract: swapform.PINNED_CONTRACT[k],
      fee_cap_gwei: swapform.feeDefaultsFor(k).gas_price_gwei,
      tip_gwei: swapform.feeDefaultsFor(k).priority_fee_gwei,
      assets: Object.fromEntries(
        Object.entries(specs).map(([sym, s]) => [
          sym,
          { contract: s.pinnedContract, token: s.token, issuer: s.issuer, max_amount: Number(s.maxAmount), deployed: Boolean(s.pinnedContract) },
        ]),
      ),
    };
  }
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: { assets: ["ETH", "USDT", "USDC"], roles: ["alice", "bob"], profiles } }) }),
      "GET /api/settings": { ok: true, settings: { ...programsettings.defaults(), eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" },
    }),
  });
  assert.equal(page.window.NoidRelease.EVM_L2_UI_ENABLED, true);
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];

  const profSel = g("ns-profile");
  assert.deepEqual(
    profSel.children.map((o) => o.attrs.value),
    ["production", "base", "optimism", "arbitrum", "polygon", "bsc"],
    "New Swap offers all 6 pinned EVM mainnets (hiding testnets while TEST_NETWORKS_HIDDEN=true)",
  );
  // v0.5.1: 7-chain visual selector bar replaces the buried dropdown on release mainnets; #ns-network-adv stays collapsed/hidden while #ns-profile remains in DOM and synced
  assert.ok(g("ns-chain-bar"), "#ns-chain-bar rendered at top of New swap");
  assert.equal(g("ns-network-adv").hidden, true);
  assert.equal(g("ns-network-adv").open, false);

  // Switch to Polygon -> POL native asset & pinned native HTLC (and #ns-chain-bar syncs)
  profSel.value = "polygon";
  await profSel.fire("change");
  assert.equal(g("ns-contract").value, PINNED_MULTI_NATIVE);
  assert.equal(g("ns-chain-polygon").attrs["aria-pressed"], "true");
  assert.equal(g("ns-chain-production").attrs["aria-pressed"], "false");
  assert.match(textOf(g("ns-mainnet-tag")), /Polygon PoS mainnet: real POL and real NOID/);

  // Switch to BSC -> BNB native asset, then USDT -> pinned ERC-20 V2 HTLC + 18-dec Binance-Peg note
  profSel.value = "bsc";
  await profSel.fire("change");
  assert.equal(g("ns-contract").value, PINNED_MULTI_NATIVE);
  assert.equal(g("ns-chain-bsc").attrs["aria-pressed"], "true");
  assert.match(textOf(g("ns-mainnet-tag")), /BNB Smart Chain mainnet: real BNB and real NOID/);
  const usdtTile = root.all((n) => n.tag === "button" && n.className.includes("ns-tile") && textOf(n).includes("USDT"))[0];
  assert.ok(usdtTile, "BSC USDT tile rendered");
  await usdtTile.click();
  assert.equal(g("ns-contract").value, PINNED_MULTI_ERC20);
  assert.equal(g("ns-eth_amount").dataset.decimals, "18");
  assert.match(textOf(g("ns-token-note")), /18 decimals/);
  assert.match(textOf(g("ns-token-note")), /Binance-Peg/);
});

test("v0.5.1 UI: 7-chain visual selector bar in New swap & Post an offer switches networks/contracts/assets, routes Solana, syncs with #ns-profile, and fails closed when EVM_L2_UI_ENABLED=false", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const profiles = {};
  for (const k of ALL_MAINNETS) {
    const p = swapform.PROGRAM_PROFILES[k];
    const specs = swapform.ASSET_SPECS[k] || {};
    profiles[k] = {
      chain: p.chain,
      mainnet: true,
      native_asset: p.native_asset,
      fee_model: p.fee_model,
      erc20_decimals: p.erc20_decimals,
      max_noid: Number(p.max_noid_micro / 1_000_000n),
      max_eth: Number(p.max_eth_wei / 10n ** 18n),
      contract: swapform.PINNED_CONTRACT[k],
      fee_cap_gwei: swapform.feeDefaultsFor(k).gas_price_gwei,
      tip_gwei: swapform.feeDefaultsFor(k).priority_fee_gwei,
      assets: Object.fromEntries(
        Object.entries(specs).map(([sym, s]) => [
          sym,
          { contract: s.pinnedContract, token: s.token, issuer: s.issuer, max_amount: Number(s.maxAmount), deployed: Boolean(s.pinnedContract) },
        ]),
      ),
    };
  }
  const caps = { ok: true, solDirConfigured: true, mainnetBlocked: false, passphraseStatus: { ready: true }, swaps: [] };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: { assets: ["ETH", "USDT", "USDC"], roles: ["alice", "bob"], profiles } }) }),
      "GET /api/settings": { ok: true, settings: { ...programsettings.defaults(), eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" },
      "GET /api/sol/state": { status: 200, body: caps },
      "GET /api/sol/offers": { ok: true, offers: [] },
    }),
  });

  // 1. + New swap renders all 8 chain cards with inline SVG chain logos
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];
  const bar = g("ns-chain-bar");
  assert.ok(bar, "#ns-chain-bar present in New swap");
  const expectedIds = ["ns-chain-production", "ns-chain-base", "ns-chain-optimism", "ns-chain-arbitrum", "ns-chain-polygon", "ns-chain-bsc", "ns-chain-sol", "ns-chain-btc"];
  assert.deepEqual(
    bar.all((n) => n.className.split(/\s+/).includes("ns-chain-btn")).map((n) => n.attrs.id),
    expectedIds,
  );
  for (const id of expectedIds) {
    assert.ok(g(id).querySelector("svg.chain-glyph.md"), `${id} renders md inline SVG logo`);
  }
  assert.equal(g("ns-chain-production").attrs["aria-pressed"], "true");

  // 2. Clicking Polygon card selects polygon + POL + pinned Multi-EVM HTLC + syncs #ns-profile
  await g("ns-chain-polygon").click();
  assert.equal(g("ns-profile").value, "polygon");
  assert.equal(g("ns-chain-polygon").attrs["aria-pressed"], "true");
  assert.equal(g("ns-chain-production").attrs["aria-pressed"], "false");
  assert.equal(g("ns-contract").value, PINNED_MULTI_NATIVE);
  assert.match(textOf(g("ns-mainnet-tag")), /Polygon PoS mainnet: real POL and real NOID/);

  // 3. Clicking BNB Chain card selects bsc + BNB + hides priority tip + 18-dec USDT/USDC
  await g("ns-chain-bsc").click();
  assert.equal(g("ns-profile").value, "bsc");
  assert.equal(g("ns-chain-bsc").attrs["aria-pressed"], "true");
  assert.equal(g("ns-chain-polygon").attrs["aria-pressed"], "false");
  assert.equal(g("ns-contract").value, PINNED_MULTI_NATIVE);
  assert.equal(g("ns-priority_fee_gwei").parent.hidden, true, "BSC hides priority tip");
  const bscUsdtTile = root.all((n) => n.tag === "button" && n.className.includes("ns-tile") && textOf(n).includes("USDT"))[0];
  await bscUsdtTile.click();
  assert.equal(g("ns-contract").value, PINNED_MULTI_ERC20);
  assert.equal(g("ns-eth_amount").dataset.decimals, "18");

  // 4. Post an offer also renders all 8 chain cards, and clicking Solana opens Solana offer screen
  await page.byId("pg-bar").querySelector(".pg-swaps-btn").click();
  await page.flush();
  await page.byId("pg-post-offer").click();
  await page.flush();
  assert.ok(g("ns-chain-bar"), "#ns-chain-bar present in Post an offer");
  assert.equal(g("ns-chain-bar").all((n) => n.className.split(/\s+/).includes("ns-chain-btn")).length, 8);
  await g("ns-chain-sol").click();
  await page.flush();
  assert.equal(page.byId("sol-root").hidden, false, "Solana card opens Solana panel");
  assert.ok(page.byId("sol-offer-screen"), "Solana card in Post an offer opens Solana offer screen");

  // 5. Fail-closed: EVM_L2_UI_ENABLED=false hides #ns-chain-bar completely
  const gated = await loadPage({
    patch: (win) => {
      win.NoidRelease = Object.freeze({ BTC_UI_ENABLED: false, EVM_L2_UI_ENABLED: false, SOL_USDT_UI_ENABLED: false, SOL_START_ON_MAINNET: true, TEST_NETWORKS_HIDDEN: true });
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: { assets: ["ETH", "USDT", "USDC"], roles: ["alice", "bob"], profiles } }) }),
      "GET /api/settings": { ok: true, settings: { ...programsettings.defaults(), eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" },
    }),
  });
  await gated.byId("pg-new").click();
  await gated.flush();
  assert.equal(gated.byId("ns-chain-bar"), null, "EVM_L2_UI_ENABLED=false hides #ns-chain-bar fail-closed");
});

test("v0.5.1 audit (HIGH-1, MED-1, LOW-1, LOW-2, LOW-3, offerMode): invitation cleared & extra options pruned on network switch, testnet initialProfile blocked, decimals initialized, offerMode switching works", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const profiles = {};
  for (const k of ALL_MAINNETS) {
    const p = swapform.PROGRAM_PROFILES[k];
    const specs = swapform.ASSET_SPECS[k] || {};
    profiles[k] = {
      chain: p.chain,
      mainnet: true,
      native_asset: p.native_asset,
      fee_model: p.fee_model,
      erc20_decimals: p.erc20_decimals,
      max_noid: Number(p.max_noid_micro / 1_000_000n),
      max_eth: Number(p.max_eth_wei / 10n ** 18n),
      contract: swapform.PINNED_CONTRACT[k],
      fee_cap_gwei: swapform.feeDefaultsFor(k).gas_price_gwei,
      tip_gwei: swapform.feeDefaultsFor(k).priority_fee_gwei,
      assets: Object.fromEntries(
        Object.entries(specs).map(([sym, s]) => [
          sym,
          { contract: s.pinnedContract, token: s.token, issuer: s.issuer, max_amount: Number(s.maxAmount), deployed: Boolean(s.pinnedContract) },
        ]),
      ),
    };
  }
  const fullForm = { assets: ["ETH", "USDT", "USDC"], roles: ["alice", "bob"], profiles };
  let inviteResp = null;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: fullForm }) }),
      "GET /api/settings": { ok: true, settings: { ...programsettings.defaults(), eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" },
      "POST /api/invitation/open": () => ({ status: 200, body: { ok: true, chosen: true, fields: inviteResp } }),
    }),
  });

  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];

  // LOW-3: #ns-chain-sol omits aria-pressed (it navigates rather than toggling pressed state)
  assert.equal(g("ns-chain-sol").attrs["aria-pressed"], undefined, "#ns-chain-sol omits aria-pressed");

  // HIGH-1: Load a Polygon invitation (500 POL), then click #ns-chain-production -> clears all invitation fields & resets to Ethereum PIN_L1
  inviteResp = {
    role: "alice",
    profile: "polygon",
    contract_version: "1",
    eth_asset: "POL",
    noid_amount: "250",
    eth_amount: "500",
    contract: PINNED_MULTI_NATIVE,
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  };
  await g("ns-open-invitation").click();
  await page.flush();
  assert.equal(g("ns-profile").value, "polygon");
  assert.equal(g("ns-eth_amount").value, "500");
  assert.equal(g("ns-noid_amount").value, "250");
  assert.equal(g("ns-bob_eth").value, BOB_ETH);
  assert.equal(g("ns-inv-note").hidden, false);

  await g("ns-chain-production").click();
  assert.equal(g("ns-profile").value, "production");
  assert.equal(g("ns-noid_amount").value, "", "HIGH-1: noid_amount cleared on network switch");
  assert.equal(g("ns-eth_amount").value, "", "HIGH-1: eth_amount cleared on network switch");
  assert.equal(g("ns-bob_eth").value, "", "HIGH-1: bob_eth cleared on network switch");
  assert.equal(g("ns-bob_noid").value, "", "HIGH-1: bob_noid cleared on network switch");
  assert.equal(g("ns-inv-note").hidden, true, "HIGH-1: invNote hidden after network switch");
  assert.equal(g("ns-contract").value, PINNED_L1_NATIVE, "HIGH-1: contract reset to Ethereum pinned HTLC");
  assert.equal(g("ns-chain-production").attrs["aria-pressed"], "true");
  assert.equal(g("ns-chain-polygon").attrs["aria-pressed"], "false");

  // HIGH-1 + LOW-2: Load a Sepolia invitation (appends <option value="sepolia"> and opens netAdv), then click #ns-chain-production -> prunes sepolia option and re-hides netAdv
  inviteResp = {
    role: "alice",
    profile: "sepolia",
    contract_version: "1",
    noid_amount: "10",
    eth_amount: "0.01",
    contract: swapform.PINNED_CONTRACT.sepolia,
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  };
  await g("ns-open-invitation").click();
  await page.flush();
  assert.equal(g("ns-profile").value, "sepolia");
  assert.ok(g("ns-profile").children.some((o) => o.attrs.value === "sepolia"), "sepolia option dynamically appended");
  assert.equal(g("ns-network-adv").hidden, false);
  assert.equal(g("ns-network-adv").open, true);

  await g("ns-chain-production").click();
  assert.equal(g("ns-profile").value, "production");
  assert.equal(g("ns-profile").children.some((o) => o.attrs.value === "sepolia"), false, "LOW-2: dynamically appended sepolia option pruned");
  assert.equal(g("ns-network-adv").hidden, true, "netAdv re-hidden on mainnet after clearing testnet invite");
  assert.equal(g("ns-network-adv").open, false);
  assert.equal(g("ns-noid_amount").value, "");
  assert.equal(g("ns-eth_amount").value, "");
  assert.equal(g("ns-contract").value, PINNED_L1_NATIVE);

  // MED-1: initialProfile="sepolia" with hasExtraMainnets===false && TEST_NETWORKS_HIDDEN===true is rejected (stays on production)
  const l1OnlyForm = {
    assets: ["ETH", "USDT", "USDC"],
    roles: ["alice", "bob"],
    profiles: {
      production: profiles.production,
      sepolia: { chain: 11155111, mainnet: false, native_asset: "ETH", erc20_decimals: 6, max_noid: 20, max_eth: 0.01, contract: swapform.PINNED_CONTRACT.sepolia },
    },
  };
  const med1Form = page.window.NoidProgram.newSwapForm(
    F.prog({ form: l1OnlyForm }),
    { ...programsettings.defaults(), eth_payout_profile: "production" },
    { initialProfile: "sepolia" },
  );
  assert.equal(med1Form.controls.profile.control.value, "production", "MED-1: testnet initialProfile rejected when TEST_NETWORKS_HIDDEN=true");

  // LOW-1 & offerMode: initialProfile="polygon" sets dataset.decimals="18" immediately on mount, and offerMode switching Polygon -> Base updates offerLine, contract, and pickRow
  const offerPolyForm = page.window.NoidProgram.newSwapForm(
    F.prog({ form: fullForm }),
    { ...programsettings.defaults(), eth_payout_profile: "production" },
    { offer: true, initialProfile: "polygon" },
  );
  assert.equal(offerPolyForm.controls.eth.control.dataset.decimals, "18", "LOW-1: dataset.decimals initialized immediately on mount");
  assert.equal(offerPolyForm.controls.profile.control.value, "polygon");
  const offerLineNode = offerPolyForm.node.all((n) => n.attrs.id === "ns-offer-line")[0];
  assert.match(textOf(offerLineNode), /You give POL and get NOID/);
  const baseBtn = offerPolyForm.node.all((n) => n.attrs.id === "ns-chain-base")[0];
  await baseBtn.click();
  assert.equal(offerPolyForm.controls.profile.control.value, "base");
  assert.match(textOf(offerLineNode), /You give ETH and get NOID/, "offerLine updated after Polygon -> Base switch");
  assert.equal(offerPolyForm.controls.contract.control.value, PINNED_MULTI_NATIVE);
  const basePickTexts = offerPolyForm.node.all((n) => n.tag === "button" && n.className.includes("ns-tile")).map((t) => textOf(t).replace(/\s+/g, " ").trim());
  assert.deepEqual(basePickTexts, ["ETH on Base", "USDC on Base"]);
});

// =================================================================================================
// 9. Track 5 Audit Fixes: H-2 (Polygon RPC), M-1 (Per-chain want=mainnet-fee), M-2 (Multi-EVM Settings),
//    M-3 (launchLines native/network labels), L-1 (SwapSet.validateForm early native pin guard)
// =================================================================================================

test("H-2 / Wave B: programsettings.js ships 5 live-verified dual HTTPS RPC defaults and auto-migrates all earlier default pairs without touching custom RPCs", () => {
  for (const prof of NEW_MAINNETS) {
    assert.deepEqual(programsettings.EXTRA_ETH_MAINNET_RPCS[prof], EXPECTED_MAINNET_RPCS[prof], `${prof} live-verified pair`);
  }

  // Earlier pre-launch default pairs on Base, Arbitrum, Polygon (both orders), and BSC auto-migrate
  const legacyDefaults = programsettings.defaults();
  legacyDefaults.eth.base = { rpc: "https://mainnet.base.org", rpc2: "https://base-rpc.publicnode.com" };
  legacyDefaults.eth.arbitrum = { rpc: "https://arb1.arbitrum.io/rpc", rpc2: "https://arbitrum-one-rpc.publicnode.com" };
  legacyDefaults.eth.polygon = { rpc: "https://polygon.drpc.org", rpc2: "https://polygon-bor-rpc.publicnode.com" };
  legacyDefaults.eth.bsc = { rpc: "https://bsc-dataseed.binance.org", rpc2: "https://bsc-rpc.publicnode.com" };
  const migrated = programsettings.parseValid(JSON.stringify(legacyDefaults));
  for (const prof of NEW_MAINNETS) {
    assert.deepEqual(migrated.eth[prof], EXPECTED_MAINNET_RPCS[prof], `${prof} legacy default pair auto-migrated`);
  }

  // Earlier swapped Polygon pair also auto-migrates
  const legacySwappedPoly = programsettings.defaults();
  legacySwappedPoly.eth.polygon = {
    rpc: "https://polygon-bor-rpc.publicnode.com",
    rpc2: "https://polygon.drpc.org",
  };
  assert.deepEqual(programsettings.parseValid(JSON.stringify(legacySwappedPoly)).eth.polygon, EXPECTED_MAINNET_RPCS.polygon);

  // Custom RPCs (full custom or partial custom with one default endpoint) are NEVER touched
  const custom1 = programsettings.defaults();
  custom1.eth.polygon = { rpc: "https://polygon-bor-rpc.publicnode.com", rpc2: "https://my-poly.example/rpc" };
  assert.deepEqual(programsettings.parseValid(JSON.stringify(custom1)).eth.polygon, custom1.eth.polygon);

  const custom2 = programsettings.defaults();
  custom2.eth.polygon = { rpc: "https://my-poly1.example/rpc", rpc2: "https://polygon.drpc.org" };
  assert.deepEqual(programsettings.parseValid(JSON.stringify(custom2)).eth.polygon, custom2.eth.polygon);

  const customBase = programsettings.defaults();
  customBase.eth.base = { rpc: "https://mainnet.base.org", rpc2: "https://my-base.example/rpc" };
  assert.deepEqual(programsettings.parseValid(JSON.stringify(customBase)).eth.base, customBase.eth.base);

  const customBsc = programsettings.defaults();
  customBsc.eth.bsc = { rpc: "https://my-bsc.example/rpc", rpc2: "https://bsc-rpc.publicnode.com" };
  assert.deepEqual(programsettings.parseValid(JSON.stringify(customBsc)).eth.bsc, customBsc.eth.bsc);
});

test("M-1, M-2, M-3: program.js sends per-chain ?want=mainnet-fee&profile=<p>, exposes Multi-EVM RPCs in collapsible Settings fold, and renders POL/BNB/network labels in launchLines()", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const profiles = {};
  for (const k of ALL_MAINNETS) {
    const p = swapform.PROGRAM_PROFILES[k];
    const specs = swapform.ASSET_SPECS[k];
    profiles[k] = {
      chain: p.chain,
      mainnet: true,
      native_asset: p.native_asset,
      erc20_decimals: p.erc20_decimals,
      max_noid: Number(p.max_noid_micro / 1_000_000n),
      max_eth: Number(p.max_eth_wei / 10n ** 18n),
      contract: swapform.PINNED_CONTRACT[k],
      fee_cap_gwei: swapform.feeDefaultsFor(k).gas_price_gwei,
      tip_gwei: swapform.feeDefaultsFor(k).priority_fee_gwei,
      assets: Object.fromEntries(
        Object.entries(specs).map(([sym, s]) => [
          sym,
          { contract: s.pinnedContract, token: s.token, issuer: s.issuer, max_amount: Number(s.maxAmount), deployed: Boolean(s.pinnedContract) },
        ]),
      ),
    };
  }
  const postedSettings = [];
  const defaultSettings = { ...programsettings.defaults(), eth_payout_profile: "production" };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          form: { assets: ["ETH", "USDT", "USDC"], roles: ["alice", "bob"], profiles },
          node: {
            noid: { state: "ok", tip: 300000, chain_checked: true, ok_since_start: true, checked_at: 1000 },
            eth: {
              state: "ok",
              chain_id: 1,
              endpoints: 2,
              checked_at: 1000,
              fees: {
                polygon: { base_fee_wei: "30000000000", block: 55000000, at: 1000, profile: "polygon" },
                bsc: { base_fee_wei: "3000000000", block: 40000000, at: 1000, profile: "bsc" },
                base: { base_fee_wei: "10000000", block: 20000000, at: 1000, profile: "base" },
              },
            },
          },
        }),
      }),
      "GET /api/settings": { ok: true, settings: defaultSettings, payout_history: [], payout_history_state: "ok" },
      "POST /api/settings": (_u, body) => {
        postedSettings.push(body);
        if (body && body.eth && body.eth.polygon && body.eth.polygon.rpc === "http://bad-poly") {
          return { status: 422, body: { ok: false, errors: { "eth.polygon.rpc": "an https:// address" } } };
        }
        return { status: 200, body: { ok: true, settings: body } };
      },
    }),
  });

  // --- M-1: per-chain ?want=mainnet-fee&profile=<p>
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];
  assert.ok(page.calls.some((c) => c.url === "/api/program?want=mainnet-fee"), "L1 production uses /api/program?want=mainnet-fee");

  g("ns-profile").value = "base";
  await g("ns-profile").fire("change");
  await page.flush();
  assert.ok(page.calls.some((c) => c.url === "/api/program?want=mainnet-fee&profile=base"), "Base sends ?want=mainnet-fee&profile=base");

  g("ns-profile").value = "polygon";
  await g("ns-profile").fire("change");
  await page.flush();
  assert.ok(page.calls.some((c) => c.url === "/api/program?want=mainnet-fee&profile=polygon"), "Polygon sends ?want=mainnet-fee&profile=polygon");

  // --- M-3: launchLines() interpolates POL/BNB and network names on Polygon & BSC
  const NP = page.window.NoidProgram;
  const polyNode = { eth: { fees: { polygon: { base_fee_wei: "30000000000", block: 55000000, at: 1000, profile: "polygon" } } } };
  const polyAlice = NP.launchLines({
    role: "alice",
    profile: "polygon",
    asset: "POL",
    noid: "10",
    eth: "100",
    gas: "100",
    tip: "30",
    formProfile: profiles.polygon,
    node: polyNode,
    nowMs: 2000,
  });
  assert.match(polyAlice.fee, /POL on Polygon PoS/);
  assert.match(polyAlice.fee, /At most .* POL/);
  assert.doesNotMatch(polyAlice.fee, /\bETH\b|\bEthereum\b/);
  assert.ok(polyAlice.fees_fold.some((l) => /Polygon PoS's base fee/.test(l)));
  assert.ok(polyAlice.fees_fold.every((l) => !/\bEthereum\b/.test(l)));

  // Polygon ERC-20 get line + cap_below + unreadable fee
  const polyUsdc = NP.launchLines({
    role: "alice",
    profile: "polygon",
    asset: "USDC",
    noid: "10",
    eth: "50",
    gas: "10",
    tip: "5",
    formProfile: profiles.polygon,
    node: polyNode,
    nowMs: 2000,
  });
  assert.match(polyUsdc.get, /Polygon PoS gas is paid separately from your POL fee deposit/);
  assert.match(polyUsdc.cap_below, /twice Polygon PoS's base fee/);
  assert.doesNotMatch(polyUsdc.get + " " + polyUsdc.cap_below, /\bEthereum\b|\bETH\b/);

  const polyNoFee = NP.launchLines({
    role: "bob",
    profile: "polygon",
    asset: "POL",
    noid: "10",
    eth: "100",
    gas: "100",
    tip: "30",
    formProfile: profiles.polygon,
    node: { eth: { fees: {} } },
    nowMs: 2000,
  });
  assert.match(polyNoFee.back, /Polygon PoS fees of at most .* POL/);
  assert.match(polyNoFee.fee, /Polygon PoS's fee level is not read yet; at most .* POL/);
  assert.ok(polyNoFee.times_fold.some((l) => /Polygon PoS's finality/.test(l)));
  assert.ok(polyNoFee.fees_fold.some((l) => /Polygon PoS's base fee is not read yet/.test(l)));
  assert.doesNotMatch([polyNoFee.back, polyNoFee.fee, ...polyNoFee.times_fold, ...polyNoFee.fees_fold].join(" "), /\bETH\b|\bEthereum\b/);

  // BSC Bob with BNB + loud fee warning
  const bscNode = { eth: { fees: { bsc: { base_fee_wei: "3000000000", block: 40000000, at: 1000, profile: "bsc" } } } };
  const bscBob = NP.launchLines({
    role: "bob",
    profile: "bsc",
    asset: "BNB",
    noid: "5",
    eth: "0.02",
    gas: "5",
    tip: "",
    formProfile: profiles.bsc,
    node: bscNode,
    nowMs: 2000,
  });
  assert.match(bscBob.back, /less about .* BNB in fees/);
  assert.match(bscBob.fee, /BNB on BNB Smart Chain/);
  assert.match(bscBob.fee, /At most .* BNB/);
  assert.match(bscBob.loud, /BNB Smart Chain fees are lower/);
  assert.doesNotMatch([bscBob.back, bscBob.fee, bscBob.loud, ...bscBob.fees_fold].join(" "), /\bETH\b|\bEthereum\b/);

  // --- M-2: Settings screen exposes collapsible Multi-EVM RPC fold
  await page.byId("pg-bar").all((n) => n.tag === "button" && textOf(n).includes("Settings"))[0].click();
  await page.flush();
  const stRoot = page.byId("pg-root");
  const sg = (id) => stRoot.all((n) => n.attrs.id === id)[0];
  const mcFold = sg("st-multichain");
  assert.ok(mcFold, "Multi-EVM RPC fold is rendered when EVM_L2_UI_ENABLED=true");
  assert.equal(mcFold.tag, "details");
  assert.equal(mcFold.open, false, "Multi-EVM fold starts closed");
  for (const prof of NEW_MAINNETS) {
    assert.equal(sg(`st-eth_${prof}_rpc`).value, EXPECTED_MAINNET_RPCS[prof].rpc, `${prof} rpc prefilled`);
    assert.equal(sg(`st-eth_${prof}_rpc2`).value, EXPECTED_MAINNET_RPCS[prof].rpc2, `${prof} rpc2 prefilled`);
  }

  // Validation error inside Multi-EVM fold opens it automatically
  sg("st-eth_polygon_rpc").value = "http://bad-poly";
  await sg("st-go").click();
  await page.flush();
  assert.equal(mcFold.open, true, "validation error inside Multi-EVM fold opens it");
  assert.equal(textOf(sg("st-err-eth_polygon_rpc")), "an https:// address");

  // Updating Polygon RPC saves cleanly
  sg("st-eth_polygon_rpc").value = "https://custom-poly.example";
  await sg("st-go").click();
  await page.flush();
  assert.equal(postedSettings[postedSettings.length - 1].eth.polygon.rpc, "https://custom-poly.example");
});

test("L-1: SwapSet.validateForm enforces PINNED_CONTRACT early on Base, Optimism, Arbitrum, Polygon, and BSC native swaps", () => {
  const ps = programsettings.defaults();
  const set = new SwapSet({ program: { runsDir: os.tmpdir(), settings: () => ({ dir: os.tmpdir() }) } });

  for (const prof of NEW_MAINNETS) {
    const okRes = set.validateForm(
      {
        role: "bob",
        profile: prof,
        contract_version: "1",
        noid_amount: "5",
        eth_amount: "0.01",
        contract: PINNED_MULTI_NATIVE,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
      ps,
    );
    assert.equal(okRes.ok, true, `${prof} pinned native passes validateForm: ${JSON.stringify(okRes.errors)}`);

    const badRes = set.validateForm(
      {
        role: "bob",
        profile: prof,
        contract_version: "1",
        noid_amount: "5",
        eth_amount: "0.01",
        contract: TEST_HTLC,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
      ps,
    );
    assert.equal(badRes.ok, false, `${prof} unpinned native contract must fail closed in validateForm`);
    assert.match(badRes.errors.contract, /pinned mainnet HTLC contract/i);

    const wrongErc20Pin = set.validateForm(
      {
        role: "bob",
        profile: prof,
        contract_version: "1",
        noid_amount: "5",
        eth_amount: "0.01",
        contract: PINNED_MULTI_ERC20,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
      ps,
    );
    assert.equal(wrongErc20Pin.ok, false, `${prof} ERC-20 pin on native swap must fail closed in validateForm`);
    assert.match(wrongErc20Pin.errors.contract, /pinned mainnet HTLC contract/i);
  }
});

// =================================================================================================
// 10. Wave B Hardening: L1 native pin symmetry, SwapSet summary/atStake + quit.js, gate.js,
//     phases/viewmodel/needtext/autopilot Multi-EVM & POL/BNB copy
// =================================================================================================

test("Wave B L-1 symmetry: Ethereum L1 (production, v=1) strictly enforces PINNED_CONTRACT.production in runsettings, invitation, and SwapSet.validateForm", () => {
  // runsettings.validate
  const l1Good = baseRunFields({ profile: "production", contract: PINNED_L1_NATIVE });
  assert.deepEqual(runsettings.validate(l1Good, { create: true }), []);
  assert.deepEqual(runsettings.validate(l1Good), []);

  const l1Bad = baseRunFields({ profile: "production", contract: TEST_HTLC });
  assert.ok(runsettings.validate(l1Bad, { create: true }).some((e) => /contract:.*pinned mainnet HTLC contract/.test(e)));
  assert.ok(runsettings.validate(l1Bad).some((e) => /contract:.*pinned mainnet HTLC contract/.test(e)));

  const l1Erc20OnNative = baseRunFields({ profile: "production", contract: swapform.PINNED_ERC20_CONTRACT.production });
  assert.ok(runsettings.validate(l1Erc20OnNative).some((e) => /contract:.*pinned mainnet HTLC contract/.test(e)));

  // invitation.parse
  const goodInv = invitation.build(
    { role: "bob", profile: "production", contract: PINNED_L1_NATIVE, contract_version: 1, amount_micronoid: "5000000", amount_wei: "1000000000000000", bob_noid: BOB_NOID },
    BOB_ETH,
  );
  assert.equal(invitation.parse(goodInv).ok, true);

  const tamperedInv = JSON.stringify({ ...JSON.parse(goodInv), contract: TEST_HTLC });
  const parsedTampered = invitation.parse(tamperedInv);
  assert.equal(parsedTampered.ok, false);
  assert.match(parsedTampered.why, /\(contract\)/);

  // SwapSet.validateForm
  const ps = programsettings.defaults();
  const set = new SwapSet({ program: { runsDir: os.tmpdir(), settings: () => ({ dir: os.tmpdir() }) } });
  const baseForm = {
    role: "bob",
    profile: "production",
    contract_version: "1",
    noid_amount: "5",
    eth_amount: "0.01",
    bob_noid: BOB_NOID,
    eth_payout: BOB_ETH,
    single_node_ok: false,
  };
  assert.equal(set.validateForm({ ...baseForm, contract: PINNED_L1_NATIVE }, ps).ok, true);
  const badForm = set.validateForm({ ...baseForm, contract: TEST_HTLC }, ps);
  assert.equal(badForm.ok, false);
  assert.match(badForm.errors.contract, /pinned mainnet HTLC contract/);
});

test("Wave B: SwapSet.summary() and atStake() emit profile, POL/BNB/ERC-20 asset, token_decimals, and feed quit.lineFor() accurately for BSC 18-dec USDT & POL/BNB", async () => {
  const { makeEnv } = require("./program-harness");
  const env = makeEnv();
  try {
    const set = new SwapSet({ program: env.program, deps: env.deps() });
    const polyPol = set.create({
      role: "bob",
      profile: "polygon",
      contract_version: "1",
      noid_amount: "5",
      eth_amount: "10",
      contract: PINNED_MULTI_NATIVE,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    });
    const bscBnb = set.create({
      role: "bob",
      profile: "bsc",
      contract_version: "1",
      noid_amount: "5",
      eth_amount: "0.5",
      contract: PINNED_MULTI_NATIVE,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    });
    const bscUsdt = set.create({
      role: "bob",
      profile: "bsc",
      eth_asset: "USDT",
      contract_version: "1",
      noid_amount: "5",
      token_amount: "10",
      contract: PINNED_MULTI_ERC20,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    });
    const polyUsdc = set.create({
      role: "bob",
      profile: "polygon",
      eth_asset: "USDC",
      contract_version: "1",
      noid_amount: "5",
      token_amount: "25",
      contract: PINNED_MULTI_ERC20,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    });

    for (const id of [polyPol, bscBnb, bscUsdt, polyUsdc]) {
      const sw = set.get(id);
      env.swapFile({ dir: sw.dir }, "bob");
      sw.snapshot = null;
    }

    const sPol = set.summary(set.get(polyPol));
    assert.equal(sPol.profile, "polygon");
    assert.equal(sPol.asset, "POL");
    assert.equal(sPol.network, "mainnet");
    assert.equal(sPol.give.coin, "pol");

    const sBnb = set.summary(set.get(bscBnb));
    assert.equal(sBnb.profile, "bsc");
    assert.equal(sBnb.asset, "BNB");
    assert.equal(sBnb.give.coin, "bnb");

    const sBscUsdt = set.summary(set.get(bscUsdt));
    assert.equal(sBscUsdt.profile, "bsc");
    assert.equal(sBscUsdt.asset, "USDT");
    assert.equal(sBscUsdt.token_decimals, 18);
    assert.equal(sBscUsdt.quote_amount, "10");

    const sPolyUsdc = set.summary(set.get(polyUsdc));
    assert.equal(sPolyUsdc.profile, "polygon");
    assert.equal(sPolyUsdc.asset, "USDC");
    assert.equal(sPolyUsdc.token_decimals, 6);
    assert.equal(sPolyUsdc.quote_amount, "25");

    const stake = set.atStake();
    const byId = (id) => stake.find((x) => x.swap_id === id);

    const aPol = byId(polyPol);
    assert.equal(aPol.profile, "polygon");
    assert.equal(aPol.asset, "POL");
    assert.equal(aPol.coins.asset, "POL");
    assert.match(quit.lineFor(aPol), /^You sell POL: 10 POL committed to this swap/);

    const aBnb = byId(bscBnb);
    assert.equal(aBnb.profile, "bsc");
    assert.equal(aBnb.asset, "BNB");
    assert.equal(aBnb.coins.asset, "BNB");
    assert.match(quit.lineFor(aBnb), /^You sell BNB: 0\.5 BNB committed to this swap/);

    const aBscUsdt = byId(bscUsdt);
    assert.equal(aBscUsdt.profile, "bsc");
    assert.equal(aBscUsdt.asset, "USDT");
    assert.equal(aBscUsdt.token_decimals, 18);
    assert.equal(aBscUsdt.coins.token_decimals, 18);
    assert.match(quit.lineFor(aBscUsdt), /^You sell USDT: 10 USDT committed to this swap/);
    assert.doesNotMatch(quit.lineFor(aBscUsdt), /10000000000000/);

    const aPolyUsdc = byId(polyUsdc);
    assert.equal(aPolyUsdc.profile, "polygon");
    assert.equal(aPolyUsdc.asset, "USDC");
    assert.equal(aPolyUsdc.token_decimals, 6);
    assert.match(quit.lineFor(aPolyUsdc), /^You sell USDC: 25 USDC committed to this swap/);

    // Multi-EVM form validation error wording
    const ps = programsettings.defaults();
    const badPolyAmt = set.validateForm(
      { role: "bob", profile: "polygon", contract_version: "1", noid_amount: "5", eth_amount: "0", contract: PINNED_MULTI_NATIVE, bob_noid: BOB_NOID, eth_payout: BOB_ETH, single_node_ok: false },
      ps,
    );
    assert.match(badPolyAmt.errors.eth_amount, /decimal amount of POL/);
    const badBscBobEth = set.validateForm(
      { role: "bob", profile: "bsc", contract_version: "1", noid_amount: "5", eth_amount: "0.1", contract: PINNED_MULTI_NATIVE, bob_noid: BOB_NOID, bob_eth: BOB_ETH, eth_payout: BOB_ETH, single_node_ok: false },
      ps,
    );
    assert.match(badBscBobEth.errors.bob_eth, /Bob's BNB Smart Chain address/);
    const badPolySingle = set.validateForm(
      { role: "bob", profile: "polygon", contract_version: "1", noid_amount: "5", eth_amount: "1", contract: PINNED_MULTI_NATIVE, bob_noid: BOB_NOID, eth_payout: BOB_ETH, single_node_ok: true },
      ps,
    );
    assert.match(badPolySingle.errors.single_node_ok, /not on Polygon PoS mainnet/);

    await set.stopAll();
  } finally {
    await env.cleanup();
  }
});

test("Wave B: gate.js uses BSC 18-dec fallback when token_decimals is absent and parameterizes Polygon/BSC/L2 copy", () => {
  // BSC mainnet (56) and testnet (97) fallback to 18 decimals when token_decimals is absent
  const bsc56Terms = { eth: { chain_id: 56, asset: "USDT", token_amount: "10000000000000000000" } };
  const bsc97Terms = { eth: { chain_id: 97, asset: "USDC", token_amount: "2500000000000000000" } };
  const poly137Terms = { eth: { chain_id: 137, asset: "USDC", token_amount: "25000000" } };
  assert.deepEqual(gate.expectedAmount({ unit: "ETH" }, bsc56Terms), { text: "10 USDT", scaled: 10000000000000000000n, unit: "USDT" });
  assert.deepEqual(gate.expectedAmount({ unit: "ETH" }, bsc97Terms), { text: "2.5 USDC", scaled: 2500000000000000000n, unit: "USDC" });
  assert.deepEqual(gate.expectedAmount({ unit: "ETH" }, poly137Terms), { text: "25 USDC", scaled: 25000000000000000000n, unit: "USDC" });

  // Parameterized describeSpend on Polygon POL and BSC BNB
  const polyTerms = { profile: "polygon", amount_micronoid: "5000000", eth: { chain_id: 137, asset: "POL", amount_wei: "10000000000000000000", contract: PINNED_MULTI_NATIVE, alice_receiver: ALICE_ETH, bob_sender: BOB_ETH } };
  const polyDesc = gate.describeSpend(gate.SPENDS["send-lock"], polyTerms, null);
  assert.equal(polyDesc.title, "Lock 10.000 POL");
  assert.match(polyDesc.lines.join(" "), /10\.000 POL leaves Bob's wallet .* on Polygon PoS chain 137/);
  assert.doesNotMatch(polyDesc.title + " " + polyDesc.lines.join(" "), /\bETH\b|\bEthereum\b/);

  const bscTerms = { profile: "bsc", amount_micronoid: "5000000", eth: { chain_id: 56, asset: "BNB", amount_wei: "500000000000000000", contract: PINNED_MULTI_NATIVE, alice_receiver: ALICE_ETH, bob_sender: BOB_ETH } };
  const bscRefundDesc = gate.describeSpend(gate.SPENDS["send-refund-eth"], bscTerms, null);
  assert.equal(bscRefundDesc.title, "Refund 0.500 BNB");
  assert.match(bscRefundDesc.lines.join(" "), /0\.500 BNB moves from the HTLC contract .* \(chain 56\)/);
  assert.doesNotMatch(bscRefundDesc.title + " " + bscRefundDesc.lines.join(" "), /\bETH\b|\bEthereum\b/);

  const bscRevealDesc = gate.describeSpend(gate.SPENDS["send-reveal"], bscTerms, null);
  assert.match(bscRevealDesc.title, /0\.500 BNB/);
  assert.match(bscRevealDesc.lines.join(" "), /on BNB Smart Chain/);
  assert.doesNotMatch(bscRevealDesc.title + " " + bscRevealDesc.lines.join(" "), /\bETH\b|\bEthereum\b/);

  // Ethereum L1 copy remains byte-identical
  const l1Terms = { profile: "production", amount_micronoid: "5000000", eth: { chain_id: 1, asset: "ETH", amount_wei: "1000000000000000", contract: PINNED_L1_NATIVE, alice_receiver: ALICE_ETH, bob_sender: BOB_ETH } };
  const l1Desc = gate.describeSpend(gate.SPENDS["send-lock"], l1Terms, null);
  assert.equal(l1Desc.title, "Lock 0.001 ETH");
  assert.match(l1Desc.lines[0], /on Ethereum chain 1\./);
});

test("Wave B: phases.js, viewmodel.js, needtext.js, and autopilot.js render POL/BNB/USDC/USDT and chain names instead of hardcoded ETH/Ethereum", () => {
  // phases.js
  assert.equal(phases.phaseInfo("bob", "locked").label, "ETH locked, waiting for the other person's reveal");
  assert.equal(phases.phaseInfo("bob", "locked", { profile: "production", asset: "ETH" }).label, "ETH locked, waiting for the other person's reveal");
  assert.equal(phases.phaseInfo("bob", "locked", { profile: "polygon", asset: "POL" }).label, "POL locked, waiting for the other person's reveal");
  assert.equal(phases.phaseInfo("bob", "locked", { profile: "bsc", asset: "BNB" }).label, "BNB locked, waiting for the other person's reveal");
  assert.equal(phases.phaseInfo("bob", "locked", { profile: "polygon", asset: "USDC" }).label, "USDC locked, waiting for the other person's reveal");
  assert.match(phases.phaseInfo("alice", "lock_seen", { profile: "polygon", asset: "POL" }).next, /budgets 5\)/);
  assert.match(phases.phaseInfo("alice", "lock_seen", { profile: "base", asset: "ETH" }).next, /budgets 24\)/);
  assert.match(phases.phaseInfo("alice", "lock_seen", { profile: "production", asset: "ETH" }).next, /usually 15 to 20 minutes; the engine budgets 19/);

  // viewmodel.js
  const polyInput = {
    role: "bob",
    now: 1_800_000_000,
    terms: {
      profile: "polygon",
      profile_explicit: true,
      amount_micronoid: "5000000",
      deadline_height: 2000,
      eth: { chain_id: 137, asset: "POL", amount_wei: "10000000000000000000", contract: PINNED_MULTI_NATIVE, alice_receiver: ALICE_ETH, bob_sender: BOB_ETH },
    },
    tick: {
      now: 1_800_000_000,
      phase_after: "locked",
      action: { action: "wait", reason: "waiting for Alice" },
      noid: { tip: 1000 },
      eth: { latest: 55000000, finalized: 54999900, chain_id: 137, lock: { state: "locked", timelock: 1_800_007_200 } },
      notes: [],
      alerts: [],
    },
    tick_mtime: 1_800_000_000,
  };
  const vm = viewmodel.buildView(polyInput);
  assert.equal(vm.phase.label, "POL locked, waiting for the other person's reveal");
  assert.doesNotMatch(vm.phase.label, /\bETH\b/);
  const legs = viewmodel.legsFor(vm, "bob");
  assert.equal(legs.give.symbol, "POL");
  assert.equal(legs.give.coin, "eth");
  assert.equal(legs.get.symbol, "NOID");
  assert.equal(legs.get.coin, "noid");
  assert.doesNotMatch(JSON.stringify(vm.abort), /\bETH\b|\bEthereum\b/);
  assert.match(JSON.stringify(vm.abort), /\bPOL\b/);

  // needtext.js
  const ntPol = needtext.parts(
    { spend: "send-reveal-replace", label: "Re-send reveal", reason: "stuck", need_kind: "stuck" },
    { role: "alice", asset: "USDC", header: { profile: "polygon", chain_id: 137, asset: "USDC" } },
    1_800_000_000,
  );
  assert.match(ntPol.coins, /their USDC back/);
  assert.ok(ntPol.steps.some((s) => /more POL in the swap key/.test(s)));
  assert.doesNotMatch(ntPol.what + " " + ntPol.coins + " " + ntPol.steps.join(" "), /\bEthereum\b|\bETH\b/);

  const ntBnb = needtext.parts(
    { spend: "send-lock", label: "Lock", reason: "engine alert", need_kind: "engine_alert" },
    { role: "bob", asset: "BNB", header: { profile: "bsc", chain_id: 56, asset: "BNB" } },
    1_800_000_000,
  );
  assert.match(ntBnb.coins, /Your BNB is in this swap's own key/);
  assert.doesNotMatch(ntBnb.what + " " + ntBnb.coins, /\bETH\b/);

  const ntBnbRefund = needtext.parts(
    { spend: "send-refund-eth", label: "Refund", reason: "refused", need_kind: "refused" },
    { role: "bob", asset: "BNB", header: { profile: "bsc", chain_id: 56, asset: "BNB" } },
    1_800_000_000,
  );
  assert.equal(ntBnbRefund.what, "Your BNB refund did not go through yet.");
  assert.match(ntBnbRefund.coins, /take this BNB back/);
  assert.doesNotMatch(ntBnbRefund.what + " " + ntBnbRefund.coins, /\bETH\b/);

  // autopilot.js assetOf, depositCoinsFor, statementText, finishedNotes
  const fakeAp = (profile) =>
    Object.assign(Object.create(autopilot.Autopilot.prototype), {
      programMode: () => true,
      claimProfile: () => profile,
      actions: { settingsSource: { load: () => ({ ok: true, settings: { profile } }) } },
      nothingLeftNow: (id) => id === "send-sweep-eth-bob" || id === "send-sweep-token-bob",
    });

  const apPoly = fakeAp("polygon");
  const polyPolRun = { terms: { profile: "polygon", eth: { chain_id: 137, asset: "POL" } } };
  const polyUsdcRun = { terms: { profile: "polygon", eth: { chain_id: 137, asset: "USDC" } } };
  assert.equal(apPoly.assetOf(polyPolRun), "POL");
  assert.deepEqual(apPoly.depositCoinsFor("alice", polyPolRun), ["NOID", "POL"]);
  assert.deepEqual(apPoly.depositCoinsFor("bob", polyPolRun), ["POL"]);
  assert.equal(apPoly.assetOf(polyUsdcRun), "USDC");
  assert.deepEqual(apPoly.depositCoinsFor("bob", polyUsdcRun), ["USDC", "POL"]);
  const polyFinished = apPoly.finishedNotes("bob", polyPolRun);
  assert.ok(polyFinished.some((s) => s.includes("Only dust POL is left in this swap's Polygon PoS key")));
  assert.ok(polyFinished.some((s) => s.includes("No ERC-20 tokens are left in this swap's Polygon PoS key")));

  const apBsc = fakeAp("bsc");
  const bscBnbRun = { terms: { profile: "bsc", eth: { chain_id: 56, asset: "BNB" } } };
  const bscUsdtRun = { terms: { profile: "bsc", eth: { chain_id: 56, asset: "USDT" } } };
  assert.equal(apBsc.assetOf(bscBnbRun), "BNB");
  assert.deepEqual(apBsc.depositCoinsFor("alice", bscBnbRun), ["NOID", "BNB"]);
  assert.deepEqual(apBsc.depositCoinsFor("bob", bscBnbRun), ["BNB"]);
  assert.equal(apBsc.assetOf(bscUsdtRun), "USDT");
  assert.deepEqual(apBsc.depositCoinsFor("bob", bscUsdtRun), ["USDT", "BNB"]);
  const bscFinished = apBsc.finishedNotes("bob", bscBnbRun);
  assert.ok(bscFinished.some((s) => s.includes("Only dust BNB is left in this swap's BNB Smart Chain key")));

  assert.match(autopilot.statementText("producer_share_ack", "One producer mined 50 %.", { asset: "POL", profile: "polygon" }), /protects my POL/);
  assert.match(autopilot.statementText("producer_share_ack", "One producer mined 50 %.", { asset: "BNB", profile: "bsc" }), /protects my BNB/);
  assert.match(autopilot.statementText("producer_share_ack", "One producer mined 50 %."), /protects my ETH/);
});
