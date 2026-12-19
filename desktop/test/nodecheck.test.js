"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createNodeCheck,
  isLoopback,
  isSafeRpcUrl,
  isPublicRelayHost,
  probeRelays,
  activeMainnetProfiles,
  CHECKPOINT,
  CHECKPOINTS,
  MAINNET_WANTED_MS,
  SOL_MAINNET_GENESIS,
  SOL_DEVNET_GENESIS,
  SOL_DEFAULT_RPCS,
  detectActiveSolanaSwap,
} = require("../lib/nodecheck");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const NOID = "http://127.0.0.1:9601";
const ETH1 = "https://sepolia.example.invalid/secret-api-key-123";
const ETH2 = "https://second.example.invalid/other-key";

const baseSettings = () => ({ noid_rpc: NOID, eth: { sepolia: { rpc: ETH1, rpc2: ETH2 }, rehearsal: { rpc: "http://127.0.0.1:8545", rpc2: null } } });

/** A scripted post: handlers[url][method] is a value, a function, or an Error to throw. */
function fakePost(handlers, log = []) {
  return async (url, body) => {
    log.push({ url, method: body.method, params: body.params });
    const h = handlers[url] && handlers[url][body.method];
    if (h === undefined) return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } };
    const v = typeof h === "function" ? h(body.params) : h;
    if (v instanceof Error) throw v;
    return { jsonrpc: "2.0", id: 1, result: v };
  };
}
const refused = () => Object.assign(new Error("refused"), { kind: "refused" });
const transport = () => Object.assign(new Error("transport"), { kind: "transport" });

function make({ handlers, settings = baseSettings, checkpoint = null, profiles }) {
  return createNodeCheck({ post: fakePost(handlers), now: () => NOW, settings, checkpoint, profiles, autoStart: false });
}

const goodNoid = (extra = {}) => ({
  paranoid_blockCount: 300000,
  paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === 279370 ? "AB".repeat(32) : "cd".repeat(32), timestamp: NOW_S - 20 }),
  ...extra,
});
const goodEth = (id = 11155111, age = 5) => ({ eth_chainId: "0x" + id.toString(16), eth_getBlockByNumber: { number: "0x1", timestamp: "0x" + (NOW_S - age).toString(16) } });

test("isLoopback", () => {
  for (const u of ["http://127.0.0.1:9601", "http://[::1]:9601"]) assert.equal(isLoopback(u), true, u);
  // a name is resolved through the hosts file, so it is not an address of this machine by its own word
  for (const u of ["http://localhost:9601", "http://LOCALHOST:9601", "http://localhost.:9601", "http://192.168.1.5:9601", "https://example.com", "nope", "http://127.0.0.1.evil.com"]) assert.equal(isLoopback(u), false, u);
});

test("all good: ok / ok; a null checkpoint reports chain_checked false", async () => {
  const c = make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth(), [ETH2]: goodEth() } });
  const s = await c.checkOnce();
  assert.equal(s.noid.state, "ok");
  assert.equal(s.noid.tip, 300000);
  assert.equal(s.noid.chain_checked, false);
  assert.equal(s.noid.ok_since_start, true);
  assert.equal(s.noid.checked_at, NOW);
  assert.equal(s.eth.state, "ok");
  assert.equal(s.eth.chain_id, 11155111);
  assert.equal(s.eth.endpoints, 2);
  assert.deepEqual(c.status(), s);
});

test("the pinned checkpoint: height 279,370, a 32-byte hex hash, frozen, and used when no checkpoint is given", async () => {
  assert.equal(CHECKPOINT.height, 279370);
  assert.match(CHECKPOINT.hash, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(CHECKPOINT));
  const withDefault = (hashAt) =>
    createNodeCheck({
      post: fakePost({ [NOID]: goodNoid({ paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === 279370 ? hashAt : "cd".repeat(32), timestamp: NOW_S - 20 }) }), [ETH1]: goodEth(), [ETH2]: goodEth() }),
      now: () => NOW,
      settings: baseSettings,
      autoStart: false,
    }).checkOnce();
  const ok = await withDefault(CHECKPOINT.hash.toUpperCase());
  assert.equal(ok.noid.state, "ok");
  assert.equal(ok.noid.chain_checked, true);
  const other = await withDefault("ab".repeat(32));
  assert.equal(other.noid.state, "wrong_chain");
  assert.equal(other.noid.chain_checked, false);
});

test("a matching checkpoint sets chain_checked; a different hash is wrong_chain", async () => {
  const cp = { height: 279370, hash: "ab".repeat(32) };
  const ok = await make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth() }, checkpoint: cp }).checkOnce();
  assert.equal(ok.noid.state, "ok");
  assert.equal(ok.noid.chain_checked, true);
  const bad = await make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth() }, checkpoint: { height: 279370, hash: "00".repeat(32) } }).checkOnce();
  assert.equal(bad.noid.state, "wrong_chain");
  assert.equal(bad.noid.chain_checked, false);
  const behind = await make({ handlers: { [NOID]: goodNoid({ paranoid_blockCount: 100 }) }, checkpoint: cp }).checkOnce();
  assert.equal(behind.noid.state, "behind", "a tip below the checkpoint cannot be judged: behind");
});

test("Parano1d states: not_running, behind, error, a non-loopback address", async () => {
  const run = async (noidHandlers, settings) => (await make({ handlers: { [NOID]: noidHandlers, "http://10.0.0.5:9601": goodNoid() }, settings }).checkOnce()).noid.state;
  assert.equal(await run({ paranoid_blockCount: refused() }), "not_running");
  assert.equal(await run(goodNoid({ paranoid_getBlockHeader: () => ({ timestamp: NOW_S - 601 }) })), "behind");
  assert.equal(await run(goodNoid({ paranoid_getBlockHeader: () => ({ timestamp: NOW_S - 600 }) })), "ok");
  assert.equal(await run({ paranoid_blockCount: transport() }), "error");
  assert.equal(await run({ paranoid_blockCount: "banana" }), "error");
  assert.equal(await run({ paranoid_blockCount: 5 }), "error", "no header answer");
  assert.equal(await run({}), "error", "a JSON-RPC error answer");
  assert.equal(await run(goodNoid(), () => ({ noid_rpc: "http://10.0.0.5:9601", eth: {} })), "error", "never asks a non-loopback node");
});

test("ok_since_start stays true after a later failure", async () => {
  let up = true;
  const handlers = { [NOID]: { paranoid_blockCount: () => (up ? 5 : refused()), paranoid_getBlockHeader: { timestamp: NOW_S } }, [ETH1]: goodEth() };
  const c = make({ handlers });
  assert.equal((await c.checkOnce()).noid.ok_since_start, true);
  up = false;
  const s = await c.checkOnce();
  assert.equal(s.noid.state, "not_running");
  assert.equal(s.noid.ok_since_start, true);
  const fresh = make({ handlers: { [NOID]: { paranoid_blockCount: refused() } } });
  assert.equal((await fresh.checkOnce()).noid.ok_since_start, false);
});

test("Ethereum states: wrong chain, behind, unreachable, the worst endpoint wins", async () => {
  const eth = async (h1, h2) => (await make({ handlers: { [NOID]: goodNoid(), [ETH1]: h1, [ETH2]: h2 } }).checkOnce()).eth.state;
  assert.equal(await eth(goodEth(), goodEth()), "ok");
  assert.equal(await eth(goodEth(1), goodEth()), "wrong_chain");
  assert.equal(await eth(goodEth(11155111, 121), goodEth()), "behind");
  assert.equal(await eth(goodEth(11155111, 120), goodEth()), "ok");
  assert.equal(await eth({ eth_chainId: refused() }, goodEth()), "unreachable");
  assert.equal(await eth(goodEth(1), { eth_chainId: refused() }), "unreachable", "unreachable ranks worse than wrong_chain");
  assert.equal(await eth({ eth_chainId: transport() }, goodEth()), "unreachable");
  assert.equal(await eth({}, goodEth()), "error");
});

