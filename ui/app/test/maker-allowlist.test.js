"use strict";
// v0.8.0 P0 E2 / invariant I1: the maker's market allowlist is exhaustive. An unknown chain, network or asset is refused everywhere
// (state load, quote publishing, the profile and chain-id helpers); nothing falls back to the rehearsal profile or chain id 31337.
const test = require("node:test");
const assert = require("node:assert/strict");
const ST = require("../lib/maker-executor-state");

test("every allowlisted market is accepted, with the swap-cli profile and chain id", () => {
  assert.deepEqual(Object.keys(ST.MARKET_NETWORKS), ["eth", "base", "arbitrum", "sol", "btc"]);
  assert.deepEqual(ST.marketSpec("eth", "mainnet", "ETH"), { profile: "production", chainId: 1 });
  assert.deepEqual(ST.marketSpec("eth", "sepolia", "usdc"), { profile: "sepolia", chainId: 11155111 });
  assert.deepEqual(ST.marketSpec("eth", "rehearsal", "USDT"), { profile: "rehearsal", chainId: 31337 });
  assert.equal(ST.marketSpec("sol", "mainnet", "SOL").profile, "sol-mainnet");
  assert.equal(ST.marketSpec("sol", "devnet", "USDC").profile, "sol-devnet");
  assert.equal(ST.marketSpec("sol", "localnet", "USDT").profile, "sol-rehearsal");
  assert.equal(ST.marketProblem("btc", "signet", "BTC"), null);
  assert.equal(ST.marketProblem("btc", "mainnet", "btc"), null);
  assert.equal(ST.marketProblem("eth", "mainnet"), null, "network-only check");
  // v0.8.0 L2: Base and Arbitrum on their own profiles and chain ids; USDT on Arbitrum One only
  for (const [c, n, profile, chainId, assets] of [
    ["base", "mainnet", "base", 8453, ["ETH", "USDC"]],
    ["base", "sepolia", "base-sepolia", 84532, ["ETH", "USDC"]],
    ["arbitrum", "mainnet", "arbitrum", 42161, ["ETH", "USDC", "USDT"]],
    ["arbitrum", "sepolia", "arbitrum-sepolia", 421614, ["ETH", "USDC"]],
  ]) {
    for (const a of assets) assert.deepEqual(ST.marketSpec(c, n, a.toLowerCase()), { profile, chainId, assets }, `${c}/${n}/${a}`);
  }
  assert.deepEqual([...ST.EVM_CHAINS], ["eth", "base", "arbitrum"]);
  assert.equal(ST.isEvmChain("base"), true);
  assert.equal(ST.isEvmChain("sol"), false);
});

test("unknown chains, networks and assets are refused, never mapped to a default", () => {
  const bad = [
    ["eth", "hardhat", "ETH"],
    ["eth", "ropsten", "ETH"],
    ["eth", "", "ETH"],
    ["eth", "Mainnet", "ETH"],
    ["eth", "mainnet", "DAI"],
    ["eth", "mainnet", "SOL"],
    ["eth", "mainnet", "BTC"],
    ["sol", "rehearsal", "SOL"],
    ["sol", "testnet", "SOL"],
    ["sol", "mainnet", "ETH"],
    ["btc", "regtest", "BTC"],
    ["btc", "testnet", "BTC"],
    ["btc", "mainnet", "USDC"],
    ["base", "mainnet", "USDT"],
    ["base", "sepolia", "USDT"],
    ["arbitrum", "sepolia", "USDT"],
    ["base", "rehearsal", "ETH"],
    ["arbitrum", "devnet", "ETH"],
    ["optimism", "mainnet", "ETH"],
    ["base", "mainnet", "SOL"],
    ["", "mainnet", "ETH"],
    ["__proto__", "mainnet", "ETH"],
    ["eth", "__proto__", "ETH"],
    ["eth", "constructor", "ETH"],
    [null, null, null],
    ["eth", 1, "ETH"],
    ["eth", "mainnet", 7],
  ];
  for (const [c, n, a] of bad) {
    assert.ok(ST.marketProblem(c, n, a), `${c}/${n}/${a} must be refused`);
    assert.throws(() => ST.marketSpec(c, n, a), (e) => e instanceof ST.ExecutorStateError && e.code === "UNKNOWN_MARKET", `${c}/${n}/${a}`);
  }
});

