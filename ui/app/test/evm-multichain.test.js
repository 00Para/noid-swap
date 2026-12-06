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
const programsettings = require("../lib/programsettings");
const production = require("../lib/production");
const runsettings = require("../lib/runsettings");
const launchfacts = require("../lib/launchfacts");
const viewmodel = require("../lib/viewmodel");
const autopilot = require("../lib/autopilot");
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
  assert.equal(swapform.PROGRAM_PROFILES.base.eth_start_margin, 7200);
  assert.equal(swapform.PROGRAM_PROFILES.optimism.eth_start_margin, 7200);
  assert.equal(swapform.PROGRAM_PROFILES.polygon.eth_start_margin, 7200);
  assert.equal(swapform.PROGRAM_PROFILES.arbitrum.eth_start_margin, 40000);
  assert.equal(swapform.PROGRAM_PROFILES.bsc.eth_start_margin, 10000);

  // MAINNET_PROFILES & MAINNET_CHAIN_IDS helpers
  assert.deepEqual([...swapform.MAINNET_PROFILES].sort(), ALL_MAINNETS.slice().sort());
  assert.deepEqual([...swapform.MAINNET_CHAIN_IDS].sort((a, b) => a - b), [1, 10, 56, 137, 8453, 42161]);
});

test("swapform.js fail-closed pins: L1/sepolia unchanged, all 5 new EVM mainnets are null and cannot be overridden by settings", () => {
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
    assert.equal(swapform.PINNED_CONTRACT[prof], null, `${prof} native pin is null`);
    assert.equal(swapform.PINNED_ERC20_CONTRACT[prof], null, `${prof} ERC-20 pin is null`);
    assert.equal(swapform.programPinFor(prof, attackerSettings), null, `${prof} native pin ignores settings override`);
    assert.equal(swapform.programPinFor(prof, attackerSettings, "USDC"), null, `${prof} USDC pin ignores settings override`);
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

test("invitation.js fails closed on all 5 new EVM mainnets while pinned contracts are null", () => {
  for (const profile of NEW_MAINNETS) {
    const nativePayload = {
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
    const rNative = invitation.parse(JSON.stringify(nativePayload));
    assert.equal(rNative.ok, false, `${profile} native mainnet must fail closed`);
    assert.match(rNative.why, /not yet deployed/i);

    const usdcSpec = swapform.assetSpecFor(profile, "USDC");
    const erc20Payload = {
      kind: invitation.KIND,
      v: 2,
      network: profile,
      asset: "USDC",
      token: usdcSpec.token,
      contract: TEST_ERC20_HTLC,
      contract_version: 1,
      noid_micronoid: "5000000",
      token_amount: usdcSpec.decimals === 18 ? "10000000000000000000" : "10000000",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    };
    const rErc20 = invitation.parse(JSON.stringify(erc20Payload));
    assert.equal(rErc20.ok, false, `${profile} ERC-20 mainnet must fail closed`);
    assert.match(rErc20.why, /not yet deployed/i);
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

test("orderbook.js Multi-EVM CHAIN_SPECS, fail-closed mainnets, 18-dec BSC refPriceFromMarketRef, and Binance-Peg warning", () => {
  for (const chain of NEW_MAINNETS) {
    const spec = orderbook.CHAIN_SPECS[chain];
    assert.ok(spec, `CHAIN_SPECS has ${chain}`);
    assert.equal(Object.getPrototypeOf(spec.networks), null);
    assert.equal(Object.isFrozen(spec.networks), true);
    assert.equal(spec.networks.mainnet.pinnedContract, null);
    assert.equal(spec.networks.mainnet.pinnedErc20Contract, null);

    // Mainnet fails closed while pins are null
    const nativeSym = swapform.nativeAssetOf(chain);
    const resNative = orderbook.resolveOrderSpec(chain, "mainnet", nativeSym);
    assert.equal(resNative.ok, false);
    assert.equal(resNative.code, "MAINNET_NOT_DEPLOYED");
    const resUsdc = orderbook.resolveOrderSpec(chain, "mainnet", "USDC");
    assert.equal(resUsdc.ok, false);
    assert.equal(resUsdc.code, "MAINNET_NOT_DEPLOYED");
  }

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

test("programsettings.js backfills missing Multi-EVM profile entries in parseValid() without breaking legacy settings.json", () => {
  const legacy = programsettings.defaults();
  for (const p of [...NEW_MAINNETS, ...NEW_TESTNETS]) delete legacy.eth[p];
  assert.deepEqual(Object.keys(legacy.eth).sort(), ["production", "rehearsal", "sepolia"]);

  // Direct validate() also accepts legacy 3-profile eth objects
  assert.deepEqual(programsettings.validate(legacy), {});

  // parseValid() auto-backfills every new EVM profile to { rpc: null, rpc2: null }
  const loaded = programsettings.parseValid(JSON.stringify(legacy));
  for (const p of [...NEW_MAINNETS, ...NEW_TESTNETS]) {
    assert.deepEqual(loaded.eth[p], { rpc: null, rpc2: null }, `${p} auto-backfilled`);
  }

  // Configured Multi-EVM RPCs validate cleanly; identical rpc/rpc2 or bad URL fails
  loaded.eth.base = { rpc: "https://mainnet.base.org", rpc2: "https://base.publicnode.com" };
  loaded.eth.bsc = { rpc: "https://bsc-dataseed.binance.org", rpc2: null };
  assert.deepEqual(programsettings.validate(loaded), {});

  const dup = structuredClone(loaded);
  dup.eth.base.rpc2 = "https://mainnet.base.org/path";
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
  assert.equal(runsettings.ethStartMarginFor("base"), 7200);
  assert.equal(runsettings.ethStartMarginFor("optimism"), 7200);
  assert.equal(runsettings.ethStartMarginFor("polygon"), 7200);
  assert.equal(runsettings.ethStartMarginFor("arbitrum"), 40000);
  assert.equal(runsettings.ethStartMarginFor("bsc"), 10000);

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

  // All 5 new EVM mainnets fail closed because pinned contracts are null
  for (const prof of NEW_MAINNETS) {
    const probs = runsettings.validate(baseRunFields({ profile: prof }), { create: true });
    assert.ok(probs.some((s) => s.startsWith("contract:") && /not yet deployed/i.test(s)), `${prof} fails closed: ${probs}`);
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

test("steps/common.js passes --mainnet for all 6 mainnet EVM profiles and release-scope.js keeps EVM_L2_UI_ENABLED = false", () => {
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

  assert.equal(releaseScope.EVM_L2_UI_ENABLED, false);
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

  // Polygon mainnet: 5000 POL passes ETH_DEC regex (only blocked by undeployed mainnet pin, never by eth_amount regex!)
  const poly5000 = set.validateForm(
    {
      role: "bob",
      profile: "polygon",
      contract_version: "1",
      noid_amount: "500",
      eth_amount: "5000",
      contract: TEST_HTLC,
      bob_noid: BOB_NOID,
      eth_payout: BOB_ETH,
      single_node_ok: false,
    },
    ps,
  );
  assert.equal(poly5000.ok, false);
  assert.equal(poly5000.errors.eth_amount, undefined, `5000 POL must pass ETH_DEC regex: ${JSON.stringify(poly5000.errors)}`);
  assert.equal(poly5000.errors.gas_price_gwei, undefined, "Polygon default fee cap 100 gwei passes");
  assert.equal(poly5000.errors.priority_fee_gwei, undefined, "Polygon default tip 30 gwei <= 100 gwei passes");

  // BSC mainnet: 2500 USDT (18 decimals) passes ETH_DEC regex and uses BSC default fee cap 5 gwei / tip null
  const bsc2500 = set.validateForm(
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
  assert.equal(bsc2500.ok, false);
  assert.equal(bsc2500.errors.token_amount, undefined, `2500 18-dec BSC USDT must pass ETH_DEC: ${JSON.stringify(bsc2500.errors)}`);
  assert.equal(bsc2500.errors.gas_price_gwei, undefined);
  assert.equal(bsc2500.errors.priority_fee_gwei, undefined);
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