test("rehearsal profile: chain 31337, and block age is not judged", async () => {
  const c = make({
    handlers: { [NOID]: goodNoid(), "http://127.0.0.1:8545": { eth_chainId: "0x7a69", eth_getBlockByNumber: { timestamp: "0x1" } } },
    profiles: () => ["rehearsal"],
  });
  const s = await c.checkOnce();
  assert.equal(s.eth.state, "ok");
  assert.equal(s.eth.chain_id, 31337);
  assert.equal(s.eth.endpoints, 1);
});

test("no configured endpoint is unreachable with zero endpoints", async () => {
  const s = await make({ handlers: { [NOID]: goodNoid() }, settings: () => ({ noid_rpc: NOID, eth: { sepolia: { rpc: null, rpc2: null } } }) }).checkOnce();
  assert.equal(s.eth.state, "unreachable");
  assert.equal(s.eth.endpoints, 0);
});

test("settings may come wrapped, or fail to load", async () => {
  const wrapped = await make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth() }, settings: () => ({ ok: true, settings: baseSettings() }) }).checkOnce();
  assert.equal(wrapped.noid.state, "ok");
  const broken = await make({ handlers: {}, settings: () => { throw new Error("bad file"); } }).checkOnce();
  assert.equal(broken.noid.state, "error");
});

test("no URL, host, key or error text appears anywhere in the status", async () => {
  const handlers = { [NOID]: { paranoid_blockCount: refused() }, [ETH1]: { eth_chainId: Object.assign(new Error(`failed ${ETH1}`), { kind: "weird" }) }, [ETH2]: goodEth() };
  const c = make({ handlers });
  const text = JSON.stringify(await c.checkOnce());
  for (const bad of ["127.0.0.1", "9601", "example", "secret-api-key", "other-key", "http", "failed"]) assert.ok(!text.includes(bad), `status leaks ${bad}`);
});

test("the status before the first check holds no state it has not measured", () => {
  const c = make({ handlers: {} });
  const s = c.status();
  assert.equal(s.noid.checked_at, null);
  assert.equal(s.noid.ok_since_start, false);
  assert.equal(s.eth.checked_at, null);
});

test("only read-only methods are called", async () => {
  const log = [];
  const post = fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [ETH2]: goodEth() }, log);
  await createNodeCheck({ post, now: () => NOW, settings: baseSettings, autoStart: false }).checkOnce();
  const allowed = new Set(["paranoid_blockCount", "paranoid_getBlockHeader", "eth_chainId", "eth_getBlockByNumber"]);
  assert.ok(log.length > 0);
  for (const l of log) assert.ok(allowed.has(l.method), l.method);
});

test("autoStart runs a check at once and then on the interval; stop ends it", async () => {
  const timers = [];
  let calls = 0;
  const post = async (_u, body) => {
    if (body.method === "paranoid_blockCount") calls += 1;
    throw refused();
  };
  const c = createNodeCheck({ post, now: () => NOW, settings: baseSettings, setIntervalFn: (fn, ms) => (timers.push({ fn, ms }), { unref() {} }), clearIntervalFn: () => timers.push("cleared") });
  await c.checkOnce();
  assert.equal(timers[0].ms, 15000);
  assert.ok(calls >= 1);
  timers[0].fn();
  c.stop();
  assert.equal(timers[timers.length - 1], "cleared");
});

test("overlapping checks share one run", async () => {
  let n = 0;
  const post = async () => {
    n += 1;
    throw refused();
  };
  const c = createNodeCheck({ post, now: () => NOW, settings: () => ({ noid_rpc: NOID, eth: {} }), autoStart: false });
  await Promise.all([c.checkOnce(), c.checkOnce(), c.checkOnce()]);
  assert.equal(n, 1);
});

test("mainnet opening (2026-12-08): production is chain 1 in the node check, and the version is 0.6.0", () => {
  const nc = require("../lib/nodecheck");
  assert.equal(nc.CHAIN_IDS.production, 1);
  assert.equal(nc.CHAIN_IDS.sepolia, 11155111);
  assert.equal(require("../package.json").version, "0.8.2");
});

// ---------------------------------------------------------------- the base fee (launch spec 5.1)

const withFee = (hexFee, number = "0x10", age = 5, id = 11155111) => ({ eth_chainId: "0x" + id.toString(16), eth_getBlockByNumber: { number, baseFeePerGas: hexFee, timestamp: "0x" + (NOW_S - age).toString(16) } });
const GWEI = 1_000_000_000n;

test("the base fee: a decimal string of wei, the block number and the read time, read from the same latest-block call", async () => {
  const log = [];
  const c = createNodeCheck({ post: fakePost({ [NOID]: goodNoid(), [ETH1]: withFee("0x" + (3n * GWEI / 10n).toString(16), "0x2a"), [ETH2]: goodEth() }, log), now: () => NOW, settings: baseSettings, checkpoint: null, autoStart: false });
  const s = await c.checkOnce();
  assert.deepEqual(s.eth.fee, { base_fee_wei: "300000000", block: 42, at: NOW, profile: "sepolia" });
  assert.deepEqual(s.eth.fees, { sepolia: { base_fee_wei: "300000000", block: 42, at: NOW, profile: "sepolia" } });
  assert.deepEqual(c.status().eth.fee, s.eth.fee);
  // no extra call: the latest-block read of the age check is the one
  assert.equal(log.filter((l) => l.method === "eth_getBlockByNumber").length, 2);
});

test("the base fee: of two endpoints the newer block wins; one without a base fee does not hide the other", async () => {
  const c = make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee("0x64", "0x10"), [ETH2]: withFee("0xc8", "0x11") } });
  assert.deepEqual((await c.checkOnce()).eth.fee, { base_fee_wei: "200", block: 17, at: NOW, profile: "sepolia" });
  const d = make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth(), [ETH2]: withFee("0xc8", "0x11") } });
  assert.equal((await d.checkOnce()).eth.fee.base_fee_wei, "200");
});

test("the base fee is null when no endpoint gave a good one: a block without the field, an odd value, a node that is behind, on another chain or unreachable", async () => {
  assert.equal((await make({ handlers: { [NOID]: goodNoid(), [ETH1]: goodEth(), [ETH2]: goodEth() } }).checkOnce()).eth.fee, null);
  for (const odd of ["300", "0x", "0xzz", 300, null, "0x" + "f".repeat(33)]) {
    const s = await make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee(odd), [ETH2]: withFee(odd) } }).checkOnce();
    assert.equal(s.eth.fee, null, String(odd));
  }
  assert.equal((await make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee("0x64", "0x10", 500), [ETH2]: withFee("0x64", "0x10", 500) } }).checkOnce()).eth.fee, null, "behind");
  assert.equal((await make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee("0x64", "0x10", 5, 1), [ETH2]: { eth_chainId: refused() } } }).checkOnce()).eth.fee, null, "wrong chain, unreachable");
  assert.equal((await make({ handlers: { [NOID]: goodNoid() }, settings: () => ({ noid_rpc: NOID, eth: {} }) }).checkOnce()).eth.fee, null, "no endpoint");
});

test("the rehearsal profile reads no block, so it has no fee", async () => {
  const c = make({ handlers: { [NOID]: goodNoid(), "http://127.0.0.1:8545": { eth_chainId: "0x7a69" } }, profiles: () => ["rehearsal"] });
  assert.equal((await c.checkOnce()).eth.fee, null);
});

test("the fee of each profile is kept apart, and Ethereum mainnet is the one the page shows when both were read", async () => {
  const MAIN = "https://main.example.invalid/k";
  const settings = () => ({ noid_rpc: NOID, eth: { sepolia: { rpc: ETH1, rpc2: null }, production: { rpc: MAIN, rpc2: null } } });
  const c = make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee("0x64", "0x10"), [MAIN]: withFee("0x12c", "0x20", 5, 1) }, settings });
  const s = await c.checkOnce();
  assert.equal(s.eth.fees.sepolia.base_fee_wei, "100");
  assert.equal(s.eth.fees.production.base_fee_wei, "300");
  assert.deepEqual(s.eth.fee, s.eth.fees.production);
  assert.equal(s.eth.fee.profile, "production");
});

