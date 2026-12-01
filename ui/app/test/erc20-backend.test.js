"use strict";
/*
 * Comprehensive Phase 3A backend test suite for No1d Swap v0.3.0 (Ethereum ERC-20 USDT + USDC atomic swaps):
 * - Cross-track frozen constants, EIP-55 allowlists, pinned contracts, code hash parity
 * - no1dinv1: v: 2 byte-for-byte parity with No1dSwap.github.io/js/invite-codec.js + all rejection paths
 * - run.json v: 1 backward compatibility & v: 2 ERC-20 schema, FIXED_AFTER_CREATE, canonicalBytes, fail-closed mainnet
 * - config.termsFrom ERC-20 forwarding, offerpost.js v: 2 preview/post/fail-closed
 * - launchfacts.js 6-dec math, ERC-20 gas ceilings, Alice payout never subtracts ETH wei, share() returns null
 * - marketref.js direct NOID/USD reference rate with eth_usd: null + ($1 peg assumed)
 * - limitstext.js Tether/Circle issuer freeze/blacklist/upgrade + $1 depeg risk vs admin-free HTLC
 * - keccak.js erc20LockIdOf & steps/lock.js approvalText v2 byte-for-byte parity with eth/scripts/live.js
 * - dryrun.js poseidon_erc20 lock_eth (0xe39948b1), reveal_eth, refund_eth, sweep_token (0xa9059cbb) + tamper detection
 * - steps/prepare.js, steps/join.js CLI flags (--eth-asset, --eth-token, --eth-amount-units; never --eth-amount-wei)
 * - steps/walletstatus.js + walletrun.js wallet-status-token parsing
 * - steps/walletsweep.js + gate.js + autopilot.js: ordered token-before-ETH sweeps, typed "500 USDT", dual deposits, stablecoin_issuer_risk, programTermsHash
 * - settlement.js (approveTxHash + approveResetTxHash + token sweep receipts, share_bp: null)
 * - viewmodel.js + swapset.js + server.js (formProfileView assets, POST /api/newswap v2 & mainnet fail-closed, GET /api/run, isEndedAndSwept)
 * - practice.js + demo.js optional USDT/USDC practice runs (address-free placeholder invariant preserved)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const swapform = require("../lib/swapform");
const runsettings = require("../lib/runsettings");
const { termsFrom } = require("../lib/config");
const invitation = require("../lib/invitation");
const offerpost = require("../lib/offerpost");
const toolhash = require("../lib/toolhash");
const launchfacts = require("../lib/launchfacts");
const marketref = require("../lib/marketref");
const limitstext = require("../lib/limitstext");
const keccak = require("../lib/keccak");
const dryrun = require("../lib/dryrun");
const lockStep = require("../lib/steps/lock");
const prepareStep = require("../lib/steps/prepare");
const joinStep = require("../lib/steps/join");
const walletStatusStep = require("../lib/steps/walletstatus");
const walletSweepStep = require("../lib/steps/walletsweep");
const { parseWalletStatus, ethAddressProblem, noidAddressProblem } = require("../lib/walletrun");
const gate = require("../lib/gate");
const { Autopilot, AUTO_ORDER, requiredStatements, statementText } = require("../lib/autopilot");
const settlement = require("../lib/settlement");
const viewmodel = require("../lib/viewmodel");
const backupset = require("../lib/backupset");
const stepexec = require("../lib/stepexec");
const Practice = require("../lib/practice");
const Demo = require("../lib/demo");
const { makeEnv, TERMS: HARNESS_TERMS } = require("./program-harness");
const { makeHarness } = require("./steps-fixtures/harness");
const { BOB_NOID, ALICE_NOID, NOID_PAYOUT } = require("./steps-fixtures/settings");
const { decodeBech32m } = require("../lib/bech32");

const live = require("../../../eth/scripts/live");

// Valid EIP-55 addresses for fixtures (never colliding with tokens or pinned contracts)
const BOB_ETH = "0x1111111111111111111111111111111111111111";
const ALICE_ETH = "0x2222222222222222222222222222222222222222";
const REHEARSAL_CONTRACT = "0x3333333333333333333333333333333333333333";
const MAINNET_FAKE_CONTRACT = "0x4444444444444444444444444444444444444444";
const CONTRACT_ROOT = NOID_PAYOUT;

const SEPOLIA_USDT = "0x1adE36a1905c705CE492c4889c0509D4F2e64467";
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const MAINNET_USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const MAINNET_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const REHEARSAL_USDT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const REHEARSAL_USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const SEPOLIA_ERC20_HTLC = "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33";
const MAINNET_ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
const SEPOLIA_NATIVE_HTLC = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const MAINNET_NATIVE_HTLC = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const ERC20_CODE_HASH = "0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624";

function baseMainnetErc20Run(overrides = {}) {
  const asset = overrides.eth_asset || "USDT";
  const token = overrides.eth_token !== undefined ? overrides.eth_token : asset === "USDC" ? MAINNET_USDC : MAINNET_USDT;
  return baseSepoliaErc20Run({
    profile: "production",
    chain_id: 1,
    contract: MAINNET_ERC20_HTLC,
    eth_asset: asset,
    eth_token: token,
    eth_token_amount: "100000000",
    single_node_ok: false,
    noid_rpc: "http://127.0.0.1:28445",
    noid_rpc2: "http://127.0.0.1:28446",
    eth_rpc: "https://eth1.example",
    eth_rpc2: "https://eth2.example",
    gas_price_gwei: "1",
    priority_fee_gwei: "0.05",
    ...overrides,
  });
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "no1d-erc20-"));

function baseSepoliaErc20Run(overrides = {}) {
  const asset = overrides.eth_asset || "USDT";
  const token = overrides.eth_token !== undefined ? overrides.eth_token : asset === "USDC" ? SEPOLIA_USDC : SEPOLIA_USDT;
  return {
    role: "bob",
    profile: "sepolia",
    chain_id: 11155111,
    contract: SEPOLIA_ERC20_HTLC,
    lock_kind: "poseidon",
    variant: "raw",
    contract_version: 1,
    amount_micronoid: "10000000",
    amount_wei: "0",
    eth_asset: asset,
    eth_token: token,
    eth_token_amount: "25000000",
    alice_noid: null,
    bob_noid: BOB_NOID,
    alice_eth: null,
    bob_eth: null,
    noid_payout: null,
    eth_payout: BOB_ETH,
    noid_rpc: "http://127.0.0.1:28445",
    noid_rpc2: null,
    noid_rpc2_remote: false,
    eth_rpc: "https://sepolia.example",
    eth_rpc2: null,
    eth_rpc2_remote: false,
    single_node_ok: true,
    rpc_timeout_s: 30,
    gas_price_gwei: null,
    priority_fee_gwei: null,
    deploy_block: null,
    hc_lead: 10,
    eth_start_margin: 1000,
    lock_precheck_timeout_s: null,
    alert_url: null,
    handover: null,
    ...overrides,
  };
}

// =================================================================================================
// 1. Frozen constants, allowlists, toolhash parity
// =================================================================================================

test("frozen cross-track ERC-20 constants, allowlists, caps, issuers, and toolhash parity", () => {
  assert.equal(swapform.HTLC_POSEIDON_ERC20_CODE_HASH, ERC20_CODE_HASH);
  assert.equal(swapform.HTLC_POSEIDON_ERC20_CODE_HASH_HEX, ERC20_CODE_HASH.slice(2));
  assert.deepEqual([...swapform.ASSETS], ["ETH", "USDT", "USDC"], "USDT listed before USDC");
  assert.deepEqual([...swapform.ERC20_ASSETS], ["USDT", "USDC"]);
  assert.equal(swapform.PINNED_ERC20_CONTRACT.production, MAINNET_ERC20_HTLC, "mainnet ERC-20 HTLC is pinned to deployed contract");
  assert.equal(swapform.PINNED_ERC20_CONTRACT.sepolia, SEPOLIA_ERC20_HTLC);
  assert.equal(swapform.PINNED_ERC20_CONTRACT.rehearsal, null);
  assert.equal(swapform.ERC20_MAINNET_UNDEPLOYED_MSG, "ERC-20 mainnet HTLC is not yet deployed");
  for (const asset of ["USDT", "USDC"]) {
    assert.equal(swapform.ASSET_SPECS.production[asset].pinnedContract, MAINNET_ERC20_HTLC);
    assert.equal(swapform.programPinFor("production", {}, asset), MAINNET_ERC20_HTLC);
    assert.equal(
      swapform.programPinFor("production", { board: { pinned_htlc_erc20: { "1": MAINNET_FAKE_CONTRACT } } }, asset),
      MAINNET_ERC20_HTLC,
      `production ${asset} pin cannot be overridden by settings`,
    );
  }

  // Allowlisted EIP-55 addresses, caps, issuers
  assert.equal(swapform.ASSET_SPECS.production.USDT.token, MAINNET_USDT);
  assert.equal(swapform.ASSET_SPECS.production.USDT.issuer, "Tether");
  assert.equal(swapform.ASSET_SPECS.production.USDT.maxBaseUnits, 2_500_000_000n);
  assert.equal(swapform.ASSET_SPECS.production.USDC.token, MAINNET_USDC);
  assert.equal(swapform.ASSET_SPECS.production.USDC.issuer, "Circle");
  assert.equal(swapform.ASSET_SPECS.production.USDC.maxBaseUnits, 2_500_000_000n);
  assert.equal(swapform.ASSET_SPECS.sepolia.USDT.token, SEPOLIA_USDT);
  assert.equal(swapform.ASSET_SPECS.sepolia.USDT.maxBaseUnits, 25_000_000n);
  assert.equal(swapform.ASSET_SPECS.sepolia.USDC.token, SEPOLIA_USDC);
  assert.equal(swapform.ASSET_SPECS.sepolia.USDC.maxBaseUnits, 25_000_000n);
  assert.equal(swapform.ASSET_SPECS.rehearsal.USDT.token, REHEARSAL_USDT);
  assert.equal(swapform.ASSET_SPECS.rehearsal.USDC.token, REHEARSAL_USDC);

  // Parity with eth/scripts/live.js allowlists
  assert.equal(live.ALLOWED_ERC20_TOKENS[1].usdt.toLowerCase(), MAINNET_USDT.toLowerCase());
  assert.equal(live.ALLOWED_ERC20_TOKENS[1].usdc.toLowerCase(), MAINNET_USDC.toLowerCase());
  assert.equal(live.ALLOWED_ERC20_TOKENS[11155111].usdt.toLowerCase(), SEPOLIA_USDT.toLowerCase());
  assert.equal(live.ALLOWED_ERC20_TOKENS[11155111].usdc.toLowerCase(), SEPOLIA_USDC.toLowerCase());

  // Parity with swap-cli/src/params.rs code hash constant
  const paramsRs = fs.readFileSync(path.join(__dirname, "..", "..", "..", "swap-cli", "src", "params.rs"), "utf8");
  assert.ok(paramsRs.includes(swapform.HTLC_POSEIDON_ERC20_CODE_HASH_HEX), "swap-cli params.rs carries the same ERC-20 code hash");

  // toolhash.js includes htlc_poseidon_erc20_json
  assert.ok(toolhash.TOOL_KEYS.includes("htlc_poseidon_erc20_json"));
});

// =================================================================================================
// 2. Invitations v: 2 — byte-for-byte parity with No1dSwap.github.io/js/invite-codec.js
// =================================================================================================

test("no1dinv1: v: 2 invitations build/parse/encodeCode/parseCode + byte-for-byte parity with invite-codec.js", async () => {
  assert.deepEqual([...invitation.KEYS_V2], [
    "kind",
    "v",
    "network",
    "asset",
    "token",
    "contract",
    "contract_version",
    "noid_micronoid",
    "token_amount",
    "bob_noid",
    "bob_eth",
  ]);

  for (const [asset, token] of [["USDT", SEPOLIA_USDT], ["USDC", SEPOLIA_USDC]]) {
    const settings = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: asset, eth_token: token, eth_token_amount: "12500000" }));
    const jsonText = invitation.build(settings, BOB_ETH);
    const parsedObj = JSON.parse(jsonText);
    assert.deepEqual(Object.keys(parsedObj), [...invitation.KEYS_V2]);
    assert.equal(parsedObj.v, 2);
    assert.equal(parsedObj.asset, asset);
    assert.equal(parsedObj.token, token);
    assert.equal(parsedObj.token_amount, "12500000");
    assert.equal("eth_wei" in parsedObj, false);

    const parsed = invitation.parse(jsonText);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.fields.eth_asset, asset);
    assert.equal(parsed.fields.eth_token, token);
    assert.equal(parsed.fields.token_amount, "12.5");
    assert.equal(parsed.fields.contract, SEPOLIA_ERC20_HTLC);
    assert.equal(parsed.fields.profile, "sepolia");

    const code = invitation.encodeCode(settings, BOB_ETH);
    assert.ok(code.startsWith("no1dinv1:"));
    const decoded = invitation.parseCode(code);
    assert.equal(decoded.ok, true);
    assert.deepEqual(decoded.fields, parsed.fields);

    // Byte-for-byte parity against No1dSwap.github.io/js/invite-codec.js when NOID_SITE_REPO is explicitly set
    const codecPath = process.env.NOID_SITE_REPO
      ? path.join(path.resolve(process.env.NOID_SITE_REPO), "js", "invite-codec.js")
      : null;
    if (codecPath && fs.existsSync(codecPath)) {
      const codec = await import(pathToFileURL(codecPath).href);
      assert.deepEqual([...codec.KEYS_V2], [...invitation.KEYS_V2]);
      assert.equal(codec.ERC20_HTLC_CODE_HASH, swapform.HTLC_POSEIDON_ERC20_CODE_HASH);
      const fromCodec = codec.encodeInvite({
        network: "sepolia",
        asset,
        token,
        contract: SEPOLIA_ERC20_HTLC,
        contract_version: 1,
        noid_micronoid: "10000000",
        token_amount: "12500000",
        bob_noid: BOB_NOID,
        bob_eth: BOB_ETH,
      });
      assert.equal(fromCodec.ok, true);
      assert.equal(fromCodec.code, code, `${asset}: no1dinv1: v2 code matches invite-codec.js byte-for-byte`);
      const decCodec = codec.decodeInvite(code);
      assert.equal(decCodec.ok, true);
      assert.equal(decCodec.fields.asset, asset);
      assert.equal(decCodec.fields.token, token);
      assert.equal(decCodec.fields.token_amount, "12500000");
    }
  }

  // Mainnet v: 2 USDT/USDC accept the pinned mainnet ERC-20 HTLC within 2,500 caps
  for (const [asset, token] of [["USDT", MAINNET_USDT], ["USDC", MAINNET_USDC]]) {
    const mSettings = runsettings.newSettings(baseMainnetErc20Run({ eth_asset: asset, eth_token: token, eth_token_amount: "2500000000" }));
    const mJson = invitation.build(mSettings, BOB_ETH);
    const mParsed = invitation.parse(mJson);
    assert.equal(mParsed.ok, true, JSON.stringify(mParsed));
    assert.equal(mParsed.fields.profile, "production");
    assert.equal(mParsed.fields.eth_asset, asset);
    assert.equal(mParsed.fields.eth_token, token);
    assert.equal(mParsed.fields.contract, MAINNET_ERC20_HTLC);
    assert.equal(mParsed.fields.token_amount, "2500");

    const mCode = invitation.encodeCode(mSettings, BOB_ETH);
    assert.ok(mCode.startsWith("no1dinv1:"));
    const mDecoded = invitation.parseCode(mCode);
    assert.equal(mDecoded.ok, true, JSON.stringify(mDecoded));
    assert.deepEqual(mDecoded.fields, mParsed.fields);

    const codecPath = process.env.NOID_SITE_REPO
      ? path.join(path.resolve(process.env.NOID_SITE_REPO), "js", "invite-codec.js")
      : null;
    if (codecPath && fs.existsSync(codecPath)) {
      const codec = await import(pathToFileURL(codecPath).href);
      const fromCodec = codec.encodeInvite({
        network: "mainnet",
        asset,
        token,
        contract: MAINNET_ERC20_HTLC,
        contract_version: 1,
        noid_micronoid: "10000000",
        token_amount: "2500000000",
        bob_noid: BOB_NOID,
        bob_eth: BOB_ETH,
      });
      assert.equal(fromCodec.ok, true);
      assert.equal(fromCodec.code, mCode, `mainnet ${asset}: no1dinv1: v2 code matches invite-codec.js byte-for-byte`);
    }
  }

  // Mainnet v: 2 build() refuses unpinned/wrong contracts
  for (const badContract of [MAINNET_FAKE_CONTRACT, BOB_ETH, MAINNET_NATIVE_HTLC, SEPOLIA_ERC20_HTLC, MAINNET_USDT]) {
    assert.throws(
      () =>
        invitation.build(
          {
            v: 2,
            role: "bob",
            profile: "production",
            eth_asset: "USDT",
            eth_token: MAINNET_USDT,
            eth_token_amount: "1000000",
            amount_micronoid: "1000000",
            amount_wei: "0",
            contract: badContract,
            contract_version: 1,
            bob_noid: BOB_NOID,
          },
          BOB_ETH,
        ),
      /contract/,
      `mainnet build() must refuse unpinned/wrong contract ${badContract}`,
    );
  }

  // Structural & adversarial rejections on parse()
  const baseV2 = () => ({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "sepolia",
    asset: "USDT",
    token: SEPOLIA_USDT,
    contract: SEPOLIA_ERC20_HTLC,
    contract_version: 1,
    noid_micronoid: "10000000",
    token_amount: "25000000",
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  });
  const reject = (obj, label) => {
    const r = invitation.parse(JSON.stringify(obj));
    assert.equal(r.ok, false, `expected reject: ${label}`);
  };
  reject({ ...baseV2(), extra: 1 }, "unknown key");
  reject({ ...baseV2(), eth_wei: "0" }, "eth_wei in v2");
  reject({ ...baseV2(), asset: "ETH" }, "ETH in v2");
  reject({ ...baseV2(), token: MAINNET_USDT }, "wrong-network token");
  reject({ ...baseV2(), token: SEPOLIA_USDT.toLowerCase() }, "non-EIP-55 lowercase token");
  reject({ ...baseV2(), token: "0x9999999999999999999999999999999999999999" }, "non-allowlisted token");
  reject({ ...baseV2(), contract: SEPOLIA_USDT }, "contract === token");
  reject({ ...baseV2(), contract: SEPOLIA_NATIVE_HTLC }, "contract === native ETH pin");
  reject({ ...baseV2(), bob_eth: SEPOLIA_USDT }, "bob_eth === token");
  reject({ ...baseV2(), bob_eth: SEPOLIA_ERC20_HTLC }, "bob_eth === contract");
  reject({ ...baseV2(), token_amount: "25000001" }, "over sepolia cap");
  reject({ ...baseV2(), token_amount: "0" }, "zero token_amount");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: MAINNET_FAKE_CONTRACT }, "mainnet unpinned fake contract");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: "0x5555555555555555555555555555555555555555" }, "mainnet unpinned arbitrary contract");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: MAINNET_NATIVE_HTLC }, "mainnet native ETH contract");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: SEPOLIA_ERC20_HTLC }, "mainnet using Sepolia ERC-20 contract");
  reject({ ...baseV2(), network: "mainnet", token: SEPOLIA_USDT, contract: MAINNET_ERC20_HTLC }, "mainnet with Sepolia token");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: MAINNET_ERC20_HTLC, contract_version: 2 }, "mainnet contract_version 2");
  reject({ ...baseV2(), network: "mainnet", token: MAINNET_USDT, contract: MAINNET_ERC20_HTLC, token_amount: "2500000001" }, "over mainnet cap");
});

// =================================================================================================
// 3. run.json v: 1 backward compatibility & v: 2 ERC-20 + config.termsFrom
// =================================================================================================

test("run.json v: 1 backward compat + v: 2 ERC-20 schema, FIXED_AFTER_CREATE, canonicalBytes, mainnet pin enforcement", () => {
  const dir = tmp();
  // v1 native ETH stays exact 33 keys
  const v1 = runsettings.newSettings({
    role: "bob",
    profile: "sepolia",
    chain_id: 11155111,
    contract: SEPOLIA_NATIVE_HTLC,
    lock_kind: "poseidon",
    variant: "raw",
    contract_version: 1,
    amount_micronoid: "10000000",
    amount_wei: "1000000000000000",
    alice_noid: null,
    bob_noid: BOB_NOID,
    alice_eth: null,
    bob_eth: null,
    noid_payout: null,
    eth_payout: BOB_ETH,
    noid_rpc: "http://127.0.0.1:28445",
    noid_rpc2: null,
    noid_rpc2_remote: false,
    eth_rpc: "https://sepolia.example",
    eth_rpc2: null,
    eth_rpc2_remote: false,
    single_node_ok: true,
    rpc_timeout_s: 30,
    gas_price_gwei: null,
    priority_fee_gwei: null,
    deploy_block: null,
    hc_lead: 10,
    eth_start_margin: 1000,
    lock_precheck_timeout_s: null,
    alert_url: null,
    handover: null,
  });
  assert.equal(v1.v, 1);
  assert.equal(Object.keys(v1).length, 33);
  assert.equal(runsettings.assetOf(v1), "ETH");

  // v2 ERC-20 USDT & USDC (36 keys)
  const v2Usdt = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: "USDT", eth_token: SEPOLIA_USDT }));
  assert.equal(v2Usdt.v, 2);
  assert.equal(Object.keys(v2Usdt).length, 36);
  assert.equal(v2Usdt.amount_wei, "0");
  assert.equal(v2Usdt.lock_kind, "poseidon");
  assert.equal(runsettings.assetOf(v2Usdt), "USDT");

  runsettings.write(dir, v2Usdt, { create: true });
  const loaded = runsettings.load(dir);
  assert.deepEqual(loaded, v2Usdt);

  // FIXED_AFTER_CREATE includes v, eth_asset, eth_token, eth_token_amount
  for (const k of ["v", "eth_asset", "eth_token", "eth_token_amount"]) {
    assert.ok(runsettings.FIXED_AFTER_CREATE.includes(k), `FIXED_AFTER_CREATE has ${k}`);
  }
  const mutated = { ...v2Usdt, eth_token_amount: "1000000" };
  assert.throws(() => runsettings.write(dir, mutated), /fixed when the swap is made/);
  assert.notEqual(runsettings.canonicalBytes(v2Usdt), runsettings.canonicalBytes(mutated));

  // Rejections on v2
  assert.throws(() => runsettings.newSettings(baseSepoliaErc20Run({ amount_wei: "1" })), /amount_wei/);
  assert.throws(() => runsettings.newSettings(baseSepoliaErc20Run({ contract: SEPOLIA_NATIVE_HTLC })), /native ETH/);
  assert.throws(() => runsettings.newSettings(baseSepoliaErc20Run({ contract: SEPOLIA_USDT })), /token/);
  assert.throws(() => runsettings.newSettings(baseSepoliaErc20Run({ eth_token_amount: "25000001" })), /cap|most/i);
  // Mainnet v2 accepts pinned mainnet ERC-20 HTLC and valid USDT/USDC within 2,500 caps
  for (const [asset, token] of [["USDT", MAINNET_USDT], ["USDC", MAINNET_USDC]]) {
    const mRun = runsettings.newSettings(baseMainnetErc20Run({ eth_asset: asset, eth_token: token, eth_token_amount: "2500000000" }));
    assert.equal(mRun.v, 2);
    assert.equal(mRun.profile, "production");
    assert.equal(mRun.chain_id, 1);
    assert.equal(mRun.contract, MAINNET_ERC20_HTLC);
    assert.equal(mRun.eth_asset, asset);
    assert.equal(mRun.eth_token, token);
    assert.equal(mRun.eth_token_amount, "2500000000");
    assert.equal(mRun.amount_wei, "0");
    const mDir = tmp();
    runsettings.write(mDir, mRun, { create: true });
    assert.deepEqual(runsettings.load(mDir), mRun);
  }

  // Mainnet v2 still refuses unpinned/wrong contracts, wrong tokens, and over-cap amounts
  for (const badContract of [MAINNET_FAKE_CONTRACT, "0x5555555555555555555555555555555555555555", SEPOLIA_ERC20_HTLC]) {
    assert.throws(
      () => runsettings.newSettings(baseMainnetErc20Run({ contract: badContract })),
      /must be the pinned mainnet ERC-20 HTLC contract/,
      `mainnet runsettings must refuse unpinned contract ${badContract}`,
    );
  }
  assert.throws(() => runsettings.newSettings(baseMainnetErc20Run({ contract: MAINNET_NATIVE_HTLC })), /native ETH|pinned mainnet ERC-20/);
  assert.throws(() => runsettings.newSettings(baseMainnetErc20Run({ contract: MAINNET_USDT })), /token|pinned mainnet ERC-20/);
  assert.throws(() => runsettings.newSettings(baseMainnetErc20Run({ eth_token: SEPOLIA_USDT })), /allowlisted/);
  assert.throws(() => runsettings.newSettings(baseMainnetErc20Run({ eth_token_amount: "2500000001" })), /cap|most/i);

  // config.termsFrom(object, bundle) forwards eth.asset, eth.token, eth.token_decimals, eth.token_amount
  const tEth = termsFrom(null, {
    params: {
      profile: "sepolia",
      deadline_height: 200,
      lock_by_height: 150,
      h_create: 100,
      eth: { chain_id: 11155111, contract: SEPOLIA_NATIVE_HTLC, amount_wei: "1000000000000000" },
    },
  });
  assert.equal(tEth.eth.asset, "ETH");
  assert.equal(tEth.eth.token, null);
  assert.equal(tEth.eth.token_decimals, 18);
  assert.equal(tEth.eth.token_amount, null);

  const tUsdt = termsFrom(null, {
    params: {
      profile: "sepolia",
      deadline_height: 200,
      lock_by_height: 150,
      h_create: 100,
      eth: {
        chain_id: 11155111,
        contract: SEPOLIA_ERC20_HTLC,
        lock_kind: "poseidon",
        asset: "usdt",
        token: SEPOLIA_USDT,
        amount_wei: "25000000",
      },
    },
  });
  assert.equal(tUsdt.eth.asset, "USDT");
  assert.equal(tUsdt.eth.token, SEPOLIA_USDT.toLowerCase());
  assert.equal(tUsdt.eth.token_decimals, 6);
  assert.equal(tUsdt.eth.token_amount, "25000000");
});

// =================================================================================================
// 4. offerpost.js v: 2
// =================================================================================================

test("offerpost.js supports v: 2 USDT/USDC preview on Sepolia & mainnet and refuses unpinned contracts", () => {
  const s = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: "USDT", eth_token: SEPOLIA_USDT, eth_token_amount: "25000000" }));
  const code = invitation.encodeCode(s, BOB_ETH);
  const pv = offerpost.previewOf({ code, note: "Test USDT offer" });
  assert.equal(pv.network, "sepolia");
  assert.equal(pv.asset, "USDT");
  assert.equal(pv.token, SEPOLIA_USDT);
  assert.ok(pv.lines.some((r) => r.k === "You give" && r.v === "25 USDT"), JSON.stringify(pv.lines));
  assert.ok(pv.lines.some((r) => r.k === "Token" && r.v.includes(SEPOLIA_USDT)), JSON.stringify(pv.lines));

  // Mainnet ERC-20 offers accept pinned mainnet contract (both USDT and USDC within 2,500 cap)
  for (const [asset, token] of [["USDT", MAINNET_USDT], ["USDC", MAINNET_USDC]]) {
    const ms = runsettings.newSettings(baseMainnetErc20Run({ eth_asset: asset, eth_token: token, eth_token_amount: "100000000" }));
    const mCode = invitation.encodeCode(ms, BOB_ETH);
    const mpv = offerpost.previewOf({ code: mCode, note: `Mainnet ${asset} offer` });
    assert.equal(mpv.network, "mainnet");
    assert.equal(mpv.asset, asset);
    assert.equal(mpv.token, token);
    assert.ok(mpv.lines.some((r) => r.k === "You give" && r.v === `100 ${asset}`), JSON.stringify(mpv.lines));
    assert.ok(mpv.lines.some((r) => r.k === "Token" && r.v.includes(token)), JSON.stringify(mpv.lines));
    assert.ok(mpv.lines.some((r) => r.k === "Contract" && r.v === MAINNET_ERC20_HTLC), JSON.stringify(mpv.lines));
  }

  // Mainnet ERC-20 offers refuse unpinned/wrong contracts, wrong tokens, and over-cap amounts
  for (const badContract of [MAINNET_FAKE_CONTRACT, MAINNET_NATIVE_HTLC, SEPOLIA_ERC20_HTLC]) {
    const badJson = JSON.stringify({
      kind: "no1d-swap-invitation",
      v: 2,
      network: "mainnet",
      asset: "USDC",
      token: MAINNET_USDC,
      contract: badContract,
      contract_version: 1,
      noid_micronoid: "10000000",
      token_amount: "100000000",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    });
    assert.throws(() => offerpost.previewOf({ code: badJson }), /contract|pinned/i, `offerpost must refuse ${badContract}`);
  }
  const overCapMainnet = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "mainnet",
    asset: "USDC",
    token: MAINNET_USDC,
    contract: MAINNET_ERC20_HTLC,
    contract_version: 1,
    noid_micronoid: "10000000",
    token_amount: "2500000001",
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  });
  assert.throws(() => offerpost.previewOf({ code: overCapMainnet }), /limit/i);
});

// =================================================================================================
// 5. launchfacts.js, marketref.js, limitstext.js
// =================================================================================================

test("launchfacts.js 6-dec ERC-20 rate, ERC-20 gas table, get_after_fees never subtracts ETH wei, share() returns null", () => {
  // 10 NOID (10_000_000 micro) for 25 USDT (25_000_000 base units)
  const r = launchfacts.rate("10000000", "25000000", { asset: "USDT" });
  assert.equal(r.asset, "USDT");
  assert.equal(r.noid_in_quote, "2.5");
  assert.equal(r.quote_in_noid, "0.4");
  assert.deepEqual(launchfacts.rateParts(r), ["1 NOID = 2.5 USDT", "1 USDT = 0.4 NOID"]);

  // 100 NOID for 25 USDC -> 1 NOID = 0.25 USDC, 1 USDC = 4 NOID
  const r2 = launchfacts.rate("100000000", "25000000", { asset: "USDC" });
  assert.equal(r2.noid_in_quote, "0.25");
  assert.equal(r2.quote_in_noid, "4");

  // Alice launch facts on USDT: get_after_fees is EXACT full 25 USDT, never subtracting ETH gas wei!
  const lAlice = launchfacts.launch({
    profile: "sepolia",
    role: "alice",
    asset: "USDT",
    tokenAmount: "25000000",
    amountMicro: "10000000",
    amountWei: "0",
    capGwei: "2",
    tipGwei: "0.05",
    baseFee: { base_fee_wei: "1000000000", at: 1000 },
    nowMs: 2000,
    fundingFeeMicro: "9000",
    maxFeeMicro: 50000,
  });
  assert.equal(lAlice.asset, "USDT");
  assert.equal(lAlice.get_after_fees, "25", "Alice receives full 25 USDT without subtracting ETH gas wei");
  assert.equal(
    lAlice.fees.happy.eth_steps.reduce((a, s) => a + BigInt(s.ceiling), 0n),
    launchfacts.ERC20_GAS.reveal.ceiling + launchfacts.ERC20_GAS.erc20Sweep.ceiling + launchfacts.ERC20_GAS.ethSweep.ceiling,
  );
  assert.equal(lAlice.fees.share_bp, null, "ERC-20 launch fees never mix ETH wei with 6-dec token units");

  // Bob launch facts on USDC: happy includes approve + lock + ethSweep
  const lBob = launchfacts.launch({
    profile: "sepolia",
    role: "bob",
    asset: "USDC",
    tokenAmount: "25000000",
    amountMicro: "10000000",
    amountWei: "0",
    capGwei: "2",
    tipGwei: "0.05",
    baseFee: { base_fee_wei: "1000000000", at: 1000 },
    nowMs: 2000,
  });
  assert.equal(lBob.asset, "USDC");
  assert.equal(
    lBob.fees.happy.eth_steps.reduce((a, s) => a + BigInt(s.ceiling), 0n),
    launchfacts.ERC20_GAS.approve.ceiling + launchfacts.ERC20_GAS.lock.ceiling + launchfacts.ERC20_GAS.ethSweep.ceiling,
  );

  // share() refuses to mix ETH wei with 6-dec token units
  assert.equal(launchfacts.share(500000n, "0", 9000n, "10000000", { asset: "USDT" }), null);
  assert.equal(launchfacts.share(500000n, "25000000", 9000n, "10000000", { asset: "USDC" }), null);
  assert.ok(launchfacts.share(50000000000000n, "1000000000000000", 9000n, "10000000", { asset: "ETH" }) > 0);
});

test("marketref.js direct NOID/USD reference for USDT/USDC works with eth_usd: null + ($1 peg assumed)", () => {
  const now = 1_800_000_000_000;
  const refNoEth = {
    eth_usd: null,
    noid_usd: 0.5,
    venue: "TestExchange",
    volume: 25000,
    generated_ms: now - 60_000,
    noid_ts_ms: now - 60_000,
    noid_stale: false,
  };
  // Native ETH cannot show without eth_usd
  assert.equal(marketref.view(refNoEth, now, 1000, { asset: "ETH" }).state, "unavailable");
  // USDT & USDC work directly from noid_usd alone (1 USD = 2 NOID -> 1 USDT = 2 NOID)
  const vUsdt = marketref.view(refNoEth, now, 2, { asset: "USDT" });
  assert.equal(vUsdt.state, "ok");
  assert.match(vUsdt.ref_line, /1 USDT ≈ 2 NOID/);
  assert.match(vUsdt.ref_line, /\$1 peg assumed/);
  assert.equal(vUsdt.far, false);

  const vFar = marketref.view(refNoEth, now, 3, { asset: "USDC" });
  assert.equal(vFar.state, "ok");
  assert.equal(vFar.far, true, "50% off triggers far warning");
  assert.match(vFar.swap_line, /50 % above the reference/);
});

test("limitstext.js distinguishes admin-free HTLC from Tether/Circle issuer freeze/blacklist/upgrade + $1 depeg risk", () => {
  const ethRows = limitstext.rows({ asset: "ETH" }).rows;
  const usdtRows = limitstext.rows({ asset: "USDT" }).rows;
  const usdcRows = limitstext.rows({ asset: "USDC" }).rows;
  assert.equal(usdtRows.find((r) => r.id === "lose").items.length, ethRows.find((r) => r.id === "lose").items.length + 1);
  assert.equal(usdcRows.find((r) => r.id === "lose").items.length, ethRows.find((r) => r.id === "lose").items.length + 1);
  const joinAll = (rs) => rs.map((r) => `${r.heading} ${r.verdict || ""} ${r.text || ""} ${(r.items || []).join(" ")}`).join(" ");
  const usdtText = joinAll(usdtRows);
  const usdcText = joinAll(usdcRows);
  assert.match(usdtText, /no owner, no pause and no upgrade key|None on the swap contracts/i);
  assert.match(usdtText, /Tether/);
  assert.match(usdtText, /freeze|blacklist/i);
  assert.match(usdtText, /\$1 peg/i);
  assert.match(usdcText, /no owner, no pause and no upgrade key|None on the swap contracts/i);
  assert.match(usdcText, /Circle/);
  assert.match(usdcText, /freeze|blacklist/i);
  assert.match(usdcText, /\$1 peg/i);
});

// =================================================================================================
// 6. keccak.erc20LockIdOf + lock.approvalText v2 byte-for-byte parity with eth/scripts/live.js
// =================================================================================================

test("keccak.erc20LockIdOf and lock.approvalText v2 match eth/scripts/live.js byte-for-byte", () => {
  const lockWord = "0x" + "ab".repeat(32);
  const timelock = 1_800_050_000;
  const amount = 25_000_000n;

  // erc20LockIdOf parity with live.computeLockIdErc20Local
  const ours = keccak.erc20LockIdOf(BOB_ETH, ALICE_ETH, SEPOLIA_USDT, amount, lockWord, timelock);
  const theirs = live.computeLockIdErc20Local(BOB_ETH, ALICE_ETH, SEPOLIA_USDT, amount, lockWord, timelock);
  assert.equal(ours, theirs, "erc20LockIdOf matches live.js computeLockIdErc20Local");

  // approvalText v2 parity (13 lines, \n-terminated) for USDT & USDC
  for (const [asset, token] of [["usdt", SEPOLIA_USDT], ["usdc", SEPOLIA_USDC]]) {
    const terms = {
      chainId: 11155111,
      contract: SEPOLIA_ERC20_HTLC,
      lockKind: "poseidon_erc20",
      codeHash: ERC20_CODE_HASH,
      asset,
      token,
      bobSender: BOB_ETH,
      receiver: ALICE_ETH,
      amountWei: "25000000",
      lockWord,
      tReveal: timelock,
      decidedAt: 1_800_000_000,
    };
    const stepText = lockStep.approvalText(terms);
    const liveText = live.approvalText(terms);
    assert.equal(stepText, liveText, `${asset}: approvalText v2 matches live.js byte-for-byte`);
    assert.equal(stepText.split("\n").length, 14, "13 lines + trailing newline");
    assert.equal(stepText.split("\n")[0], "noid-swap lock approval v2");
    assert.equal(lockStep.approvalHash(terms), live.approvalTermsHash(terms), `${asset}: approvalHash matches live.js`);
  }

  // v1 native ETH approvalText remains byte-identical
  const nativeTerms = {
    chainId: 11155111,
    contract: SEPOLIA_NATIVE_HTLC,
    lockKind: "poseidon",
    codeHash: "0x" + "cc".repeat(32),
    bobSender: BOB_ETH,
    receiver: ALICE_ETH,
    amountWei: "1000000000000000",
    lockWord,
    tReveal: timelock,
    decidedAt: 1_800_000_000,
  };
  assert.equal(lockStep.approvalText(nativeTerms), live.approvalText(nativeTerms));
  assert.equal(lockStep.approvalText(nativeTerms).split("\n").length, 12, "11 lines + trailing newline");
});

// =================================================================================================
// 7. dryrun.js ERC-20 verification (lock_eth 0xe39948b1 + sweep_token 0xa9059cbb + tampering)
// =================================================================================================

function pad32(hexNoPrefix) {
  return hexNoPrefix.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}
function padUint(n) {
  return BigInt(n).toString(16).padStart(64, "0");
}

test("dryrun.js verifies poseidon_erc20 lock_eth (0xe39948b1) & sweep_token (0xa9059cbb) and catches tampering", () => {
  assert.equal(dryrun.SEL_NEWLOCK_ERC20, "0xe39948b1");
  assert.equal(dryrun.SEL_ERC20_TRANSFER, "0xa9059cbb");

  const lockWord = "0x" + decodeBech32m(CONTRACT_ROOT, "o", 32).bytes.toString("hex");
  const nowS = 1_800_000_000;
  const timelock = nowS + 5000;
  const amount = "25000000";
  const expectedLockId = keccak.erc20LockIdOf(BOB_ETH, ALICE_ETH, SEPOLIA_USDT, amount, lockWord, timelock);
  const data = dryrun.SEL_NEWLOCK_ERC20 + pad32(lockWord) + padUint(timelock) + pad32(ALICE_ETH) + pad32(SEPOLIA_USDT) + padUint(amount);

  const terms = {
    eth: {
      chain_id: 11155111,
      contract: SEPOLIA_ERC20_HTLC,
      lock_kind: "poseidon_erc20",
      asset: "USDT",
      token: SEPOLIA_USDT,
      token_decimals: 6,
      token_amount: amount,
      amount_wei: amount,
      alice_receiver: ALICE_ETH,
      bob_sender: BOB_ETH,
    },
    claim_authority: CONTRACT_ROOT,
    hashlock: lockWord,
  };
  const tick = {
    now: nowS,
    action: {
      action: "lock_eth",
      receiver: ALICE_ETH,
      amount_wei: amount,
      t_reveal: timelock,
      hashlock: lockWord,
      token: SEPOLIA_USDT,
      asset: "USDT",
      lock_kind: "poseidon_erc20",
    },
    eth: { chain_id: 11155111 },
  };
  const validDry = {
    dryRun: true,
    sent: false,
    chainId: 11155111,
    lockKind: "poseidon_erc20",
    asset: "USDT",
    token: SEPOLIA_USDT,
    tokenAmount: amount,
    from: BOB_ETH,
    to: SEPOLIA_ERC20_HTLC,
    valueWei: "0",
    amountWei: amount,
    receiver: ALICE_ETH,
    timelock,
    lockWord,
    expectedLockId,
    data,
    gasEstimate: "150000",
    feeCheck: { ok: true, capGwei: "2" },
    approveNeeded: true,
    approveAllowance: "0",
  };

  const okRes = dryrun.checkDryRun("lock_eth", JSON.stringify(validDry), { terms, tick, now: nowS });
  assert.equal(okRes.all_ok, true, JSON.stringify(okRes.rows.filter((r) => r.ok === false)));

  // Adversarial tampering cases on ERC-20 lock_eth
  const badValue = dryrun.checkDryRun("lock_eth", JSON.stringify({ ...validDry, valueWei: "1" }), { terms, tick, now: nowS });
  assert.equal(badValue.all_ok, false, "non-zero ETH valueWei on ERC-20 lock must fail");

  const badTokenData = dryrun.SEL_NEWLOCK_ERC20 + pad32(lockWord) + padUint(timelock) + pad32(ALICE_ETH) + pad32(SEPOLIA_USDC) + padUint(amount);
  const badTok = dryrun.checkDryRun("lock_eth", JSON.stringify({ ...validDry, data: badTokenData }), { terms, tick, now: nowS });
  assert.equal(badTok.all_ok, false, "wrong token address inside calldata must fail");

  const badAmtData = dryrun.SEL_NEWLOCK_ERC20 + pad32(lockWord) + padUint(timelock) + pad32(ALICE_ETH) + pad32(SEPOLIA_USDT) + padUint("99999999");
  const badAmt = dryrun.checkDryRun("lock_eth", JSON.stringify({ ...validDry, data: badAmtData }), { terms, tick, now: nowS });
  assert.equal(badAmt.all_ok, false, "wrong amount inside calldata must fail");

  const badId = dryrun.checkDryRun("lock_eth", JSON.stringify({ ...validDry, expectedLockId: "0x" + "00".repeat(32) }), { terms, tick, now: nowS });
  assert.equal(badId.all_ok, false, "wrong expectedLockId must fail");

  // sweep_token verification (ERC-20 transfer(payout, amount) with valueWei === "0")
  const ALICE_PAYOUT = "0x5555555555555555555555555555555555555555";
  const sweepData = dryrun.SEL_ERC20_TRANSFER + pad32(ALICE_PAYOUT) + padUint(amount);
  const validSweep = {
    dryRun: true,
    sent: false,
    chainId: 11155111,
    lockKind: "poseidon_erc20",
    tokenOnly: true,
    asset: "USDT",
    token: SEPOLIA_USDT,
    from: ALICE_ETH,
    to: SEPOLIA_USDT,
    sweep: { payout: ALICE_PAYOUT },
    valueWei: "0",
    tokenAmount: amount,
    data: sweepData,
    gasEstimate: "65000",
    feeCheck: { ok: true },
  };
  const sweepOk = dryrun.checkDryRun("sweep_token", JSON.stringify(validSweep), {
    terms,
    role: "alice",
    ethPayout: ALICE_PAYOUT,
  });
  assert.equal(sweepOk.all_ok, true, JSON.stringify(sweepOk.rows.filter((r) => r.ok === false)));

  // Tampered recipient in transfer calldata
  const evilSweepData = dryrun.SEL_ERC20_TRANSFER + pad32(MAINNET_FAKE_CONTRACT) + padUint(amount);
  const sweepEvil = dryrun.checkDryRun(
    "sweep_token",
    JSON.stringify({ ...validSweep, data: evilSweepData }),
    { terms, role: "alice", ethPayout: ALICE_PAYOUT },
  );
  assert.equal(sweepEvil.all_ok, false, "tampered ERC-20 transfer recipient must fail");

  const sweepNonZeroWei = dryrun.checkDryRun(
    "sweep_token",
    JSON.stringify({ ...validSweep, valueWei: "1000" }),
    { terms, role: "alice", ethPayout: ALICE_PAYOUT },
  );
  assert.equal(sweepNonZeroWei.all_ok, false, "non-zero valueWei on token sweep must fail");
});

// =================================================================================================
// 8. steps/prepare.js, steps/join.js CLI args, walletstatus + parseWalletStatus, walletsweep guard
// =================================================================================================

test("steps/prepare.js passes --eth-asset, --eth-token, --eth-amount-units (never --eth-amount-wei) for ERC-20", async () => {
  const settings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "alice",
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      eth_token_amount: "25000000",
      bob_eth: BOB_ETH,
      noid_payout: ALICE_NOID,
      eth_payout: ALICE_ETH,
    }),
  );
  const h = makeHarness({ ctx: { settings } });
  try {
    h.write("wallet-addresses.txt", `ROLE=alice\nALICE_NOID=${ALICE_NOID}\nALICE_ETH=${ALICE_ETH}\n`);
    h.write("wallet-setup/noid-wallet.json", '{"sealed":"w"}\n');
    h.write("wallet-setup/eth-key.json", '{"sealed":"k"}\n');
    h.scenario({
      swapCli: {
        "new-alice": {
          stdout: `${JSON.stringify({ hashlock: `0x${"de".repeat(32)}`, claim_authority: CONTRACT_ROOT, contract_root: CONTRACT_ROOT, params: { profile: "sepolia", deadline_height: 281100, max_fee_micronoid: 50000, eth: { chain_id: 11155111, lock_kind: "poseidon", asset: "usdt", token: SEPOLIA_USDT } } })}\n`,
          stderr: "bundle check: 0123456789abcdef ok\n",
        },
        "wallet address": { stdout: JSON.stringify({ address: ALICE_NOID, payout: ALICE_NOID, contract_root: CONTRACT_ROOT }) },
        "ethkey address": { stdout: JSON.stringify({ address: ALICE_ETH, payout: ALICE_ETH, role: "alice" }) },
        status: { stdout: JSON.stringify({ phase: "created", profile: "sepolia", h_create: 280550, lock_by_height: 280600, deadline_height: 281100 }) },
      },
    });
    const r = await prepareStep.prepare({
      ...h.ctx,
      rpcPost: async (_url, body) => {
        const m = JSON.parse(body);
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: m.method === "paranoid_blockCount" ? 280500 : 6000 });
      },
    });
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const newAlice = h.calls("swapCli").find((c) => c.argv[0] === "new-alice");
    assert.ok(newAlice, "new-alice called");
    assert.equal(newAlice.argv[newAlice.argv.indexOf("--eth-asset") + 1], "usdt");
    assert.equal(newAlice.argv[newAlice.argv.indexOf("--eth-token") + 1], SEPOLIA_USDT);
    assert.equal(newAlice.argv[newAlice.argv.indexOf("--eth-amount-units") + 1], "25000000");
    assert.equal(newAlice.argv.includes("--eth-amount-wei"), false, "must NOT pass --eth-amount-wei for ERC-20");
  } finally {
    h.cleanup();
  }
});

test("steps/join.js passes --eth-asset, --eth-token, --eth-amount-units (never --eth-amount-wei) for ERC-20", async () => {
  const settings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "bob",
      eth_asset: "USDC",
      eth_token: SEPOLIA_USDC,
      eth_token_amount: "25000000",
      eth_payout: BOB_ETH,
    }),
  );
  const h = makeHarness({ ctx: { settings } });
  try {
    h.write("wallet-addresses.txt", `ROLE=bob\nBOB_ETH=${BOB_ETH}\n`);
    h.write("wallet-setup/eth-key.json", '{"sealed":"k"}\n');
    const bundlePath = path.join(h.root, "alice.bundle.json");
    fs.writeFileSync(
      bundlePath,
      JSON.stringify({
        hashlock: `0x${"de".repeat(32)}`,
        claim_authority: CONTRACT_ROOT,
        contract_root: CONTRACT_ROOT,
        params: {
          profile: "sepolia",
          variant: "raw",
          contract_version: 1,
          deadline_height: 281100,
          lock_by_height: 280600,
          h_create: 280550,
          max_fee_micronoid: 50000,
          amount_micronoid: 10000000,
          bob_noid: BOB_NOID,
          eth: {
            chain_id: 11155111,
            contract: SEPOLIA_ERC20_HTLC,
            lock_kind: "poseidon",
            asset: "usdc",
            token: SEPOLIA_USDC,
            amount_wei: "25000000",
            alice_receiver: ALICE_ETH,
            bob_sender: BOB_ETH,
          },
        },
      }),
    );
    h.scenario({
      swapCli: {
        "ethkey address": { stdout: JSON.stringify({ address: BOB_ETH, payout: BOB_ETH, role: "bob" }) },
        "new-bob": { stdout: "bundle check: 0123456789abcdef ok\n", writeOut: '{"phase":"received"}\n' },
        status: { stdout: JSON.stringify({ phase: "received", profile: "sepolia", variant: "raw", lock_by_height: 280600, deadline_height: 281100 }) },
      },
    });
    const SETUP_STUB = path.join(__dirname, "steps-fixtures", "stub-swap-cli-setup.js");
    const r = await joinStep.join({ ...h.ctx, tools: { ...h.ctx.tools, swapCli: [process.execPath, SETUP_STUB] } }, bundlePath);
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const newBob = h.calls("swapCli").find((c) => c.argv[0] === "new-bob");
    assert.ok(newBob, "new-bob called");
    assert.equal(newBob.argv[newBob.argv.indexOf("--eth-asset") + 1], "usdc");
    assert.equal(newBob.argv[newBob.argv.indexOf("--eth-token") + 1], SEPOLIA_USDC);
    assert.equal(newBob.argv[newBob.argv.indexOf("--eth-amount-units") + 1], "25000000");
    assert.equal(newBob.argv.includes("--eth-amount-wei"), false, "must NOT pass --eth-amount-wei for ERC-20");
  } finally {
    h.cleanup();
  }
});

test("walletstatus emits wallet-status-token: alongside wallet-status-eth: and parseWalletStatus parses both", async () => {
  const settings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "bob",
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      eth_token_amount: "25000000",
      eth_payout: BOB_ETH,
    }),
  );
  const h = makeHarness({ ctx: { settings } });
  try {
    h.swapFile("bob");
    h.write("wallet-addresses.txt", `ROLE=bob\nBOB_ETH=${BOB_ETH}\n`);
    h.scenario({
      swapCli: {
        "ethkey address": { code: 0, stdout: JSON.stringify({ address: ALICE_ETH, payout: ALICE_ETH, role: "alice" }) },
        "ethkey emit": { code: 0, stdout: `0x${"5ca1ab1e".repeat(8)}\n` },
      },
      liveJs: {
        reserve: {
          code: 3, // live.js exits 3 when covered === false (token shortfall)
          stdout: JSON.stringify({
            address: BOB_ETH,
            asset: "USDT",
            token: SEPOLIA_USDT,
            amountWei: "0",
            reserveWei: "5000000000000000",
            requiredWei: "5000000000000000",
            balanceWei: "6000000000000000",
            shortfallWei: "0",
            ethCovered: true,
            tokenRequired: "25000000",
            tokenBalance: "10000000",
            tokenShortfall: "15000000",
            tokenCovered: false,
            covered: false,
            keyChecked: true,
          }),
        },
      },
    });
    const r = await walletStatusStep.walletStatus(h.ctx, "bob");
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const text = r.stdout;
    assert.match(text, /wallet-status-eth:.*covered=true/);
    assert.match(text, /wallet-status-token:.*asset=USDT.*required=25000000.*balance=10000000.*shortfall=15000000.*covered=false/);

    const parsed = parseWalletStatus(text, "bob");
    assert.equal(parsed.ok, true);
    assert.equal(parsed.eth.covered, true);
    assert.equal(parsed.token.asset, "USDT");
    assert.equal(parsed.token.token, SEPOLIA_USDT.toLowerCase());
    assert.equal(parsed.token.required, "25000000");
    assert.equal(parsed.token.balance, "10000000");
    assert.equal(parsed.token.shortfall, "15000000");
    assert.equal(parsed.token.covered, false);
  } finally {
    h.cleanup();
  }
});

test("walletsweep enforces --token-only and strictly blocks ETH sweep before token sweep marker or confirmed 0 balance", async () => {
  const settings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "alice",
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      eth_token_amount: "25000000",
      bob_eth: BOB_ETH,
      noid_payout: ALICE_NOID,
      eth_payout: ALICE_ETH,
    }),
  );
  const h = makeHarness({ ctx: { settings } });
  try {
    h.swapFile("alice");
    h.write("wallet-addresses.txt", `ROLE=alice\nALICE_ETH=${ALICE_ETH}\n`);
    h.scenario({
      swapCli: {
        "ethkey address": { code: 0, stdout: JSON.stringify({ address: ALICE_ETH, payout: ALICE_ETH, role: "alice" }) },
        "ethkey emit": { code: 0, stdout: `0x${"5ca1ab1e".repeat(8)}\n` },
      },
      liveJs: {
        sweep: {
          code: 0,
          stdout: JSON.stringify({
            dryRun: false,
            sent: true,
            tokenOnly: true,
            asset: "USDT",
            token: SEPOLIA_USDT,
            txHash: "0x" + "77".repeat(32),
          }),
          stderr: `sent: 0x${"77".repeat(32)}\n`,
        },
      },
    });

    // 1. ETH send sweep WITHOUT token marker and WITHOUT tokenBalanceZero -> refused (exit 3), live.js NOT called
    const blocked = await walletSweepStep.walletSweep(h.ctx, "eth", "alice", { dryRun: false });
    assert.equal(blocked.code, 3, `${blocked.stdout}\n${blocked.stderr}`);
    assert.equal(h.calls("liveJs").length, 0, "live.js must never be called when ERC-20 token sweep hasn't finished");
    assert.match(blocked.stdout, /USDT|token/i);

    // 2. Token sweep passes --token-only and writes wallet-swept-token-alice.marker
    const tokRes = await walletSweepStep.walletSweep(h.ctx, "token", "alice", { dryRun: false });
    assert.equal(tokRes.code, 0, `${tokRes.stdout}\n${tokRes.stderr}`);
    const liveCall = h.calls("liveJs").find((c) => c.argv[0] === "sweep");
    assert.ok(liveCall && liveCall.argv.includes("--token-only"), "live.js sweep receives --token-only");
    assert.equal(h.exists("wallet-swept-token-alice.marker"), true, "wallet-swept-token-alice.marker written");

    // 3. Now ETH send sweep IS allowed (marker exists!)
    h.clearCalls();
    const ethRes = await walletSweepStep.walletSweep(h.ctx, "eth", "alice", { dryRun: false });
    assert.equal(ethRes.code, 0, `${ethRes.stdout}\n${ethRes.stderr}`);
    assert.equal(h.calls("liveJs").length, 1);
    assert.equal(h.calls("liveJs")[0].argv.includes("--token-only"), false);
    assert.equal(h.exists("wallet-swept-eth-alice.marker"), true);
  } finally {
    h.cleanup();
  }
});

// =================================================================================================
// 9. gate.js + autopilot.js + backupset.js + stepexec.js
// =================================================================================================

test("gate.js dynamic typed confirmation ('500 USDT'), dual deposit check, and token_sweep_first guard", () => {
  const erc20Terms = {
    amount_micronoid: 10_000_000,
    eth: {
      asset: "USDT",
      token: SEPOLIA_USDT,
      token_decimals: 6,
      token_amount: "500000000",
      amount_wei: "500000000",
      contract: SEPOLIA_ERC20_HTLC,
      bob_sender: BOB_ETH,
      alice_receiver: ALICE_ETH,
    },
  };
  const bobLock = gate.expectedAmount(gate.SPENDS["send-lock"], erc20Terms);
  assert.equal(bobLock.text, "500 USDT");
  assert.equal(bobLock.unit, "USDT");
  assert.equal(gate.typedMatches(gate.SPENDS["send-lock"], erc20Terms, "500 USDT"), true);
  assert.equal(gate.typedMatches(gate.SPENDS["send-lock"], erc20Terms, "500.000000 usdt"), true);
  assert.equal(gate.typedMatches(gate.SPENDS["send-lock"], erc20Terms, "500 ETH"), false);

  const aliceTokSweep = gate.expectedAmount(gate.WALLET_SPENDS["send-sweep-token-alice"], erc20Terms);
  assert.equal(aliceTokSweep.text, "500 USDT");
  assert.equal(aliceTokSweep.unit, "USDT");

  // Dual deposit check for Bob: token short vs eth short vs both covered
  const nowS = 1_800_000_000;
  const now = nowS * 1000;
  const mkStatus = (ethCov, tokCov) => ({
    ok: true,
    at_ms: now - 10_000,
    eth: { address: BOB_ETH, balance_wei: ethCov ? "5000000000000000" : "100", shortfall_wei: ethCov ? "0" : "4999999999999900", covered: ethCov, key_checked: true },
    token: { address: BOB_ETH, asset: "USDT", token: SEPOLIA_USDT, required: "500000000", balance: tokCov ? "500000000" : "100000000", shortfall: tokCov ? "0" : "400000000", covered: tokCov, key_checked: true },
  });
  const checkDeps = (ethCov, tokCov) => {
    const reasons = [];
    gate.walletDepositReasons(gate.SPENDS["send-lock"], erc20Terms, { status: mkStatus(ethCov, tokCov) }, nowS, (code, text) => reasons.push({ code, text }));
    return reasons;
  };
  const rTokShort = checkDeps(true, false);
  assert.ok(rTokShort.some((r) => r.code === "deposit_short"), JSON.stringify(rTokShort));
  const rEthShort = checkDeps(false, true);
  assert.ok(rEthShort.some((r) => r.code === "reserve_short"), JSON.stringify(rEthShort));
  const rBothOk = checkDeps(true, true);
  assert.deepEqual(rBothOk, []);

  // sweep_eth on ERC-20 blocked with token_sweep_first when tokenSweptOrZero !== true
  const sweepRun = {
    terms: erc20Terms,
    roles: { alice: { tick: { now: nowS - 5, phase_after: "done", events_applied_to_file: true, action: { action: "wait" }, eth: { chain_id: 11155111 } }, tick_mtime: nowS - 5 } },
  };
  const sweepDry = {
    id: "dry-sweep-eth-alice",
    file: "eth-sweep-alice-dry-1.json",
    at: nowS - 5,
    at_ms: now - 5_000,
    exit_code: 0,
    ok: true,
    result: { all_ok: true, rows: [] },
  };
  const evBlocked = gate.evaluateSpend(gate.WALLET_SPENDS["send-sweep-eth-alice"], {
    run: sweepRun,
    dry: sweepDry,
    wallet: { on: true, isErc20: true },
    tokenSweptOrZero: false,
    nowMs: now,
  });
  assert.equal(evBlocked.ok, false);
  assert.ok(evBlocked.reasons.some((r) => r.code === "token_sweep_first"), JSON.stringify(evBlocked.reasons));

  // Unblocked when tokenSweptOrZero === true
  const evAllowed = gate.evaluateSpend(gate.WALLET_SPENDS["send-sweep-eth-alice"], {
    run: sweepRun,
    dry: sweepDry,
    wallet: { on: true, isErc20: true },
    tokenSweptOrZero: true,
    nowMs: now,
  });
  assert.ok(!evAllowed.reasons.some((r) => r.code === "token_sweep_first"));
});

test("autopilot.js: stablecoin_issuer_risk, programTermsHash binding, dynamic depositCoins, strict token-before-ETH sweep order", () => {
  // Ordered sweep order: token strictly before ETH for both Alice and Bob
  assert.ok(AUTO_ORDER.indexOf("send-sweep-token-alice") >= 0);
  assert.ok(AUTO_ORDER.indexOf("send-sweep-token-alice") < AUTO_ORDER.indexOf("send-sweep-eth-alice"));
  assert.ok(AUTO_ORDER.indexOf("send-sweep-token-bob") >= 0);
  assert.ok(AUTO_ORDER.indexOf("send-sweep-token-bob") < AUTO_ORDER.indexOf("send-sweep-eth-bob"));

  // stepexec maps send-sweep-token-{alice,bob}
  assert.deepEqual(stepexec.STEP_OF["send-sweep-token-alice"], { step: "walletSweep", kind: "token" });
  assert.deepEqual(stepexec.STEP_OF["send-sweep-token-bob"], { step: "walletSweep", kind: "token" });

  // backupset includes token sweep markers
  assert.ok(backupset.OTHER_INCLUDED_FILES.includes("wallet-swept-token-alice.marker"));
  assert.ok(backupset.OTHER_INCLUDED_FILES.includes("wallet-swept-token-bob.marker"));
  assert.equal(backupset.classifyPath("wallet-swept-token-alice.marker"), "include");
  assert.equal(backupset.classifyPath("wallet-swept-token-bob.marker"), "include");

  // stablecoin_issuer_risk statement required for both Alice & Bob on USDT/USDC, absent on ETH
  for (const role of ["alice", "bob"]) {
    assert.ok(!requiredStatements(role, true, false, true, false, { asset: "ETH" }).includes("stablecoin_issuer_risk"));
    assert.ok(requiredStatements(role, true, false, true, false, { asset: "USDT" }).includes("stablecoin_issuer_risk"));
    assert.ok(requiredStatements(role, true, false, true, false, { asset: "USDC" }).includes("stablecoin_issuer_risk"));
  }
  const txtUsdt = statementText("stablecoin_issuer_risk", null, { asset: "USDT" });
  const txtUsdc = statementText("stablecoin_issuer_risk", null, { asset: "USDC" });
  assert.match(txtUsdt, /Tether/);
  assert.match(txtUsdt, /freeze|blacklist/i);
  assert.match(txtUsdc, /Circle/);
  assert.match(txtUsdc, /freeze|blacklist/i);

  // Dynamic deposit coins & programTermsHash binding via Autopilot instance
  const mkAp = (settings) => {
    const dir = tmp();
    runsettings.write(dir, settings, { create: true });
    const toolMap = Object.fromEntries(toolhash.TOOL_KEYS.map((k) => [k, path.join(dir, `${k}.bin`)]));
    const fakeActions = {
      settingsSource: { load: () => ({ ok: true, settings }) },
      program: { version: "0.3.0", toolFiles: () => toolMap, codeFiles: () => [path.join(dir, "step.js")] },
      toolHasher: { sha256File: (f) => crypto.createHash("sha256").update(path.basename(f)).digest("hex") },
      objectSha: () => "11".repeat(32),
      runFolder: () => dir,
      audit: { append: () => {}, all: () => [] },
      walletRun: () => ({ on: true }),
      boardRun: () => ({ on: false }),
      cfg: { role: "bob", runDirs: [dir] },
      now: () => 1_800_000_000_000,
    };
    return new Autopilot(fakeActions);
  };

  const s1 = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: "USDT", eth_token: SEPOLIA_USDT, eth_token_amount: "25000000" }));
  const s2 = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: "USDT", eth_token: SEPOLIA_USDT, eth_token_amount: "10000000" }));
  const s3 = runsettings.newSettings(baseSepoliaErc20Run({ eth_asset: "USDC", eth_token: SEPOLIA_USDC, eth_token_amount: "25000000" }));
  const runUsdt = { terms: { hashlock: "0x" + "aa".repeat(32), amount_micronoid: 10000000, deadline_height: 200, lock_by_height: 150, eth: { chain_id: 11155111, contract: SEPOLIA_ERC20_HTLC, amount_wei: "25000000", asset: "USDT", token: SEPOLIA_USDT, token_amount: "25000000", alice_receiver: ALICE_ETH, bob_sender: BOB_ETH } } };
  const runUsdt10 = { terms: { ...runUsdt.terms, eth: { ...runUsdt.terms.eth, token_amount: "10000000", amount_wei: "10000000" } } };
  const runUsdc = { terms: { ...runUsdt.terms, eth: { ...runUsdt.terms.eth, asset: "USDC", token: SEPOLIA_USDC } } };
  const runEth = { terms: { ...runUsdt.terms, eth: { ...runUsdt.terms.eth, asset: "ETH", token: null, token_amount: null } } };

  const ap1 = mkAp(s1);
  assert.deepEqual(ap1.depositCoinsFor("bob", runEth), ["ETH"]);
  assert.deepEqual(ap1.depositCoinsFor("bob", runUsdt), ["USDT", "ETH"]);
  assert.deepEqual(ap1.depositCoinsFor("bob", runUsdc), ["USDC", "ETH"]);
  assert.deepEqual(ap1.depositCoinsFor("alice", runUsdt), ["NOID", "ETH"]);

  const h1 = ap1.programTermsHash(runUsdt);
  const h2 = mkAp(s2).programTermsHash(runUsdt10);
  const h3 = mkAp(s3).programTermsHash(runUsdc);
  assert.ok(h1 && h2 && h3);
  assert.notEqual(h1, h2);
  assert.notEqual(h1, h3);
  assert.notEqual(h2, h3);
});

// =================================================================================================
// 10. settlement.js (approveTxHash + approveResetTxHash + token sweep + share_bp: null)
// =================================================================================================

test("settlement.js counts Bob approve/reset txs and token sweep receipts, sets share_bp null on ERC-20", async () => {
  const dir = tmp();
  const H_RESET = "0x" + "11".repeat(32);
  const H_APPROVE = "0x" + "22".repeat(32);
  const H_LOCK = "0x" + "33".repeat(32);
  const H_TOK_SWEEP = "0x" + "44".repeat(32);
  const H_ETH_SWEEP = "0x" + "55".repeat(32);
  fs.writeFileSync(
    path.join(dir, "eth-lock-100.json"),
    JSON.stringify({ dryRun: false, sent: true, txHash: H_LOCK, approveResetTxHash: H_RESET, approveTxHash: H_APPROVE }),
  );
  fs.writeFileSync(
    path.join(dir, "claim-200.out"),
    JSON.stringify({ mode: "submit", submitted: true, plan: { txid: "a".repeat(64), fee_micronoid: 5800 } }),
  );
  const recs = [
    { t: "2026-11-30T10:00:00Z", action: "send-lock", phase: "start", result: "started" },
    { t: "2026-11-30T10:01:00Z", action: "send-lock", phase: "end", result: "ok (exit 0)", tx: H_LOCK },
    { t: "2026-11-30T10:20:00Z", action: "send-sweep-token-bob", phase: "end", result: "ok (exit 0)", tx: H_TOK_SWEEP },
    { t: "2026-11-30T10:21:00Z", action: "send-sweep-eth-bob", phase: "end", result: "ok (exit 0)", tx: H_ETH_SWEEP },
    { t: "2026-11-30T10:15:00Z", action: "settlement", phase: "note", result: "settled at 2026-11-30T10:15:00Z" },
  ];
  const feeMap = { [H_RESET]: "100", [H_APPROVE]: "200", [H_LOCK]: "300", [H_TOK_SWEEP]: "400", [H_ETH_SWEEP]: "500" };
  const st = settlement.createSettlement({ readReceipt: async (_rpc, h) => ({ fee_wei: feeMap[h] }) });
  const settings = runsettings.newSettings(baseSepoliaErc20Run({ role: "bob", eth_asset: "USDT", eth_token: SEPOLIA_USDT, eth_token_amount: "25000000" }));
  const input = {
    dir,
    role: "bob",
    settings,
    audit: { all: () => recs },
    run: { roles: { bob: { tick: { phase_after: "done" } } } },
    marker: (n) => (n === "wallet-swept-eth-bob.marker" || n === "wallet-swept-token-bob.marker" ? "2026-11-30T10:21:00Z" : null),
  };
  st.view(input);
  for (let i = 0; i < 50 && ![...st.receipts.values()].every((e) => e.state === "ok"); i++) {
    await new Promise((r) => setImmediate(r));
  }
  const v = st.view(input);
  assert.equal(v.state, "ready");
  assert.equal(v.token_sweep_done, true);
  assert.equal(v.fees.eth_wei, "1500", "reset + approve + lock + token sweep + eth sweep receipts summed");
  assert.equal(v.fees.noid_micro, "5800");
  assert.equal(v.fees.share_bp, null, "ERC-20 never mixes ETH wei and 6-dec token units");
});

// =================================================================================================
// 11. viewmodel.js + swapset.js + server.js (formProfileView, POST /api/newswap, GET /api/run)
// =================================================================================================

test("viewmodel.js exposes asset, token, issuer, quote_amount, Bob holder label, leg symbols, and ERC-20 receipts", () => {
  const terms = {
    profile: "sepolia",
    variant: "raw",
    amount_micronoid: 10_000_000,
    deadline_height: 281514,
    lock_by_height: 281262,
    h_create: 281212,
    alice_noid: ALICE_NOID,
    bob_noid: BOB_NOID,
    hashlock: "0x" + "aa".repeat(32),
    contract_root: CONTRACT_ROOT,
    eth: {
      chain_id: 11155111,
      contract: SEPOLIA_ERC20_HTLC,
      asset: "USDT",
      token: SEPOLIA_USDT,
      token_decimals: 6,
      token_amount: "25500000",
      amount_wei: "25500000",
      alice_receiver: ALICE_ETH,
      bob_sender: BOB_ETH,
    },
  };
  const v = viewmodel.buildView({
    role: "bob",
    now: 1_800_000_000,
    tick: { now: 1_799_999_995, phase_after: "locked", action: { action: "wait", reason: "waiting" }, noid: { tip: 281300 }, eth: { latest_block: 100, latest_timestamp: 1_799_999_990, chain_id: 11155111 } },
    terms,
    helpers: [{ kind: "eth_lock", dry: false, summary: { approveTxHash: "0x" + "ab".repeat(32), txHash: "0x" + "cd".repeat(32) } }],
  });
  assert.equal(v.asset, "USDT");
  assert.equal(v.token, SEPOLIA_USDT);
  assert.equal(v.issuer, "Tether");
  assert.equal(v.quote_amount, "25.5");
  assert.equal(v.role_label, "Bob (USDT holder)");
  assert.equal(v.header.asset, "USDT");
  assert.equal(v.header.token, SEPOLIA_USDT);
  assert.equal(v.header.issuer, "Tether");
  assert.equal(v.header.token_decimals, 6);
  assert.equal(v.header.quote_amount, "25.5");
  assert.equal(v.header.amount_eth, null);

  const legs = viewmodel.legsFor(v, "bob");
  assert.equal(legs.give.coin, "eth");
  assert.equal(legs.give.symbol, "USDT");
  assert.equal(legs.get.coin, "noid");
  assert.equal(legs.get.symbol, "NOID");

  assert.ok(v.receipts.some((r) => r.label === "ERC-20 token contract" && r.value === SEPOLIA_USDT));
  assert.ok(v.receipts.some((r) => r.label === "approve result" && r.value === "0x" + "ab".repeat(32)));
});

test("server.js + swapset.js: formProfileView exposes per-asset specs, POST /api/newswap creates v2 Sepolia & mainnet USDT/USDC & refuses unpinned mainnet contracts", async () => {
  const env = makeEnv();
  try {
    const { srv, api } = await env.start();

    // 1. GET /api/program exposes form.assets + form.profiles.*.assets (USDT before USDC, mainnet ERC-20 deployed & pinned)
    const prog = await api("GET", "/api/program");
    assert.equal(prog.status, 200);
    assert.deepEqual(prog.body.form.assets, ["ETH", "USDT", "USDC"]);
    for (const p of ["sepolia", "rehearsal", "production"]) {
      const a = prog.body.form.profiles[p].assets;
      assert.deepEqual(Object.keys(a), ["ETH", "USDT", "USDC"]);
      assert.equal(a.USDT.issuer, "Tether");
      assert.equal(a.USDC.issuer, "Circle");
      assert.equal(a.USDT.decimals, 6);
      assert.equal(a.ETH.decimals, 18);
    }
    assert.equal(prog.body.form.profiles.production.assets.USDT.deployed, true);
    assert.equal(prog.body.form.profiles.production.assets.USDT.contract, MAINNET_ERC20_HTLC);
    assert.equal(prog.body.form.profiles.production.assets.USDT.token, MAINNET_USDT);
    assert.equal(prog.body.form.profiles.production.assets.USDC.deployed, true);
    assert.equal(prog.body.form.profiles.production.assets.USDC.contract, MAINNET_ERC20_HTLC);
    assert.equal(prog.body.form.profiles.production.assets.USDC.token, MAINNET_USDC);
    assert.equal(prog.body.form.profiles.sepolia.assets.USDT.deployed, true);
    assert.equal(prog.body.form.profiles.sepolia.assets.USDT.contract, SEPOLIA_ERC20_HTLC);

    // 2. POST /api/newswap creates a v: 2 Sepolia USDT swap
    const created = await api("POST", "/api/newswap", {
      fields: {
        role: "bob",
        profile: "sepolia",
        contract_version: 1,
        eth_asset: "USDT",
        noid_amount: "10",
        token_amount: "25",
        contract: SEPOLIA_ERC20_HTLC,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: true,
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const swapId = created.body.swap;

    // Verify run.json on disk is v: 2 with allowlisted token & amount_wei: "0"
    const swap = srv.swapSet.get(swapId);
    const loaded = swap.settingsSource.load().settings;
    assert.equal(loaded.v, 2);
    assert.equal(loaded.eth_asset, "USDT");
    assert.equal(loaded.eth_token, SEPOLIA_USDT);
    assert.equal(loaded.eth_token_amount, "25000000");
    assert.equal(loaded.amount_wei, "0");
    assert.equal(loaded.lock_kind, "poseidon");

    // Verify GET /api/program summary & GET /api/run expose ERC-20 fields
    const prog2 = await api("GET", "/api/program");
    const row = prog2.body.swaps.find((x) => x.swap === swapId);
    assert.equal(row.asset, "USDT");
    assert.equal(row.token, SEPOLIA_USDT);
    assert.equal(row.issuer, "Tether");
    assert.equal(row.quote_amount, "25");
    assert.deepEqual(row.give, { text: "25", coin: "usdt" });
    assert.equal(row.label, "You sell 25 USDT for 10 NOID");

    const runResp = await api("GET", `/api/run?swap=${swapId}`);
    assert.equal(runResp.status, 200);
    assert.equal(runResp.body.program.asset, "USDT");
    assert.equal(runResp.body.program.token, SEPOLIA_USDT);
    assert.equal(runResp.body.program.issuer, "Tether");
    assert.equal(runResp.body.program.quote_amount, "25");
    assert.equal(runResp.body.program.launch.asset, "USDT");

    // Verify isEndedAndSwept requires token sweep marker (or confirmed 0 balance) in addition to ETH sweep marker
    const doneTick = { phase_after: "done" };
    fs.writeFileSync(path.join(swap.dir, "wallet-swept-eth-bob.marker"), "2026-11-30T10:00:00Z\n");
    assert.equal(srv.swapSet.isEndedAndSwept(swap, doneTick), false, "ETH marker alone is not enough for ERC-20");
    fs.writeFileSync(path.join(swap.dir, "wallet-swept-token-bob.marker"), "2026-11-30T09:59:00Z\n");
    assert.equal(srv.swapSet.isEndedAndSwept(swap, doneTick), true);

    // 3. POST /api/newswap accepts mainnet ERC-20 (USDT & USDC) with pinned mainnet contract within 2,500 cap
    for (const [asset, expectedToken] of [["USDC", MAINNET_USDC], ["USDT", MAINNET_USDT]]) {
      const createdMainnet = await api("POST", "/api/newswap", {
        fields: {
          role: "bob",
          profile: "production",
          contract_version: 1,
          eth_asset: asset,
          noid_amount: "100",
          token_amount: "2500",
          contract: MAINNET_ERC20_HTLC,
          bob_noid: BOB_NOID,
          eth_payout: BOB_ETH,
          single_node_ok: false,
        },
      });
      assert.equal(createdMainnet.status, 200, JSON.stringify(createdMainnet.body));
      const mSwap = srv.swapSet.get(createdMainnet.body.swap);
      const mLoaded = mSwap.settingsSource.load().settings;
      assert.equal(mLoaded.v, 2);
      assert.equal(mLoaded.profile, "production");
      assert.equal(mLoaded.chain_id, 1);
      assert.equal(mLoaded.contract, MAINNET_ERC20_HTLC);
      assert.equal(mLoaded.eth_asset, asset);
      assert.equal(mLoaded.eth_token, expectedToken);
      assert.equal(mLoaded.eth_token_amount, "2500000000");
      assert.equal(mLoaded.amount_wei, "0");
    }

    // 4. POST /api/newswap refuses unpinned/wrong contracts, wrong tokens, and over-cap amounts on mainnet ERC-20
    for (const badContract of [MAINNET_FAKE_CONTRACT, "0x5555555555555555555555555555555555555555", SEPOLIA_ERC20_HTLC]) {
      const refused = await api("POST", "/api/newswap", {
        fields: {
          role: "bob",
          profile: "production",
          contract_version: 1,
          eth_asset: "USDC",
          noid_amount: "100",
          token_amount: "50",
          contract: badContract,
          bob_noid: BOB_NOID,
          eth_payout: BOB_ETH,
          single_node_ok: false,
        },
      });
      assert.equal(refused.status, 422, `expected 422 for ${badContract}`);
      assert.equal(refused.body.errors.contract, "must be the pinned mainnet ERC-20 HTLC contract");
    }

    const refusedNative = await api("POST", "/api/newswap", {
      fields: {
        role: "bob",
        profile: "production",
        contract_version: 1,
        eth_asset: "USDT",
        noid_amount: "100",
        token_amount: "50",
        contract: MAINNET_NATIVE_HTLC,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
    });
    assert.equal(refusedNative.status, 422);
    assert.match(refusedNative.body.errors.contract, /native-ETH HTLC/);

    const refusedWrongToken = await api("POST", "/api/newswap", {
      fields: {
        role: "bob",
        profile: "production",
        contract_version: 1,
        eth_asset: "USDT",
        eth_token: SEPOLIA_USDT,
        noid_amount: "100",
        token_amount: "50",
        contract: MAINNET_ERC20_HTLC,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
    });
    assert.equal(refusedWrongToken.status, 422);
    assert.match(refusedWrongToken.body.errors.eth_token, /allowlisted/);

    const refusedOverCap = await api("POST", "/api/newswap", {
      fields: {
        role: "bob",
        profile: "production",
        contract_version: 1,
        eth_asset: "USDC",
        noid_amount: "100",
        token_amount: "2500.000001",
        contract: MAINNET_ERC20_HTLC,
        bob_noid: BOB_NOID,
        eth_payout: BOB_ETH,
        single_node_ok: false,
      },
    });
    assert.equal(refusedOverCap.status, 422);
    assert.match(refusedOverCap.body.errors.token_amount, /2500 USDC/);
  } finally {
    await env.cleanup();
  }
});

// =================================================================================================
// 12. practice.js + demo.js optional USDT / USDC practice runs (zero real addresses!)
// =================================================================================================

function collectStrings(x, out = []) {
  if (typeof x === "string") out.push(x);
  else if (Array.isArray(x)) for (const y of x) collectStrings(y, out);
  else if (x && typeof x === "object") for (const y of Object.values(x)) collectStrings(y, out);
  return out;
}

test("practice.js + demo.js support optional USDT and USDC runs end-to-end with zero real addresses", () => {
  const host = Practice.createHost();
  const NOW = 1_800_000_000;
  assert.throws(() => Practice.start(host, { scenario: "settled", role: "bob", asset: "DAI" }, NOW), /ETH, USDT or USDC/);

  for (const asset of ["USDT", "USDC"]) {
    for (const sc of ["settled", "bob-never-locks", "alice-never-reveals"]) {
      for (const role of ["alice", "bob"]) {
        const h = Practice.createHost();
        let v = Practice.start(h, { scenario: sc, role, asset }, NOW);
        assert.equal(v.asset, asset);
        let sawIssuerStmt = false;
        let sawBobTyped = false;
        for (let guard = 0; !v.finished && guard < 60; guard++) {
          for (const s of collectStrings(v)) {
            assert.notEqual(ethAddressProblem(s), null, `ETH address leaked in ${asset} practice: ${s}`);
            assert.notEqual(noidAddressProblem(s), null, `NOID address leaked in ${asset} practice: ${s}`);
            assert.equal(launchfacts.groups(s), null, `grouped address leaked in ${asset} practice: ${s}`);
            assert.ok(!/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(s), `20-byte hex in ${asset} practice: ${s}`);
          }
          const a = v.action;
          if (a) {
            if (a.kind === "button") v = Practice.act(h, { id: v.id, act: a.id }, NOW);
            else if (a.kind === "check") {
              if (a.save) v = Practice.act(h, { id: v.id, act: a.save.id }, NOW);
              v = Practice.act(h, { id: v.id, act: a.match.id, matches: true }, NOW);
            } else if (a.kind === "invitation") {
              v = Practice.act(h, { id: v.id, act: a.save.id }, NOW);
              v = Practice.act(h, { id: v.id, act: a.choose.id }, NOW);
            } else if (a.kind === "approval") {
              if (a.statements.some((st) => st.id === "stablecoin_issuer_risk")) sawIssuerStmt = true;
              if (role === "bob" && a.expected_typed === `25 ${asset}`) sawBobTyped = true;
              v = Practice.act(
                h,
                {
                  id: v.id,
                  act: a.button.id,
                  typed: a.expected_typed,
                  statements: Object.fromEntries(a.statements.map((st) => [st.id, true])),
                },
                NOW,
              );
            } else if (a.kind === "deposit") {
              v = Practice.act(h, { id: v.id, act: a.button.id }, NOW);
            }
          } else {
            v = Practice.skip(h, { id: v.id }, NOW);
          }
        }
        assert.equal(v.finished, true, `${asset}/${sc}/${role} finished`);
        assert.equal(sawIssuerStmt, true, `${asset}/${sc}/${role} required stablecoin_issuer_risk`);
        if (role === "bob") assert.equal(sawBobTyped, true, `${asset}/${sc}/bob typed "25 ${asset}"`);
        if (sc === "settled" && role === "alice") assert.equal(v.card.done.got.text, `25 ${asset}`);
        // Also verify payload parses cleanly through viewmodel
        const p = v.payload;
        const vm = viewmodel.buildView({
          role,
          now: p.server_now,
          tick: p.roles[role].tick,
          tick_mtime: p.roles[role].tick_mtime,
          loop: p.roles[role].loop,
          terms: p.terms,
          helpers: [],
          verify: p.verify,
          commands: p.commands,
          demo: true,
          program: true,
        });
        assert.equal(vm.asset, asset);
        assert.equal(vm.quote_amount, "25");
      }
    }
  }

  // demoPayload with asset=USDC
  const d = Demo.demoPayload({ scenario: "happy", role: "bob", step: 2, asset: "USDC", now: NOW });
  assert.equal(d.demo.asset, "USDC");
  assert.equal(d.terms.eth.asset, "USDC");
  assert.equal(d.terms.eth.token_amount, "25000000");
});

// =================================================================================================
// 13. Audit Fix Track F3 regressions (A3-#3, A3-#5a, A3-#7, and ERC-20 refund_eth dryrun)
// =================================================================================================

test("F3 [A3-#5a]: invitation.parse() and parseCode() accept pinned mainnet v: 2 USDT/USDC and refuse unpinned/wrong contracts, tokens, and over-cap amounts", () => {
  const mkCode = (jsonText) => {
    const payload = Buffer.from(jsonText, "utf8");
    const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, 4);
    return "no1dinv1:" + Buffer.concat([payload, csum]).toString("base64url");
  };

  for (const [asset, token] of [["USDT", MAINNET_USDT], ["USDC", MAINNET_USDC]]) {
    // Valid mainnet v: 2 with pinned HTLCPoseidonERC20 passes parse() and parseCode()
    const validObj = {
      kind: "no1d-swap-invitation",
      v: 2,
      network: "mainnet",
      asset,
      token,
      contract: MAINNET_ERC20_HTLC,
      contract_version: 1,
      noid_micronoid: "10000000",
      token_amount: "100000000",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    };
    const validJson = JSON.stringify(validObj);
    const rValidJson = invitation.parse(validJson);
    assert.equal(rValidJson.ok, true, `pinned mainnet v: 2 ${asset} parse() must succeed: ${JSON.stringify(rValidJson)}`);
    assert.equal(rValidJson.fields.profile, "production");
    assert.equal(rValidJson.fields.eth_asset, asset);
    assert.equal(rValidJson.fields.eth_token, token);
    assert.equal(rValidJson.fields.contract, MAINNET_ERC20_HTLC);
    assert.equal(rValidJson.fields.token_amount, "100");

    const rValidCode = invitation.parseCode(mkCode(validJson));
    assert.equal(rValidCode.ok, true, `pinned mainnet v: 2 ${asset} parseCode() must succeed: ${JSON.stringify(rValidCode)}`);
    assert.deepEqual(rValidCode.fields, rValidJson.fields);

    // Unpinned/wrong contracts must fail closed in both parse() and parseCode()
    for (const badContract of [MAINNET_FAKE_CONTRACT, "0x5555555555555555555555555555555555555555", MAINNET_NATIVE_HTLC, SEPOLIA_ERC20_HTLC]) {
      const badJson = JSON.stringify({ ...validObj, contract: badContract });
      const rJson = invitation.parse(badJson);
      assert.equal(rJson.ok, false, `mainnet v: 2 ${asset} parse() must refuse ${badContract}`);
      assert.match(rJson.why, /contract/);

      const rCode = invitation.parseCode(mkCode(badJson));
      assert.equal(rCode.ok, false, `mainnet v: 2 ${asset} parseCode() must refuse ${badContract}`);
      assert.match(rCode.why, /contract/);
    }

    // Wrong token and over-cap amount must also fail closed in both parse() and parseCode()
    const wrongTokJson = JSON.stringify({ ...validObj, token: asset === "USDT" ? SEPOLIA_USDT : SEPOLIA_USDC });
    assert.equal(invitation.parse(wrongTokJson).ok, false);
    assert.equal(invitation.parseCode(mkCode(wrongTokJson)).ok, false);

    const overCapJson = JSON.stringify({ ...validObj, token_amount: "2500000001" });
    assert.equal(invitation.parse(overCapJson).ok, false);
    assert.equal(invitation.parseCode(mkCode(overCapJson)).ok, false);
  }

  // Native ETH v: 1 mainnet invitation continues to parse cleanly
  const nativeMainnet = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 1,
    network: "mainnet",
    contract: MAINNET_NATIVE_HTLC,
    contract_version: 1,
    noid_micronoid: "10000000",
    eth_wei: "10000000000000000",
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  });
  const rNative = invitation.parse(nativeMainnet);
  assert.equal(rNative.ok, true, JSON.stringify(rNative));
  assert.equal(rNative.fields.profile, "production");
});

test("F3 [A3-#3]: dust-ETH after ERC-20 token sweep marks nothing_left, stops autopilot retries, and completes ERC-20 Alice settlement (native ETH untouched)", async () => {
  const { ActionRunner, BY_ID } = require("../lib/actions");

  const dustLine =
    "error: refusing: the key holds 0.00001 ETH, which does not exceed the fee of the transfer at the cap (25200 gas x 2 gwei = 0.0000504 ETH): nothing to sweep";
  assert.equal(gate.isNothingEthToSweep(dustLine), true);
  assert.equal(gate.isNothingEthToSweep("refusing: the key 0x11 holds 0 USDT of token 0x5E: nothing to sweep"), false);
  assert.equal(gate.isNothingEthToSweep("refusing: lock is still open"), false);
  assert.equal(
    gate.isNothingEthToSweep("refusing: the key 0x11 holds 0.00001 ETH, which does not cover the ERC-20 sweep fee at the cap (78000 gas x 2 gwei = 0.000156 ETH); nothing was sent"),
    false,
  );

  // 1. ActionRunner sets rec.nothing_left = true and logs "nothing to sweep" for dry-sweep-eth-* and clean send-sweep-eth-*
  const runDir = tmp();
  const auditEntries = [];
  const fakeSettings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "alice",
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      eth_token_amount: "25000000",
      bob_eth: BOB_ETH,
      noid_payout: ALICE_NOID,
      eth_payout: ALICE_ETH,
    }),
  );
  let nowMs = 1_800_000_000_000;
  const runner = new ActionRunner(
    { runDirs: [runDir, path.join(runDir, "pub")] },
    {
      executor: { run: async () => ({ code: 3, stdout: `${dustLine}\n`, stderr: "", files: [] }) },
      settingsSource: { load: () => ({ ok: true, settings: fakeSettings }), role: () => "alice" },
      audit: { append: (e) => auditEntries.push({ t: new Date(nowMs).toISOString(), ...e }), all: () => auditEntries, tail: () => auditEntries, verify: () => ({ ok: true }) },
      now: () => nowMs,
      readRunFn: () => ({ terms: null, roles: { alice: null, bob: null } }),
    },
  );
  for (const id of ["dry-sweep-eth-alice", "dry-sweep-eth-bob"]) {
    const rec = { id, ok: false, exit_code: 3, files: [] };
    const role = id.endsWith("alice") ? "alice" : "bob";
    runner.collect(BY_ID.get(id), rec, new Map(), nowMs, { role }, `${dustLine}\n`, "");
    assert.equal(rec.nothing_left, true, `${id} should set nothing_left = true`);
  }
  // send-sweep-eth-alice sets nothing_left ONLY when nothing_sent === true (never on an uncertain outcome)
  const recSentUncertain = { id: "send-sweep-eth-alice", ok: false, exit_code: 1, files: [] };
  runner.collect(BY_ID.get("send-sweep-eth-alice"), recSentUncertain, new Map(), nowMs, { role: "alice" }, `${dustLine}\n`, "");
  assert.equal(recSentUncertain.nothing_left, undefined, "uncertain real send must never be marked nothing_left");

  const recSentRefused = { id: "send-sweep-eth-alice", ok: false, exit_code: 3, files: [] };
  runner.collect(
    BY_ID.get("send-sweep-eth-alice"),
    recSentRefused,
    new Map(),
    nowMs,
    { role: "alice" },
    `${dustLine}\nwallet-sweep REFUSED, nothing sent: refused\n`,
    "",
  );
  assert.equal(recSentRefused.nothing_sent, true);
  assert.equal(recSentRefused.nothing_left, true, "cleanly refused real ETH sweep with dust sets nothing_left = true");

  // 2. Autopilot: NOTHING_LEFT_TEXT, nothingLeftNow(sweep_eth) using st.eth.balance_wei, and swapFinished === true
  const ap = new Autopilot({
    settingsSource: { load: () => ({ ok: true, settings: fakeSettings }) },
    runFolder: () => runDir,
    audit: { append: () => {}, all: () => [] },
    walletRun: () => ({ use_swap_wallet: true }),
    boardRun: () => ({ on: false }),
    walletStatus: { alice: null, bob: null },
    cfg: { role: "alice", runDirs: [runDir] },
    now: () => nowMs,
  });
  ap.markNothingLeft("send-sweep-eth-alice");
  assert.equal(ap.nothingLeftNow("send-sweep-eth-alice"), true);
  const notes = ap.finishedNotes("alice");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /dust ETH/i);

  // swapFinished returns true once NOID & token sweeps are irrelevant/done and ETH sweep is nothingLeftNow
  const doneRun = { roles: { alice: { tick: { phase_after: "done", action: { action: "wait", reason: "done" } } } } };
  const ctxs = new Map(AUTO_ORDER.map((id) => [id, { relevant: id === "send-sweep-eth-alice" }]));
  assert.equal(ap.swapFinished("alice", doneRun, ctxs), true, "swapFinished must be true when only dust ETH remains");

  // Older walletStatus or 0-wei walletStatus does NOT re-trigger ETH sweep
  ap.actions.walletStatus.alice = { at_ms: nowMs - 1000, ok: true, eth: { balance_wei: "5000000000000000" } };
  assert.equal(ap.nothingLeftNow("send-sweep-eth-alice"), true, "older status keeps nothingLeftNow true");
  ap.actions.walletStatus.alice = { at_ms: nowMs + 5000, ok: true, eth: { balance_wei: "0" } };
  assert.equal(ap.nothingLeftNow("send-sweep-eth-alice"), true, "0 balance keeps nothingLeftNow true");
  // Newer walletStatus with non-zero ETH clears nothingLeftNow so a top-up can be swept
  ap.actions.walletStatus.alice = { at_ms: nowMs + 10000, ok: true, eth: { balance_wei: "1000000000000000" } };
  assert.equal(ap.nothingLeftNow("send-sweep-eth-alice"), false, "newer non-zero ETH balance clears nothingLeftNow");

  // 3. settlement.js: ERC-20 Alice transitions to complete + ready fees on token_sweep_done + ETH dust
  const dir = tmp();
  const H_REV = "0x" + "66".repeat(32);
  const H_TOK = "0x" + "77".repeat(32);
  fs.writeFileSync(path.join(dir, "wallet-fund-100.json"), JSON.stringify({ outcome: "sent", txid: "b".repeat(64), fee_micronoid: 9000 }));
  const aliceRecs = [
    { t: "2026-11-30T10:00:00Z", action: "send-fund", phase: "start", result: "started" },
    { t: "2026-11-30T10:10:00Z", action: "send-reveal", phase: "end", result: "ok (exit 0)", tx: H_REV },
    { t: "2026-11-30T10:12:00Z", action: "send-sweep-token-alice", phase: "end", result: "ok (exit 0)", tx: H_TOK },
    { t: "2026-11-30T10:13:00Z", action: "dry-sweep-eth-alice", phase: "end", result: "nothing to sweep (exit 3)" },
    { t: "2026-11-30T10:11:00Z", action: "settlement", phase: "note", result: "settled at 2026-11-30T10:11:00Z" },
  ];
  const st = settlement.createSettlement({ readReceipt: async (_rpc, h) => ({ fee_wei: h === H_REV ? "50000" : "40000" }) });
  const erc20Input = {
    dir,
    role: "alice",
    settings: fakeSettings,
    audit: { all: () => aliceRecs },
    run: { roles: { alice: { tick: { phase_after: "done" } } } },
    marker: (n) => (n === "wallet-swept-token-alice.marker" ? "2026-11-30T10:12:00Z" : null),
    walletStatus: { ok: true, at_ms: Date.parse("2026-11-30T10:14:00Z"), eth: { balance_wei: "10000000000000" } },
  };
  st.view(erc20Input);
  for (let i = 0; i < 50 && ![...st.receipts.values()].every((e) => e.state === "ok"); i++) {
    await new Promise((r) => setImmediate(r));
  }
  const vDust = st.view(erc20Input);
  assert.equal(vDust.token_sweep_done, true);
  assert.equal(vDust.sweep_done, false);
  assert.equal(vDust.eth_sweep_dust, true);
  assert.equal(vDust.sweep_sent, false);
  assert.equal(vDust.complete, true, "ERC-20 Alice is complete when token swept + ETH is confirmed dust");
  assert.equal(vDust.state, "ready");
  assert.deepEqual(vDust.fees, { eth_wei: "90000", noid_micro: "9000", share_bp: null });
  assert.equal(vDust.left_wei, "10000000000000");

  // ERC-20 Alice WITHOUT token_sweep_done is NOT complete even if ETH is dust
  const vNoTok = st.view({ ...erc20Input, marker: () => null });
  assert.equal(vNoTok.complete, false, "ERC-20 Alice must NOT be complete before token sweep marker exists");
  assert.equal(vNoTok.fees, null);

  // Native ETH Alice is NEVER complete on ETH dust (principal is ETH!)
  const nativeSettings = { ...fakeSettings, v: 1, eth_asset: undefined, eth_token: undefined, eth_token_amount: undefined, amount_wei: "1000000000000000" };
  const vNative = st.view({
    dir,
    role: "alice",
    settings: nativeSettings,
    audit: { all: () => aliceRecs },
    run: { roles: { alice: { tick: { phase_after: "done" } } } },
    marker: () => null,
  });
  assert.equal(vNative.complete, false, "native ETH Alice must NOT be marked complete on dust");
  assert.equal(vNative.fees, null);
});

test("F3 [A3-#7]: autopilot minedFailed() and rebuildFromAudit() allow one automatic gas-re-estimated retry for reverted ERC-20 token sweeps", () => {
  const dir = tmp();
  const fakeSettings = runsettings.newSettings(
    baseSepoliaErc20Run({
      role: "alice",
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      eth_token_amount: "25000000",
      bob_eth: BOB_ETH,
      noid_payout: ALICE_NOID,
      eth_payout: ALICE_ETH,
    }),
  );
  const auditNotes = [];
  let nowMs = 1_800_000_000_000;
  const ap = new Autopilot({
    settingsSource: { load: () => ({ ok: true, settings: fakeSettings }) },
    runFolder: () => dir,
    audit: { append: (e) => auditNotes.push(e), all: () => [] },
    walletRun: () => ({ use_swap_wallet: true }),
    boardRun: () => ({ on: false }),
    cfg: { role: "alice", runDirs: [dir] },
    now: () => nowMs,
  });
  ap.persist = () => {};

  const spend = gate.WALLET_SPENDS["send-sweep-token-alice"];
  const rec = { outcome: "mined_failed", mined_failed: true, tx: "0x" + "de".repeat(32) };

  // First revert -> schedules one retry via timedWait, no needs_you stop
  ap.minedFailed("alice", spend, rec);
  assert.equal(ap.needs.alice.length, 0, "first ERC-20 token sweep revert must retry once without stopping");
  assert.equal(ap.minedFailRetried.has("send-sweep-token-alice"), true);
  assert.ok(ap.timedWait.get("send-sweep-token-alice") > nowMs);
  assert.ok(auditNotes.some((n) => /retry: send-sweep-token-alice/.test(String(n.result || ""))));

  // Second revert -> stops in needs_you with explicit message
  ap.minedFailed("alice", spend, rec);
  assert.equal(ap.needs.alice.length, 1, "second ERC-20 token sweep revert must stop in needs_you");
  assert.match(ap.needs.alice[0].reason, /already failed once after a new gas estimate/);

  // rebuildFromAudit agrees across restart (1 fail -> retryable; 2 fails -> needs_you)
  const failed = "failed, mined with status 0: nothing moved, only the fee was spent (exit 1)";
  const mk = (phase, result, t) => ({ action: "send-sweep-token-alice", role: "alice", phase, result, t: new Date(t).toISOString() });
  ap.actions.audit = { all: () => [mk("start", "started", 1000), mk("end", failed, 2000)] };
  assert.deepEqual(ap.rebuildFromAudit("alice"), [], "one reverted token sweep clears on restart so one retry stays allowed");
  ap.actions.audit = { all: () => [mk("start", "started", 1000), mk("end", failed, 2000), mk("start", "started", 3000), mk("end", failed, 4000)] };
  const rebuilt = ap.rebuildFromAudit("alice");
  assert.equal(rebuilt.length, 1);
  assert.equal(rebuilt[0].spend, "send-sweep-token-alice");
  assert.match(rebuilt[0].reason, /mined and FAILED \(status 0\)/);
});

test("F3: dryrun.checkDryRun('refund_eth') verifies live.js exact ERC-20 refund --dry-run shape (with lockKind: poseidon_erc20) and catches tampering", () => {
  const lockId = "0x" + "ab".repeat(32);
  const amount = "25000000";
  const nowS = 1_800_000_000;
  for (const [asset, token] of [["USDT", SEPOLIA_USDT], ["USDC", SEPOLIA_USDC]]) {
    const terms = {
      eth: {
        chain_id: 11155111,
        contract: SEPOLIA_ERC20_HTLC,
        lock_kind: "poseidon_erc20",
        asset,
        token,
        token_decimals: 6,
        token_amount: amount,
        amount_wei: amount,
        alice_receiver: ALICE_ETH,
        bob_sender: BOB_ETH,
      },
    };
    const tick = {
      now: nowS,
      action: {
        action: "refund_eth",
        lock_id: lockId,
      },
      eth: { chain_id: 11155111 },
    };
    // Exact JSON shape emitted by eth/scripts/live.js refund --dry-run (execute() + extra)
    const liveRefundDry = {
      dryRun: true,
      sent: false,
      chainId: "11155111",
      from: BOB_ETH,
      to: SEPOLIA_ERC20_HTLC,
      valueWei: "0",
      gasEstimate: "65000",
      lockId,
      lockKind: "poseidon_erc20",
      amountWei: amount,
      codeHash: ERC20_CODE_HASH,
      token,
      asset: asset.toLowerCase(),
      feeCheck: { maxFeeGwei: "2", baseFeeGwei: "1", ratio: "2", minRatio: "1.5" },
      data: dryrun.SEL_REFUND + pad32(lockId),
    };
    const res = dryrun.checkDryRun("refund_eth", JSON.stringify(liveRefundDry), { terms, tick, now: nowS });
    assert.equal(res.all_ok, true, `${asset} ERC-20 refund dry-run must pass: ${JSON.stringify(res.rows.filter((r) => r.ok === false))}`);

    // Missing lockKind (regresses to "sha256") must fail
    const noKind = { ...liveRefundDry };
    delete noKind.lockKind;
    assert.equal(dryrun.checkDryRun("refund_eth", JSON.stringify(noKind), { terms, tick, now: nowS }).all_ok, false, `${asset}: missing lockKind must fail`);

    // Wrong lockKind must fail
    assert.equal(dryrun.checkDryRun("refund_eth", JSON.stringify({ ...liveRefundDry, lockKind: "poseidon" }), { terms, tick, now: nowS }).all_ok, false);

    // Tampered token, amountWei, or calldata lockId must fail
    const otherToken = asset === "USDT" ? SEPOLIA_USDC : SEPOLIA_USDT;
    assert.equal(dryrun.checkDryRun("refund_eth", JSON.stringify({ ...liveRefundDry, token: otherToken }), { terms, tick, now: nowS }).all_ok, false);
    assert.equal(dryrun.checkDryRun("refund_eth", JSON.stringify({ ...liveRefundDry, amountWei: "99999999" }), { terms, tick, now: nowS }).all_ok, false);
    assert.equal(
      dryrun.checkDryRun("refund_eth", JSON.stringify({ ...liveRefundDry, data: dryrun.SEL_REFUND + pad32("0x" + "ff".repeat(32)) }), { terms, tick, now: nowS }).all_ok,
      false,
    );
  }
});