test("the executor source has no rehearsal / 31337 fallback left", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../lib/maker-executor.js"), "utf8");
  const body = (name) => {
    const i = src.indexOf(`function ${name}(`);
    assert.ok(i >= 0, name);
    return src.slice(i, src.indexOf("\n}\n", i));
  };
  for (const f of ["evmMarketSpec", "ethProfileFor", "solProfileForNetwork", "ethChainIdFor"]) {
    const b = body(f);
    assert.match(b, /[mM]arketSpec\(/, f);
    assert.doesNotMatch(b, /return "?(rehearsal|sol-rehearsal|31337)"?;/, f);
  }
});

test("state load refuses an active swap or quote on an unknown market", () => {
  const base = ST.createEmptyExecutorState();
  const quote = {
    d: "0".repeat(32),
    side: "sell-noid",
    chain: "eth",
    network: "hardhat",
    asset: "ETH",
    contract_version: 2,
    noid_micro: "1000000",
    quote_units: "1000",
    tier_index: 0,
    expires_at: 2,
    created_at: 1,
    event_ids: [],
    status: "open",
  };
  const doc = { ...base, quoteMap: { "q-1": quote } };
  assert.throws(() => ST.validateExecutorState(doc), (e) => e instanceof ST.ExecutorStateError && /unknown eth network/.test(e.message));
  const ok = { ...base, quoteMap: { "q-1": { ...quote, network: "sepolia" } } };
  try {
    ST.validateExecutorState(ok);
  } catch (e) {
    // any other schema complaint is fine for this test; the market itself must not be the problem
    assert.doesNotMatch(e.message, /unknown (eth|maker)/);
  }
});

test("v0.8.0 L2: a Base or Arbitrum swap's live.js commands name its own chain id, with the mainnet fee flags on mainnet only", async () => {
  const { createCliAdapters } = require("../lib/maker-executor");
  for (const [chain, network, chainId, mainnet] of [
    ["base", "mainnet", "8453", true],
    ["base", "sepolia", "84532", false],
    ["arbitrum", "mainnet", "42161", true],
    ["arbitrum", "sepolia", "421614", false],
    ["eth", "mainnet", "1", true],
  ]) {
    const calls = [];
    const execFn = async (bin, args) => {
      calls.push(args);
      return { stdout: "{}", stderr: "", json: {} };
    };
    const fees = mainnet ? { ethMaxFeeGwei: "2", ethPriorityFeeGwei: "0.01" } : {};
    const a = createCliAdapters({ execFn, ethKeyFile: "/k", ethRpc: "http://127.0.0.1:8545", ethSweepTo: "0x" + "1".repeat(40), live: true, ...fees });
    await a.sweepCounter({ chain, network, swap_file: "/s.json" }, {});
    const args = calls[0];
    assert.equal(args[args.indexOf("--chain-id") + 1], chainId, `${chain}/${network}`);
    assert.equal(args.includes("--mainnet"), mainnet, `${chain}/${network}`);
    if (mainnet) assert.equal(args[args.indexOf("--max-fee-gwei") + 1], "2");
  }
  const a = createCliAdapters({ execFn: async () => ({ stdout: "{}", stderr: "", json: {} }), ethKeyFile: "/k", ethRpc: "http://127.0.0.1:8545" });
  await assert.rejects(() => a.sweepCounter({ chain: "optimism", network: "mainnet", swap_file: "/s.json" }, { to: "0x" + "1".repeat(40) }), (e) => e.code === "UNSUPPORTED_CHAIN");
  await assert.rejects(() => a.sweepCounter({ chain: "base", network: "rehearsal", swap_file: "/s.json" }, { to: "0x" + "1".repeat(40) }), (e) => e.code === "UNKNOWN_MARKET");
});