test("a later failed read keeps the last good fee with its old time, so a reader can see it is stale", async () => {
  let t = NOW;
  let tick = 0;
  const post = async (url, body) => {
    const h = tick === 0 ? { [NOID]: goodNoid(), [ETH1]: withFee("0x64", "0x10"), [ETH2]: goodEth() } : { [NOID]: goodNoid(), [ETH1]: { eth_chainId: refused() }, [ETH2]: { eth_chainId: refused() } };
    const m = h[url] && h[url][body.method];
    if (m === undefined) return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } };
    const v = typeof m === "function" ? m(body.params) : m;
    if (v instanceof Error) throw v;
    return { jsonrpc: "2.0", id: 1, result: v };
  };
  const c = createNodeCheck({ post, now: () => t, settings: baseSettings, checkpoint: null, autoStart: false });
  await c.checkOnce();
  tick = 1;
  t = NOW + 600_000;
  const s = await c.checkOnce();
  assert.equal(s.eth.state, "unreachable");
  assert.deepEqual(s.eth.fee, { base_fee_wei: "100", block: 16, at: NOW, profile: "sepolia" });
  assert.equal(s.eth.checked_at, NOW + 600_000);
});

test("the status never carries an endpoint address or a key", async () => {
  const c = make({ handlers: { [NOID]: goodNoid(), [ETH1]: withFee("0x64"), [ETH2]: withFee("0x64") } });
  const text = JSON.stringify(await c.checkOnce());
  assert.ok(!text.includes("example.invalid") && !text.includes("secret-api-key"));
});

// ---------------------------------------------------------------- Solana RPC health check

const SOL1 = "https://sol-one.example.invalid/v2/secret-sol-key-1?api-key=SOLSECRET1";
const SOL2 = "https://sol-two.example.invalid/v2/secret-sol-key-2?token=SOLSECRET2";
const SOL_LOCAL = "http://127.0.0.1:8899";
const SOL_LOCAL_GENESIS = "Loca1Net11111111111111111111111111111111111";
const ISO_NOW = new Date(NOW).toISOString();

const goodSol = (genesis = SOL_MAINNET_GENESIS, slot = 310_000_000) => ({
  getGenesisHash: genesis,
  getSlot: slot,
});

test("Solana health check: off by default when unconfigured and no active Solana swaps exist", async () => {
  const log = [];
  const c = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [ETH2]: goodEth() }, log),
    now: () => NOW,
    settings: baseSettings,
    checkpoint: null,
    autoStart: false,
  });
  assert.deepEqual(c.status().solana, { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null });
  const s = await c.checkOnce();
  assert.deepEqual(s.solana, { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null });
  assert.equal(log.some((l) => l.method === "getGenesisHash" || l.method === "getSlot"), false);
});

test("Solana health check: ok on mainnet dual-RPC, devnet, and loopback rehearsal", async () => {
  // Mainnet dual-RPC: conservative minimum slot, rpc_count 2, ISO checked_at
  const log = [];
  const mainCheck = createNodeCheck({
    post: fakePost({
      [NOID]: goodNoid(),
      [ETH1]: goodEth(),
      [SOL1]: goodSol(SOL_MAINNET_GENESIS, 320_000_015),
      [SOL2]: goodSol(SOL_MAINNET_GENESIS, 320_000_010),
    }, log),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: SOL1, rpc2: SOL2 } }),
    checkpoint: null,
    autoStart: false,
  });
  const sMain = await mainCheck.checkOnce();
  assert.deepEqual(sMain.solana, {
    state: "ok",
    cluster: "mainnet",
    slot: 320_000_010,
    rpc_count: 2,
    checked_at: ISO_NOW,
    why: null,
  });
  // Read-only methods only
  const solCalls = log.filter((l) => l.url === SOL1 || l.url === SOL2);
  assert.equal(solCalls.length, 4);
  for (const call of solCalls) assert.ok(call.method === "getGenesisHash" || call.method === "getSlot");

  // Devnet single-RPC via flat settings key
  const devCheck = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL1]: goodSol(SOL_DEVNET_GENESIS, 987654) }),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), sol_rpc: SOL1 }),
    checkpoint: null,
    autoStart: false,
  });
  const sDev = await devCheck.checkOnce();
  assert.deepEqual(sDev.solana, {
    state: "ok",
    cluster: "devnet",
    slot: 987654,
    rpc_count: 1,
    checked_at: ISO_NOW,
    why: null,
  });

  // Loopback rehearsal with custom genesis hash
  const rehCheck = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL_LOCAL]: goodSol(SOL_LOCAL_GENESIS, 42) }),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rehearsal: { rpc: SOL_LOCAL } } }),
    checkpoint: null,
    autoStart: false,
  });
  const sReh = await rehCheck.checkOnce();
  assert.deepEqual(sReh.solana, {
    state: "ok",
    cluster: "rehearsal",
    slot: 42,
    rpc_count: 1,
    checked_at: ISO_NOW,
    why: null,
  });
});

test("Solana health check: down states, cluster mismatch, disagreement, URL safety, and zero secret leakage", async () => {
  assert.equal(isSafeRpcUrl("https://api.mainnet-beta.solana.com"), true);
  assert.equal(isSafeRpcUrl("http://127.0.0.1:8899"), true);
  assert.equal(isSafeRpcUrl("http://[::1]:8899"), true);
  assert.equal(isSafeRpcUrl("http://localhost:8899"), false);
  assert.equal(isSafeRpcUrl("http://remote.example:8899"), false);
  assert.equal(isSafeRpcUrl("file:///etc/passwd"), false);

  // 1. Unreachable / raw error with credentials is scrubbed completely
  const secretErr = Object.assign(new Error(`connect failed https://user:pw99@${SOL1}`), { kind: "transport" });
  const downCheck = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL1]: { getGenesisHash: secretErr } }),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: SOL1 } }),
    checkpoint: null,
    autoStart: false,
  });
  const sDown = await downCheck.checkOnce();
  assert.equal(sDown.solana.state, "down");
  assert.equal(sDown.solana.slot, null);
  assert.equal(sDown.solana.rpc_count, 1);
  assert.equal(sDown.solana.checked_at, ISO_NOW);
  assert.equal(sDown.solana.why, "Solana RPC unreachable");
  const serialized = JSON.stringify(sDown);
  for (const leak of ["sol-one", "secret-sol-key", "SOLSECRET1", "pw99", "user:", "http", "failed"]) {
    assert.ok(!serialized.includes(leak), `status must not leak ${leak}`);
  }

  // 2. Dual-RPC cluster disagreement fails closed
  const splitCheck = createNodeCheck({
    post: fakePost({
      [NOID]: goodNoid(),
      [ETH1]: goodEth(),
      [SOL1]: goodSol(SOL_MAINNET_GENESIS, 100),
      [SOL2]: goodSol(SOL_DEVNET_GENESIS, 100),
    }),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: SOL1, rpc2: SOL2 } }),
    checkpoint: null,
    autoStart: false,
  });
  const sSplit = await splitCheck.checkOnce();
  assert.equal(sSplit.solana.state, "down");
  assert.equal(sSplit.solana.cluster, null);
  assert.equal(sSplit.solana.slot, null);
  assert.match(sSplit.solana.why, /disagree/i);

  // 3. Expected mainnet cluster receiving devnet genesis fails closed
  const wrongClusterCheck = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL1]: goodSol(SOL_DEVNET_GENESIS, 55) }),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: SOL1, cluster: "mainnet" } }),
    checkpoint: null,
    autoStart: false,
  });
  const sWrong = await wrongClusterCheck.checkOnce();
  assert.equal(sWrong.solana.state, "down");
  assert.match(sWrong.solana.why, /mismatch/i);

  // 4. Plain HTTP remote URL rejected BEFORE calling post()
  const badLog = [];
  const unsafeUrl = "http://remote-sol.example.invalid:8899/secret-path";
  const unsafeCheck = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [unsafeUrl]: goodSol() }, badLog),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: unsafeUrl } }),
    checkpoint: null,
    autoStart: false,
  });
  const sUnsafe = await unsafeCheck.checkOnce();
  assert.equal(sUnsafe.solana.state, "down");
  assert.equal(sUnsafe.solana.rpc_count, 0);
  assert.equal(badLog.some((l) => l.url === unsafeUrl), false, "unsafe plain HTTP remote RPC must never be called");
  assert.ok(!JSON.stringify(sUnsafe).includes("remote-sol") && !JSON.stringify(sUnsafe).includes("secret-path"));
});

