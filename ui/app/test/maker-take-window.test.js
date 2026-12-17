"use strict";
// v0.8.0: the engine's NOID HTLC version on mainnet (v1 only) and the maker's commitment window per network, bounded by the take-check.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const N = require("../lib/board/note");
const HV2 = require("../lib/board/handover-v2");
const ob = require("../lib/orderbook");
const ME = require("../lib/maker-executor");
const { toChecksum } = require("../lib/walletrun");
const { ALICE_NOID } = require("./steps-fixtures/settings");
const ALICE_ETH = toChecksum("0x" + "11".repeat(20));

const REPO_ROOT = path.resolve(__dirname, "../../..");
const SWAP_CLI_BIN = process.env.SWAP_CLI_BIN || path.join(process.env.CARGO_TARGET_DIR || path.join(REPO_ROOT, "swap-cli/target"), "debug", process.platform === "win32" ? "swap-cli.exe" : "swap-cli");
const net = (chain, network) => ob.CHAIN_SPECS[chain].networks[network];

test("D1: the engine quotes and swaps with NOID HTLC v1 on mainnet (v2 has never run live), the network default on Sepolia", () => {
  for (const chain of ["base", "arbitrum"]) assert.equal(ME.engineContractVersion(net(chain, "mainnet")), 1, chain);
  assert.equal(ME.engineContractVersion(net("eth", "mainnet")), 1);
  assert.equal(net("eth", "mainnet").defaultContractVersion, 2, "the order book's default stays as it is; only the engine pins v1");
  assert.equal(ME.engineContractVersion(net("eth", "sepolia")), net("eth", "sepolia").defaultContractVersion);
  assert.throws(() => ME.engineContractVersion(null), /network spec/);
  assert.throws(() => ME.engineContractVersion({ ...net("eth", "mainnet"), contractVersions: [2] }), /not allowed/);
});

test("D1: a swap whose order names another version than the engine's is refused before any tool runs", () => {
  const main = net("eth", "mainnet");
  assert.equal(ME.swapContractVersion({ swap_id: "a".repeat(64), order_snapshot: { contract_version: 1 } }, main), 1);
  assert.equal(ME.swapContractVersion({ swap_id: "a".repeat(64), order_snapshot: null }, main), 1);
  assert.throws(() => ME.swapContractVersion({ swap_id: "a".repeat(64), order_snapshot: { contract_version: 2 } }, main), /names contract version 2, the engine uses 1/);
  // both swap-cli calls that take a version (new-alice, new-bob) go through it
  const src = fs.readFileSync(path.join(__dirname, "../lib/maker-executor.js"), "utf8");
  assert.equal((src.match(/"--contract-version",\s*String\(swapContractVersion\(swap, spec\.netSpec\)\)/g) || []).length, 2);
  assert.equal((src.match(/defaultContractVersion/g) || []).length, 1, "only the helper reads the network default");
});

test("commitment window: 600 s on Ethereum mainnet, Base and Arbitrum, 540 s on Ethereum Sepolia, 120 s elsewhere; the engine leaves it to the order's network", () => {
  assert.equal(HV2.acceptValidSForOrder({ chain: "eth", network: "mainnet" }), 600);
  assert.equal(HV2.acceptValidSForOrder({ chain: "eth", network: "sepolia" }), 540);
  for (const chain of ["base", "arbitrum"]) for (const network of ["mainnet", "sepolia"]) assert.equal(HV2.acceptValidSForOrder({ chain, network }), 600, `${chain}/${network}`);
  for (const chain of ["optimism", "polygon", "bsc"]) assert.equal(HV2.acceptValidSForOrder({ chain, network: "mainnet" }), HV2.DEFAULT_ACCEPT_VALID_S, chain);
  for (const o of [{ chain: "eth", network: "rehearsal" }, { chain: "sol", network: "mainnet" }, { chain: "btc", network: "mainnet" }, null, { chain: "__proto__", network: "mainnet" }]) {
    assert.equal(HV2.acceptValidSForOrder(o), HV2.DEFAULT_ACCEPT_VALID_S, JSON.stringify(o));
  }
  assert.ok(HV2.MAX_ACCEPT_VALID_S >= 600);
  const pub = N.getPublicKey(N.generateSecretKey());
  const order = (network) => ({ d: "ab".repeat(16), pubkey: pub, side: "sell-noid", chain: "eth", network, asset: "ETH", noid_micro: "10000000", quote_units: "1000000000000000", maker_noid: ALICE_NOID, maker_quote_addr: ALICE_ETH });
  for (const [network, want] of [["mainnet", 600], ["sepolia", 540]]) {
    const hv = new HV2.HandoverV2({ maker: true, allowProduction: true, order: order(network), ourKey: pub, own: { noidPayout: ALICE_NOID, counterPayout: ALICE_ETH } });
    assert.equal(hv.cfg.acceptValidS, want, network);
    // the engine passes no window of its own, so the order's network decides
    const exec = Object.create(ME.MakerExecutor.prototype);
    Object.assign(exec, { acceptValidS: undefined, ethVerify: null, allowProduction: true, pinnedPrograms: undefined, hcLeadMax: 50, minTakePowBits: 16, sessionsDir: undefined, takerGuard: undefined, buyCaps: undefined, lastQuoteGeneratedAt: null });
    const cfg = exec._buildHandoverCfgForOrder(order(network));
    assert.equal(cfg.acceptValidS, undefined);
    assert.equal(new HV2.HandoverV2({ ...cfg, own: { noidPayout: ALICE_NOID, counterPayout: ALICE_ETH } }).cfg.acceptValidS, want);
  }
});

test("commitment window fits the take-check's room above its full slack (real swap-cli maker take-check)", { skip: fs.existsSync(SWAP_CLI_BIN) ? false : `no swap-cli at ${SWAP_CLI_BIN}` }, () => {
  const TAU_FAST_S = 20; // swap-cli params.rs: Parano1d planning-fast block interval (every Ethereum profile)
  const FUNDING_LATENCY_S = 60;
  const MARGIN_S = 120;
  for (const [chain, c, network] of [["eth-mainnet", "eth", "mainnet"], ["eth-sepolia", "eth", "sepolia"], ["base-mainnet", "base", "mainnet"], ["base-sepolia", "base", "sepolia"], ["arbitrum-mainnet", "arbitrum", "mainnet"], ["arbitrum-sepolia", "arbitrum", "sepolia"]]) {
    const out = JSON.parse(execFileSync(SWAP_CLI_BIN, ["maker", "take-check", "--chain", chain, "--noid-tip", "900000"], { encoding: "utf8" }));
    assert.equal(out.ok, true, chain);
    const spareBlocks = out.window.lock_by_blocks - out.window.lock_by_blocks_needed;
    const window = HV2.acceptValidSForOrder({ chain: c, network });
    assert.ok(window + FUNDING_LATENCY_S + MARGIN_S <= spareBlocks * TAU_FAST_S, `${chain}: ${window} + ${FUNDING_LATENCY_S + MARGIN_S} s must fit in ${spareBlocks} blocks x ${TAU_FAST_S} s`);
  }
});