test("Solana health check: active sol/ swap triggers default cluster check; terminal swaps stay off", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-nc-sol-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Terminal swap only -> stays off, 0 Solana RPC requests
  fs.writeFileSync(
    path.join(dir, "done1.sol.json"),
    JSON.stringify({ version: 1, chain: "solana", phase: "settled", public: { sol: { profile: "sol-devnet" } } }),
  );
  assert.equal(detectActiveSolanaSwap(dir).active, false);
  const offLog = [];
  const cOff = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth() }, offLog),
    now: () => NOW,
    settings: baseSettings,
    solDir: dir,
    checkpoint: null,
    autoStart: false,
  });
  assert.equal((await cOff.checkOnce()).solana.state, "off");
  assert.equal(offLog.some((l) => l.method === "getGenesisHash"), false);

  // Active devnet swap -> checks default devnet RPC cleanly
  fs.writeFileSync(
    path.join(dir, "live1.sol.json"),
    JSON.stringify({ version: 1, chain: "solana", phase: "sol_locked", public: { sol: { profile: "sol-devnet" } } }),
  );
  assert.deepEqual(detectActiveSolanaSwap(dir), { active: true, cluster: "devnet", profile: "sol-devnet" });
  const cLive = createNodeCheck({
    post: fakePost({
      [NOID]: goodNoid(),
      [ETH1]: goodEth(),
      [SOL_DEFAULT_RPCS.devnet[0]]: goodSol(SOL_DEVNET_GENESIS, 1234567),
    }),
    now: () => NOW,
    settings: baseSettings,
    solDir: dir,
    checkpoint: null,
    autoStart: false,
  });
  const sLive = await cLive.checkOnce();
  assert.deepEqual(sLive.solana, {
    state: "ok",
    cluster: "devnet",
    slot: 1234567,
    rpc_count: 1,
    checked_at: ISO_NOW,
    why: null,
  });
});

test("Solana health check [M-3]: rejects credentialed URLs before post, refuses symlinked solDir, preserves L4 mainnet privacy, and never crosses clusters", async (t) => {
  // 1. Credentialed RPC URLs rejected by isSafeRpcUrl and never passed to post()
  assert.equal(isSafeRpcUrl("https://user:pass@sol.example.invalid"), false);
  assert.equal(isSafeRpcUrl("https://user@sol.example.invalid"), false);
  assert.equal(isSafeRpcUrl("https://:pass@sol.example.invalid"), false);
  assert.equal(isSafeRpcUrl("http://user:pass@127.0.0.1:8899"), false);

  const credLog = [];
  const credUrl = "https://soluser:solpass@cred-sol.example.invalid/rpc";
  const cCred = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [credUrl]: goodSol() }, credLog),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { rpc: credUrl } }),
    checkpoint: null,
    autoStart: false,
  });
  const sCred = await cCred.checkOnce();
  assert.equal(sCred.solana.state, "down");
  assert.equal(sCred.solana.rpc_count, 0);
  assert.equal(credLog.some((l) => l.url === credUrl || l.method === "getGenesisHash"), false, "credentialed URL must never be called");
  const credJson = JSON.stringify(sCred);
  for (const leak of ["soluser", "solpass", "cred-sol"]) {
    assert.ok(!credJson.includes(leak), `status must not leak ${leak}`);
  }

  // 2. Symlinked solDir refused by detectActiveSolanaSwap and createNodeCheck
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-nc-sol-sym-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realSolDir = path.join(root, "real-sol");
  const linkSolDir = path.join(root, "link-sol");
  fs.mkdirSync(realSolDir);
  fs.writeFileSync(
    path.join(realSolDir, "live-main.sol.json"),
    JSON.stringify({ version: 1, chain: "solana", phase: "sol_locked", public: { sol: { profile: "sol-mainnet" } } }),
  );
  fs.symlinkSync(realSolDir, linkSolDir, "dir");

  assert.deepEqual(detectActiveSolanaSwap(linkSolDir), { active: false, cluster: null, profile: null });
  const symLog = [];
  const cSym = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL_DEFAULT_RPCS.mainnet[0]]: goodSol(SOL_MAINNET_GENESIS, 100) }, symLog),
    now: () => NOW,
    settings: baseSettings,
    solDir: linkSolDir,
    mainnetWanted: () => false,
    checkpoint: null,
    autoStart: false,
  });
  const sSym = await cSym.checkOnce();
  assert.equal(sSym.solana.state, "off");
  assert.equal(symLog.some((l) => l.method === "getGenesisHash"), false, "symlinked solDir must not trigger Solana RPC calls");

  // 3. Profile-keyed settings.solana.mainnet NOT polled when useMainnet === false and no active mainnet Solana swap exists
  const privLog = [];
  const cPriv = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL1]: goodSol(SOL_MAINNET_GENESIS, 400_000_000) }, privLog),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { mainnet: { rpc: SOL1 } } }),
    mainnetWanted: () => false,
    checkpoint: null,
    autoStart: false,
  });
  const sPriv = await cPriv.checkOnce();
  assert.equal(sPriv.solana.state, "off");
  assert.equal(privLog.some((l) => l.url === SOL1 || l.method === "getGenesisHash"), false, "mainnet profile must stay idle when useMainnet is false");

  // And when useMainnet === true, settings.solana.mainnet IS polled
  const mainWantedLog = [];
  const cMainWanted = createNodeCheck({
    post: fakePost({ [NOID]: goodNoid(), [ETH1]: goodEth(), [SOL1]: goodSol(SOL_MAINNET_GENESIS, 400_000_000) }, mainWantedLog),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { mainnet: { rpc: SOL1 } } }),
    mainnetWanted: () => true,
    checkpoint: null,
    autoStart: false,
  });
  const sMainWanted = await cMainWanted.checkOnce();
  assert.equal(sMainWanted.solana.state, "ok");
  assert.equal(sMainWanted.solana.cluster, "mainnet");
  assert.equal(mainWantedLog.some((l) => l.url === SOL1), true);

  // 4. Active devnet swap NEVER falls through to settings.solana.mainnet (uses SOL_DEFAULT_RPCS.devnet instead)
  const devSolDir = path.join(root, "dev-sol");
  fs.mkdirSync(devSolDir);
  fs.writeFileSync(
    path.join(devSolDir, "dev1.sol.json"),
    JSON.stringify({ version: 1, chain: "solana", phase: "noid_funded", public: { sol: { profile: "sol-devnet" } } }),
  );
  const crossLog = [];
  const cCross = createNodeCheck({
    post: fakePost(
      {
        [NOID]: goodNoid(),
        [ETH1]: goodEth(),
        [SOL1]: goodSol(SOL_MAINNET_GENESIS, 999_999),
        [SOL_DEFAULT_RPCS.devnet[0]]: goodSol(SOL_DEVNET_GENESIS, 555_555),
      },
      crossLog,
    ),
    now: () => NOW,
    settings: () => ({ ...baseSettings(), solana: { mainnet: { rpc: SOL1 } } }),
    solDir: devSolDir,
    mainnetWanted: () => true,
    checkpoint: null,
    autoStart: false,
  });
  const sCross = await cCross.checkOnce();
  assert.equal(sCross.solana.state, "ok");
  assert.equal(sCross.solana.cluster, "devnet");
  assert.equal(sCross.solana.slot, 555_555);
  assert.equal(crossLog.some((l) => l.url === SOL1), false, "active devnet swap must never fall through to settings.solana.mainnet");
  assert.equal(crossLog.some((l) => l.url === SOL_DEFAULT_RPCS.devnet[0]), true);
});

// ---------------------------------------------------------------- M-1: Per-chain mainnet polling, parallel RPC checks, & ?want=mainnet-fee&profile=<p>

test("M-1: activeMainnetProfiles scans run.json per-chain without leaking uninvolved mainnets or reading ended dot-runs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-nc-active-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual([...activeMainnetProfiles(dir)], []);
  const mkRun = (name, obj) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "run.json"), typeof obj === "string" ? obj : JSON.stringify(obj));
  };
  mkRun("run-sep", { profile: "sepolia" });
  mkRun("run-base-sep", { profile: "base-sepolia" });
  mkRun(".ended-poly", { profile: "polygon" });
  assert.deepEqual([...activeMainnetProfiles(dir)], []);

  mkRun("run-l1", { profile: "production" });
  assert.deepEqual([...activeMainnetProfiles(dir)], ["production"]);

  mkRun("run-base", { profile: "base" });
  assert.deepEqual([...activeMainnetProfiles(dir)].sort(), ["base", "production"]);
});

test("M-1: per-chain mainnet polling prevents IP leak to uninvolved chains and isolates eth.state from unrelated down RPCs", async () => {
  const L1 = "https://l1.example.invalid";
  const BASE = "https://base.example.invalid";
  const POLY = "https://polygon.example.invalid";
  const BSC = "https://bsc.example.invalid";
  const log = [];
  let clock = NOW;

  const settings = () => ({
    noid_rpc: NOID,
    eth: {
      sepolia: { rpc: ETH1, rpc2: null },
      production: { rpc: L1, rpc2: null },
      base: { rpc: BASE, rpc2: null },
      polygon: { rpc: POLY, rpc2: null },
      bsc: { rpc: BSC, rpc2: null },
    },
  });
  const freshFee = (hexFee, number, id) => ({
    eth_chainId: "0x" + id.toString(16),
    eth_getBlockByNumber: () => ({ number, baseFeePerGas: hexFee, timestamp: "0x" + Math.floor(clock / 1000 - 5).toString(16) }),
  });
  const handlers = {
    [NOID]: goodNoid(),
    [ETH1]: freshFee("0x64", "0x10", 11155111),
    [L1]: freshFee("0x12c", "0x20", 1),
    [BASE]: freshFee("0x32", "0x30", 8453),
    // Polygon and BSC are completely down / unreachable
    [POLY]: { eth_chainId: transport() },
    [BSC]: { eth_chainId: refused() },
  };

  // Only "production" has an active run -> Base, Polygon, BSC MUST NOT be contacted and eth.state MUST stay "ok"
  const activeSet = new Set(["production"]);
  const c = createNodeCheck({
    post: fakePost(handlers, log),
    now: () => clock,
    settings,
    checkpoint: null,
    mainnetWanted: () => activeSet,
    autoStart: false,
  });

  const s1 = await c.checkOnce();
  assert.equal(s1.eth.state, "ok", "down uninvolved Polygon/BSC RPCs must NOT turn eth.state red");
  assert.equal(s1.eth.production.state, "ok");
  assert.equal(s1.eth.profiles.production.state, "ok");
  assert.deepEqual(s1.eth.profiles.base, { state: "idle" });
  assert.deepEqual(s1.eth.profiles.polygon, { state: "idle" });
  assert.deepEqual(s1.eth.profiles.bsc, { state: "idle" });
  assert.equal(log.some((l) => l.url === BASE || l.url === POLY || l.url === BSC), false, "zero IP leak to uninvolved chains");
  assert.equal(log.some((l) => l.url === L1), true);

  // Requesting Base fee via wantMainnet("base") polls Base without polling Polygon or BSC
  activeSet.clear();
  log.length = 0;
  c.wantMainnet("base");
  clock += 1000;
  const s2 = await c.checkOnce();
  assert.equal(s2.eth.state, "ok");
  assert.deepEqual(s2.eth.production, { state: "idle" });
  assert.deepEqual(s2.eth.profiles.production, { state: "idle" });
  assert.equal(s2.eth.profiles.base.state, "ok");
  assert.equal(s2.eth.profiles.base.chain_id, 8453);
  assert.equal(s2.eth.fees.base.base_fee_wei, "50");
  assert.equal(log.some((l) => l.url === BASE), true);
  assert.equal(log.some((l) => l.url === L1 || l.url === POLY || l.url === BSC), false, "wantMainnet('base') must only poll Base");

  // Unknown profile is safely ignored
  c.wantMainnet("unknown-chain");
  // After MAINNET_WANTED_MS expires, Base returns to idle and is not polled again
  clock += MAINNET_WANTED_MS + 1000;
  log.length = 0;
  const s3 = await c.checkOnce();
  assert.deepEqual(s3.eth.profiles.base, { state: "idle" });
  assert.equal(log.some((l) => l.url === BASE), false);

  // Default wantMainnet() without args still targets "production"
  c.wantMainnet();
  clock += 1000;
  const s4 = await c.checkOnce();
  assert.equal(s4.eth.production.state, "ok");
  assert.equal(log.some((l) => l.url === L1), true);
  assert.equal(log.some((l) => l.url === BASE || l.url === POLY || l.url === BSC), false);
});

test("M-1: checkEth runs multiple profiles and dual endpoints concurrently via Promise.all", async () => {
  const L1A = "https://l1-a.example.invalid";
  const L1B = "https://l1-b.example.invalid";
  const BASEA = "https://base-a.example.invalid";
  const BASEB = "https://base-b.example.invalid";
  let inFlight = 0;
  let maxInFlight = 0;
  const waiters = [];

  const post = async (url, body) => {
    if (url === NOID) {
      if (body.method === "paranoid_blockCount") return { jsonrpc: "2.0", id: 1, result: 300000 };
      return { jsonrpc: "2.0", id: 1, result: { height: body.params[0], hash: "cd".repeat(32), timestamp: NOW_S - 20 } };
    }
    if (body.method === "eth_chainId") {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      // Hold until all 4 ETH endpoints have entered eth_chainId simultaneously (would deadlock if sequential!)
      await new Promise((resolve) => {
        waiters.push(resolve);
        if (waiters.length === 4) {
          for (const w of waiters) w();
        }
      });
      inFlight -= 1;
      const cid = url === L1A || url === L1B ? "0x1" : "0x2105";
      return { jsonrpc: "2.0", id: 1, result: cid };
    }
    return { jsonrpc: "2.0", id: 1, result: { number: "0x10", baseFeePerGas: "0x64", timestamp: "0x" + (NOW_S - 5).toString(16) } };
  };

  const c = createNodeCheck({
    post,
    now: () => NOW,
    settings: () => ({
      noid_rpc: NOID,
      eth: {
        production: { rpc: L1A, rpc2: L1B },
        base: { rpc: BASEA, rpc2: BASEB },
      },
    }),
    profiles: () => ["production", "base"],
    mainnetWanted: () => new Set(["production", "base"]),
    checkpoint: null,
    autoStart: false,
  });

  const s = await c.checkOnce();
  assert.equal(s.eth.state, "ok");
  assert.equal(s.eth.endpoints, 4);
  assert.equal(maxInFlight, 4, "all 4 endpoints across both profiles must execute concurrently");
});

test("M-1: shell.js forwards GET /api/program?want=mainnet-fee&profile=base per-chain only after handler invokes wantMainnetFee", async () => {
  const { createShell } = require("../lib/shell");
  const { makeEnv, TOKEN, tick } = require("./shell-fixture");
  const { MAIN_PARTITION } = require("../lib/window");
  const wantCalls = [];
  const polledUrls = [];
  const L1_RPC = "https://l1-shell.example.invalid";
  const BASE_RPC = "https://base-shell.example.invalid";
  const POLY_RPC = "https://poly-shell.example.invalid";
  const e = makeEnv();
  const fsx = {
    ...fs,
    existsSync: (p) => (/curl(.exe)?$/.test(String(p)) ? true : fs.existsSync(p)),
  };
  const modules = {
    ...e.modules,
    programsettings: {
      load: () => ({
        noid_rpc: NOID,
        eth: {
          sepolia: { rpc: ETH1, rpc2: null },
          production: { rpc: L1_RPC, rpc2: null },
          base: { rpc: BASE_RPC, rpc2: null },
          polygon: { rpc: POLY_RPC, rpc2: null },
        },
        update_check: "off",
      }),
      save: () => {},
    },
    server: {
      startProgramServer: async (program) => {
        return {
          scheme: "no1d",
          token: TOKEN,
          mark: () => {},
          maxBody: 16384,
          handler: (req, res) => {
            const u = new URL(req.url, "no1d://app");
            if (req.headers["x-swap-token"] !== TOKEN) {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "unauthorized" }));
              return;
            }
            if (u.pathname === "/api/program" && u.searchParams.get("want") === "mainnet-fee") {
              program.wantMainnetFee();
              wantCalls.push({ url: req.url });
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          },
          stop: async () => {},
        };
      },
    },
  };
  const shell = createShell({
    electron: e.electron,
    argv: ["No1d Swap.exe"],
    version: "0.5.0",
    proc: e.proc,
    modules,
    deps: {
      fs: fsx,
      homedir: path.join(e.root, "home"),
      now: () => NOW,
      post: async (url, body) => {
        polledUrls.push(url);
        if (url === NOID) {
          if (body.method === "paranoid_blockCount") return { jsonrpc: "2.0", id: 1, result: 300000 };
          return { jsonrpc: "2.0", id: 1, result: { height: body.params[0], hash: CHECKPOINT.hash, timestamp: NOW_S - 20 } };
        }
        const cid = url === BASE_RPC ? "0x2105" : url === L1_RPC ? "0x1" : "0xaa36a7";
        if (body.method === "eth_chainId") return { jsonrpc: "2.0", id: 1, result: cid };
        return { jsonrpc: "2.0", id: 1, result: { number: "0x10", baseFeePerGas: "0x32", timestamp: "0x" + (NOW_S - 5).toString(16) } };
      },
    },
  });
  try {
    const r = await shell.start();
    assert.equal(r.state, "running");
    await tick();
    await tick();
    const ses = e.electron.session.fromPartition(MAIN_PARTITION);
    const adapter = ses.protocol.handlers.no1d;
    assert.equal(typeof adapter, "function");

    // Idle startup with no runs: none of L1, Base, or Polygon was contacted
    assert.equal(polledUrls.includes(L1_RPC), false);
    assert.equal(polledUrls.includes(BASE_RPC), false);
    assert.equal(polledUrls.includes(POLY_RPC), false);

    // 1. Unauthorized request must NOT wake nodeCheck
    const unauth = await adapter(new Request("no1d://app/api/program?want=mainnet-fee&profile=base", { method: "GET" }));
    assert.equal(unauth.status, 401);
    assert.equal(wantCalls.length, 0);
    await tick();
    assert.equal(polledUrls.includes(BASE_RPC), false);

    // 2. Authorized ?want=mainnet-fee&profile=base wakes ONLY Base (never L1 or Polygon)
    const resBase = await adapter(
      new Request("no1d://app/api/program?want=mainnet-fee&profile=base", {
        method: "GET",
        headers: { "x-swap-token": TOKEN },
      }),
    );
    assert.equal(resBase.status, 200);
    assert.equal(wantCalls.length, 1);
    await tick();
    await tick();
    assert.equal(polledUrls.includes(BASE_RPC), true, "Base RPC polled after ?want=mainnet-fee&profile=base");
    assert.equal(polledUrls.includes(L1_RPC), false, "Ethereum L1 RPC must NOT be polled for ?profile=base");
    assert.equal(polledUrls.includes(POLY_RPC), false, "Polygon RPC must NOT be polled for ?profile=base");
  } finally {
    e.cleanup();
  }
});

// ---------------------------------------------------------------- T12: V5 Phase A multi-checkpoint list & fork-readiness

test("T12: CHECKPOINTS is a frozen list with CHECKPOINT === CHECKPOINTS[0] for backwards compatibility", () => {
  assert.ok(Array.isArray(CHECKPOINTS));
  assert.ok(Object.isFrozen(CHECKPOINTS));
  assert.ok(CHECKPOINTS.length >= 1);
  assert.strictEqual(CHECKPOINT, CHECKPOINTS[0]);
  for (const cp of CHECKPOINTS) {
    assert.ok(Object.isFrozen(cp));
    assert.ok(Number.isSafeInteger(cp.height) && cp.height >= 0);
    assert.match(cp.hash, /^[0-9a-f]{64}$/);
  }
});

test("T12: multi-checkpoint list (local single-node): passes when all <= tip match, skips future checkpoints > tip, fails closed on mismatch or missing header", async () => {
  const CP1 = { height: 279370, hash: "11".repeat(32) };
  const CP2 = { height: 500000, hash: "22".repeat(32) };
  const CP_FUTURE = { height: 700000, hash: "33".repeat(32) };
  const makeHeader = (overrides = {}) => (p) => {
    if (p[0] in overrides) return overrides[p[0]];
    if (p[0] === CP1.height) return { height: p[0], hash: CP1.hash, timestamp: NOW_S - 20 };
    if (p[0] === CP2.height) return { height: p[0], hash: CP2.hash, timestamp: NOW_S - 20 };
    return { height: p[0], hash: "cd".repeat(32), timestamp: NOW_S - 20 };
  };

  // 1. All checkpoints <= tip pass
  const logAll = [];
  const sAll = await createNodeCheck({
    post: fakePost({ [NOID]: { paranoid_blockCount: 500010, paranoid_getBlockHeader: makeHeader() }, [ETH1]: goodEth() }, logAll),
    now: () => NOW,
    settings: baseSettings,
    checkpoints: [CP1, CP2],
    autoStart: false,
  }).checkOnce();
  assert.equal(sAll.noid.state, "ok");
  assert.equal(sAll.noid.chain_checked, true);
  assert.equal(sAll.noid.tip, 500010);
  const queriedHeightsAll = logAll.filter((l) => l.url === NOID && l.method === "paranoid_getBlockHeader").map((l) => l.params[0]);
  assert.ok(queriedHeightsAll.includes(CP1.height));
  assert.ok(queriedHeightsAll.includes(CP2.height));

  // 2. Future post-fork checkpoint (> tip) is skipped cleanly without querying its height
  const logSkip = [];
  const sSkip = await createNodeCheck({
    post: fakePost({ [NOID]: { paranoid_blockCount: 500010, paranoid_getBlockHeader: makeHeader() }, [ETH1]: goodEth() }, logSkip),
    now: () => NOW,
    settings: baseSettings,
    checkpoints: [CP1, CP2, CP_FUTURE],
    autoStart: false,
  }).checkOnce();
  assert.equal(sSkip.noid.state, "ok");
  assert.equal(sSkip.noid.chain_checked, true);
  const queriedHeightsSkip = logSkip.filter((l) => l.url === NOID && l.method === "paranoid_getBlockHeader").map((l) => l.params[0]);
  assert.equal(queriedHeightsSkip.includes(CP_FUTURE.height), false, "checkpoint above tip must be skipped");

  // 3. Post-H checkpoint at/below tip with wrong hash fails closed (wrong_chain)
  for (const tip of [CP2.height, CP2.height + 5]) {
    const sWrong = await createNodeCheck({
      post: fakePost({
        [NOID]: { paranoid_blockCount: tip, paranoid_getBlockHeader: makeHeader({ [CP2.height]: { height: CP2.height, hash: "ff".repeat(32), timestamp: NOW_S - 20 } }) },
        [ETH1]: goodEth(),
      }),
      now: () => NOW,
      settings: baseSettings,
      checkpoints: [CP1, CP2],
      autoStart: false,
    }).checkOnce();
    assert.equal(sWrong.noid.state, "wrong_chain", `wrong post-H hash at tip=${tip} must fail closed`);
    assert.equal(sWrong.noid.chain_checked, false);
  }

  // 4. Missing or malformed header for a checkpoint <= tip fails closed (error)
  const sMissing = await createNodeCheck({
    post: fakePost({
      [NOID]: { paranoid_blockCount: CP2.height + 5, paranoid_getBlockHeader: makeHeader({ [CP2.height]: null }) },
      [ETH1]: goodEth(),
    }),
    now: () => NOW,
    settings: baseSettings,
    checkpoints: [CP1, CP2],
    autoStart: false,
  }).checkOnce();
  assert.equal(sMissing.noid.state, "error");
  assert.equal(sMissing.noid.chain_checked, false);
});

test("T12: multi-checkpoint list (dual-RPC remote mode): future checkpoint skipped, wrong post-H hash fails closed, stalled node at H-1 triggers skew refusal, split hash triggers disagree", async () => {
  const R1 = "https://noid-v5-a.example.com/rpc";
  const R2 = "https://noid-v5-b.example.org/rpc";
  const H = 500000;
  const CP1 = { height: 279370, hash: CHECKPOINT.hash };
  const CP2 = { height: H, hash: "22".repeat(32) };
  const CP_FUTURE = { height: 700000, hash: "33".repeat(32) };
  const remoteSettings = () => ({
    noid_rpc: NOID,
    noid_mode: "remote",
    noid_remote_rpc: R1,
    noid_remote_rpc2: R2,
    noid_remote_ack: true,
    eth: {},
  });
  const hashOf = (height) => height.toString(16).padStart(64, "0");
  const mkRemote = ({ tip = H + 5, hashes = {}, synced = true } = {}) => ({
    paranoid_getNodeStatus: { synced },
    paranoid_blockCount: tip,
    paranoid_getBlockHeader: (p) => {
      if (p[0] in hashes) return hashes[p[0]];
      const hash = p[0] === CP1.height ? CP1.hash : p[0] === CP2.height ? CP2.hash : hashOf(p[0]);
      return { height: p[0], hash, timestamp: NOW_S - 15 };
    },
  });

  // 1. Both nodes past H with matching CP1 & CP2 and future CP_FUTURE skipped -> ok
  const logOk = [];
  const sOk = await createNodeCheck({
    post: fakePost({ [R1]: mkRemote({ tip: H + 5 }), [R2]: mkRemote({ tip: H + 5 }) }, logOk),
    now: () => NOW,
    settings: remoteSettings,
    checkpoints: [CP1, CP2, CP_FUTURE],
    autoStart: false,
  }).checkOnce();
  assert.equal(sOk.noid.state, "ok");
  assert.equal(sOk.noid.chain_checked, true);
  assert.equal(sOk.noid.remote.agreement, "agree");
  assert.equal(logOk.some((l) => l.method === "paranoid_getBlockHeader" && l.params[0] === CP_FUTURE.height), false);

  // 2. Post-H checkpoint at/below tip with wrong hash on node 2 fails closed (wrong_chain)
  const sWrong = await createNodeCheck({
    post: fakePost({
      [R1]: mkRemote({ tip: H + 1 }),
      [R2]: mkRemote({ tip: H + 1, hashes: { [H]: { height: H, hash: "ee".repeat(32), timestamp: NOW_S - 15 } } }),
    }),
    now: () => NOW,
    settings: remoteSettings,
    checkpoints: [CP1, CP2],
    autoStart: false,
  }).checkOnce();
  assert.equal(sWrong.noid.state, "wrong_chain");
  assert.equal(sWrong.noid.chain_checked, false);
  assert.deepEqual(sWrong.noid.remote.nodes, [{ state: "ok" }, { state: "wrong_chain" }]);

  // 3. Dual-RPC where one node is stalled at H-1 while the other advances past H+1 (skew = 3 > NOID_SKEW_MAX) -> skew refusal (disagree)
  const sStalled = await createNodeCheck({
    post: fakePost({
      [R1]: mkRemote({ tip: H - 1 }),
      [R2]: mkRemote({ tip: H + 2 }),
    }),
    now: () => NOW,
    settings: remoteSettings,
    checkpoints: [CP1, CP2],
    autoStart: false,
  }).checkOnce();
  assert.equal(sStalled.noid.state, "disagree");
  assert.equal(sStalled.noid.remote.agreement, "disagree");
  assert.equal(sStalled.noid.remote.skew, 3);
  assert.equal(sStalled.noid.tip, null);

  // 4. Different hash at same height H -> disagreement refusal (disagree)
  const sFork = await createNodeCheck({
    post: fakePost({
      [R1]: mkRemote({ tip: H, hashes: { [H]: { height: H, hash: "aa".repeat(32), timestamp: NOW_S - 15 } } }),
      [R2]: mkRemote({ tip: H, hashes: { [H]: { height: H, hash: "bb".repeat(32), timestamp: NOW_S - 15 } } }),
    }),
    now: () => NOW,
    settings: remoteSettings,
    checkpoints: [CP1],
    autoStart: false,
  }).checkOnce();
  assert.equal(sFork.noid.state, "disagree");
  assert.equal(sFork.noid.remote.agreement, "disagree");
  assert.equal(sFork.noid.remote.skew, 0);
});

// ---------------------------------------------------------------- M5-backend: On-demand bounded-timeout checkHealth() + SSRF-safe relay probe

test("M5-backend: probeRelays enforces strict wss:// + public DNS SSRF guard and bounded timeouts", async () => {
  const dialed = [];
  const lookupPublic = async () => [{ address: "93.184.216.34", family: 4 }];
  const lookupPrivate = async (host) => {
    if (host.startsWith("rebind")) return [{ address: "127.0.0.1", family: 4 }];
    if (host.startsWith("rfc1918")) return [{ address: "10.20.30.40", family: 4 }];
    if (host.startsWith("linklocal")) return [{ address: "169.254.169.254", family: 4 }];
    if (host.startsWith("v6loop")) return [{ address: "::1", family: 6 }];
    if (host.startsWith("v6ula")) return [{ address: "fd12:3456::1", family: 6 }];
    return [{ address: "93.184.216.34", family: 4 }];
  };

  assert.equal((await isPublicRelayHost("wss://relay.example.com", { lookup: lookupPublic })).ok, true);
  assert.equal((await isPublicRelayHost("ws://relay.example.com", { lookup: lookupPublic })).ok, false);
  assert.equal((await isPublicRelayHost("wss://127.0.0.1:8080", { lookup: lookupPublic })).ok, false);
  assert.equal((await isPublicRelayHost("wss://rebind.example.com", { lookup: lookupPrivate })).ok, false);

  // Empty list -> off
  assert.deepEqual(
    await probeRelays([], { now: () => NOW }),
    { state: "off", reachable: 0, total: 0, checked_at: NOW },
  );

  // Unsafe schemes, literal IPs, userinfo, and DNS-rebinding private IPs must NEVER dial probeRelay
  const relaysMixed = [
    "ws://insecure.example.com",
    "http://127.0.0.1:8080",
    "wss://127.0.0.1",
    "wss://[::1]",
    "wss://localhost",
    "wss://user:pw@relay.example.com",
    "wss://rebind.example.com",
    "wss://rfc1918.example.com",
    "wss://linklocal.example.com",
    "wss://v6loop.example.com",
    "wss://v6ula.example.com",
    "wss://good-one.example.com",
    "wss://down-two.example.org",
  ];
  const resMixed = await probeRelays(relaysMixed, {
    timeoutMs: 80,
    now: () => NOW,
    lookup: lookupPrivate,
    probeRelay: async (url) => {
      dialed.push(url);
      return url === "wss://good-one.example.com";
    },
  });
  assert.deepEqual(dialed, ["wss://good-one.example.com", "wss://down-two.example.org"]);
  assert.deepEqual(resMixed, { state: "warn", reachable: 1, total: relaysMixed.length, checked_at: NOW });

  // All reachable -> ok; all unreachable -> error; hanging relay times out cleanly within timeoutMs
  const t0 = Date.now();
  const resHang = await probeRelays(["wss://hang.example.com"], {
    timeoutMs: 40,
    now: () => NOW,
    lookup: lookupPublic,
    probeRelay: () => new Promise(() => {}),
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `hanging relay probe must fail fast (${elapsed} ms)`);
  assert.deepEqual(resHang, { state: "error", reachable: 0, total: 1, checked_at: NOW });
});

test("M5-backend: checkHealth() only runs on explicit call, bounds dead RPCs & relays in <=timeoutMs, and leaks zero URLs/errors", async () => {
  const dialedRelays = [];
  const rpcTimeoutsSeen = [];
  let postCallCount = 0;

  // autoStart: true must NEVER call probeRelay on boot or background ticks
  const bootCheck = createNodeCheck({
    post: async (_url, body, opts) => {
      postCallCount += 1;
      rpcTimeoutsSeen.push(opts && opts.timeoutMs);
      if (body.method === "paranoid_blockCount") return { jsonrpc: "2.0", id: 1, result: 300000 };
      if (body.method === "paranoid_getBlockHeader") return { jsonrpc: "2.0", id: 1, result: { height: body.params[0], hash: CHECKPOINT.hash, timestamp: NOW_S - 10 } };
      if (body.method === "eth_chainId") return { jsonrpc: "2.0", id: 1, result: "0xaa36a7" };
      return { jsonrpc: "2.0", id: 1, result: { number: "0x10", baseFeePerGas: "0x64", timestamp: "0x" + (NOW_S - 5).toString(16) } };
    },
    now: () => NOW,
    settings: baseSettings,
    autoStart: true,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    probeRelay: async (url) => {
      dialedRelays.push(url);
      return true;
    },
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(postCallCount > 0, "boot checkOnce ran");
  assert.equal(dialedRelays.length, 0, "zero unsolicited relay probes at boot");

  const healthOk = await bootCheck.checkHealth({
    timeoutMs: 250,
    relays: ["wss://relay-a.example.com", "wss://relay-b.example.org"],
  });
  assert.equal(healthOk.checked_at, NOW);
  assert.equal(healthOk.noid.state, "ok");
  assert.equal(healthOk.eth.state, "ok");
  assert.equal(healthOk.solana.state, "off");
  assert.deepEqual(healthOk.relays, { state: "ok", reachable: 2, total: 2, checked_at: NOW });
  assert.deepEqual(dialedRelays, ["wss://relay-a.example.com", "wss://relay-b.example.org"]);
  assert.ok(rpcTimeoutsSeen.includes(250), "timeoutMs forwarded cleanly to post(url, body, { timeoutMs })");
  const serializedOk = JSON.stringify(healthOk);
  for (const leak of ["relay-a", "relay-b", "example.invalid", "secret-api-key", "127.0.0.1"]) {
    assert.ok(!serializedOk.includes(leak), `checkHealth result must never leak ${leak}`);
  }

  // Hanging RPCs + hanging relays fail fast within bounded timeoutMs without hanging
  const hangCheck = createNodeCheck({
    post: () => new Promise(() => {}),
    now: () => NOW,
    settings: baseSettings,
    autoStart: false,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    probeRelay: () => new Promise(() => {}),
  });
  const tStart = Date.now();
  const healthTimeout = await hangCheck.checkHealth({
    timeoutMs: 40,
    relays: ["wss://relay-hang.example.com"],
  });
  const dt = Date.now() - tStart;
  assert.ok(dt < 500, `checkHealth must fail fast when RPCs and relays hang (${dt} ms)`);
  assert.equal(healthTimeout.noid.state, "error");
  assert.equal(healthTimeout.eth.state, "unreachable");
  assert.deepEqual(healthTimeout.relays, { state: "error", reachable: 0, total: 1, checked_at: NOW });
});

test("M1 & M5-backend shell.js wiring: exposes programNodeCheck.checkHealth and maker recovery dialogs", async () => {
  const programPath = require.resolve("../lib/program");
  const shellPath = require.resolve("../lib/shell");
  const origProgramExports = require(programPath);
  const savedShellModule = require.cache[shellPath];
  let capturedProgramOpts = null;
  require.cache[programPath].exports = {
    ...origProgramExports,
    createProgram: (opts) => {
      capturedProgramOpts = opts;
      return origProgramExports.createProgram(opts);
    },
  };
  delete require.cache[shellPath];
  const { createShell } = require("../lib/shell");
  const { makeEnv, tick } = require("./shell-fixture");
  let capturedMakerDeps = null;
  const e = makeEnv({ electron: { messageBoxAnswers: [0, 1, 2] } });
  const modules = {
    ...e.modules,
    makercontrol: {
      createMakerControl(makerDeps) {
        capturedMakerDeps = makerDeps;
        return { attachPower() {}, checkUnsafe() {}, resumeOnLaunch() {}, stop: async () => {} };
      },
    },
    server: {
      startProgramServer: async () => {
        return { scheme: "no1d", token: "tok", mark: () => {}, maxBody: 1024, handler: () => {}, stop: async () => {} };
      },
    },
  };
  const fsx = {
    ...fs,
    existsSync: (p) => (/curl(.exe)?$/.test(String(p)) ? true : fs.existsSync(p)),
  };
  const customHome = path.join(e.root, "custom-home");
  const shell = createShell({
    electron: e.electron,
    argv: ["No1d Swap.exe"],
    version: "0.8.1",
    proc: e.proc,
    modules,
    deps: {
      fs: fsx,
      homedir: customHome,
      now: () => NOW,
      post: async (url, body) => {
        if (url === NOID) {
          if (body.method === "paranoid_blockCount") return { jsonrpc: "2.0", id: 1, result: 300000 };
          return { jsonrpc: "2.0", id: 1, result: { height: body.params[0], hash: CHECKPOINT.hash, timestamp: NOW_S - 10 } };
        }
        return { jsonrpc: "2.0", id: 1, result: "0xaa36a7" };
      },
    },
  });
  try {
    const started = await shell.start();
    assert.equal(started.state, "running");
    await tick();
    assert.ok(capturedMakerDeps);
    assert.equal(capturedMakerDeps.noidDataDir(), path.join(customHome, ".parano1d", "data"));
    assert.equal(typeof capturedMakerDeps.askColdKeyConfirm, "function");
    assert.equal(typeof capturedMakerDeps.askColdRecoverySecret, "function");
    assert.equal(typeof capturedMakerDeps.chooseRecoveryMethod, "function");
    assert.equal(await capturedMakerDeps.chooseRecoveryMethod(), "file");
    assert.equal(await capturedMakerDeps.chooseRecoveryMethod(), "cold-key");
    assert.equal(await capturedMakerDeps.chooseRecoveryMethod(), "cancel");
    assert.ok(capturedProgramOpts && capturedProgramOpts.nodeCheck && typeof capturedProgramOpts.nodeCheck.checkHealth === "function");
    const h = await capturedProgramOpts.nodeCheck.checkHealth({ timeoutMs: 100, relays: [] });
    assert.equal(h.relays.state, "off");
  } finally {
    require.cache[programPath].exports = origProgramExports;
    if (savedShellModule) require.cache[shellPath] = savedShellModule;
    else delete require.cache[shellPath];
    e.cleanup();
  }
});

test("audit M5: checkHealth does NOT clobber healthy shared background status on short timeout", async () => {
  let hangMode = false;
  const nc = createNodeCheck({
    settings: baseSettings,
    autoStart: false,
    now: () => NOW,
    post: async (url, body) => {
      if (hangMode) return new Promise(() => {});
      if (body.method === "paranoid_blockCount") return { jsonrpc: "2.0", id: 1, result: 300000 };
      if (body.method === "paranoid_getBlockHeader") return { jsonrpc: "2.0", id: 1, result: { height: body.params[0], hash: CHECKPOINT.hash, timestamp: NOW_S - 10 } };
      if (body.method === "eth_chainId") return { jsonrpc: "2.0", id: 1, result: "0xaa36a7" };
      return { jsonrpc: "2.0", id: 1, result: { number: "0x10", timestamp: "0x" + (NOW_S - 5).toString(16), baseFeePerGas: "0x3b9aca00" } };
    },
  });

  // First background check establishes healthy shared status with tip 300000
  await nc.checkOnce();
  const before = nc.status();
  assert.equal(before.noid.state, "ok");
  assert.equal(before.noid.tip, 300000);
  assert.equal(before.eth.state, "ok");

  // Now simulate hanging RPCs during an explicit short-timeout checkHealth()
  hangMode = true;
  const health = await nc.checkHealth({ timeoutMs: 30, relays: [] });
  assert.equal(health.noid.state, "error");
  assert.equal(health.noid.tip, null);

  // Shared background status MUST remain completely untouched
  const after = nc.status();
  assert.equal(after.noid.state, "ok");
  assert.equal(after.noid.tip, 300000);
  assert.equal(after.eth.state, "ok");
  assert.deepEqual(after, before);
});
