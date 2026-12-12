"use strict";
/*
 * v0.8.0 in-app taker, real-binary end to end. The REAL maker engine (MakerExecutor + createCliAdapters: real swap-cli, real live.js, a real
 * vault on the loopback Parano1d mock) publishes an offer over in-process relays; the program server (startProgramServer, the REAL steps of
 * lib/steps, the real SwapSet) takes it through its own routes: real wallet setup, real Bob signatures (steps/takersign.js), real join
 * (steps/join.js) in a SwapSet Bob folder, real NOID funding by the engine, Bob's real ETH lock by the swap's own autopilot, the engine's real
 * reveal and Bob's real NOID claim. Ethereum is a real Hardhat node at the network's own chain id with the pinned contract's code placed at
 * the pinned address (hardhat_setCode of the HTLCPoseidonV2 artifact). Every endpoint is 127.0.0.1; the relays are in-process.
 *
 * Restarts are in-process (the program server is stopped and started again on the same folders; a SIGKILL is not staged: the files are what
 * such a crash leaves).
 *
 * Needs: `cargo build --offline` of swap-cli, eth/node_modules (Hardhat) and the compiled eth artifacts. POSIX only (0600/0700 folders).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const N = require("../lib/board/note");
const { MakerExecutor, createCliAdapters } = require("../lib/maker-executor");
const { RelayPool } = require("../lib/board/relay");
const programsettings = require("../lib/programsettings");
const takerOrigin = require("../lib/board/taker-origin");
const { noidAddress } = require("./steps-fixtures/settings");
const { MockParano1d } = require("./helpers/mock-parano1d");
const { newFundedKey } = require("./helpers/hardhat-node");
const { FakeNetwork } = require("./board-fake-relay");
const { makeEnv, until } = require("./program-harness");
const K = require("./taker-v2-kit");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const ETH_DIR = path.join(REPO_ROOT, "eth");
const HARDHAT_CLI = path.join(ETH_DIR, "node_modules/hardhat/internal/cli/cli.js");
const SWAP_CLI_BIN = process.env.SWAP_CLI_BIN || path.join(process.env.CARGO_TARGET_DIR || path.join(REPO_ROOT, "swap-cli/target"), "debug", process.platform === "win32" ? "swap-cli.exe" : "swap-cli");
const ETH_LIVE_SCRIPT = path.join(ETH_DIR, "scripts/live.js");
const MAKER_PASS = "taker-e2e-maker-passphrase-00";
const START_HEIGHT = 300_000;
const BASE_TIP = 300_100;
// About 15 minutes of real binaries and Hardhat nodes, and timing-sensitive under a loaded machine: run on its own, on request
//   NOID_E2E_REAL=1 node --test ui/app/test/taker-v2-real-e2e.test.js
const SKIP =
  process.env.NOID_E2E_REAL !== "1"
    ? "real-binary E2E: opt-in with NOID_E2E_REAL=1 (run this file alone)"
    : process.platform === "win32"
      ? "POSIX only (0600/0700 folders)"
      : !fs.existsSync(SWAP_CLI_BIN)
        ? "build swap-cli first (cargo build --offline)"
        : false;
const HTLC_V2 = () => JSON.parse(fs.readFileSync(path.join(ETH_DIR, "artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json"), "utf8"));
/** The program's own pins (lib/swapform.js PINNED_CONTRACT) per chain id this suite runs. */
const PINS = Object.freeze({
  11155111: { chain: "eth", profile: "sepolia", network: "sepolia", pin: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF" },
  1: { chain: "eth", profile: "production", network: "mainnet", pin: "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70" },
  8453: { chain: "base", profile: "base", network: "mainnet", pin: "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733", gas: true },
  42161: { chain: "arbitrum", profile: "arbitrum", network: "mainnet", pin: "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733", gas: true },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}
async function rpc(url, method, params = []) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** A second loopback URL for the same node (mainnet run.json needs two Ethereum URLs): a plain HTTP forwarder on its own port. */
async function startForwarder(targetUrl) {
  const http = require("node:http");
  const target = new URL(targetUrl);
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const up = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { "content-type": "application/json", "content-length": body.length } }, (r) => {
        res.writeHead(r.statusCode, { "content-type": "application/json" });
        r.pipe(res);
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      up.end(body);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => {
    srv.close(() => r());
    srv.closeAllConnections(); // keep-alive sockets would hold close() open
  }) };
}

/** A Hardhat node at `chainId` (a scratch config in a temp folder; Hardhat itself runs from eth/), with the pinned contract's code at the pin. */
async function startChain(chainId, dir) {
  const cfg = path.join(dir, `hardhat.${chainId}.config.js`);
  // an L2's base fee is near 0.01 gwei (Hardhat starts at 1 gwei; the program's L2 tip is 0.01 gwei and live.js wants a tip of at least base/10)
  const baseFee = PINS[chainId].gas ? ", initialBaseFeePerGas: 10000000" : "";
  fs.writeFileSync(cfg, `module.exports = { networks: { hardhat: { chainId: ${chainId}${baseFee} } }, solidity: "0.8.24" };\n`);
  const port = await freePort();
  const child = cp.spawn(process.execPath, [HARDHAT_CLI, "node", "--hostname", "127.0.0.1", "--port", String(port), "--config", cfg], {
    cwd: ETH_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      await rpc(url, "eth_chainId");
      break;
    } catch {
      if (child.exitCode !== null) throw new Error(`hardhat node exited early: ${log.slice(-500)}`);
      if (Date.now() > deadline) throw new Error("hardhat node did not start in time");
      await sleep(250);
    }
  }
  const pin = PINS[chainId].pin;
  await rpc(url, "hardhat_setCode", [pin, HTLC_V2().deployedBytecode]);
  // the L2 fee read-outs live.js makes on these chains, as constant stand-ins (Hardhat has neither):
  //  Base: OP Stack GasPriceOracle.getL1Fee(bytes) -> 100 wei;  Arbitrum: NodeInterface.gasEstimateL1Component(...) -> (1000 gas, 1 gwei, 1 gwei)
  if (chainId === 8453) await rpc(url, "hardhat_setCode", ["0x420000000000000000000000000000000000000F", "0x606460005260206000f3"]);
  if (chainId === 42161) await rpc(url, "hardhat_setCode", ["0x00000000000000000000000000000000000000C8", "0x6103e8600052633b9aca00602052633b9aca0060405260606000f3"]);
  return {
    url,
    pin,
    rpc: (m, p) => rpc(url, m, p),
    fund: (address, hex = "0x56BC75E2D63100000") => rpc(url, "hardhat_setBalance", [address, hex]),
    async stop() {
      child.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(r, 3000);
        child.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    },
  };
}

function runChecked(args, env = {}) {
  const res = cp.spawnSync(SWAP_CLI_BIN, args, { encoding: "utf8", timeout: 300_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env } });
  if (res.status !== 0) throw new Error(`swap-cli ${args.slice(0, 3).join(" ")} exited ${res.status}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

/** The maker's real vault shard and its 50 NOID coin on the mock chain (as maker-executor-wave4-e2e.test.js builds it). */
function makerVault(dir, mock) {
  const spendWallet = path.join(dir, "maker.spend.wallet.json");
  const recoveryWallet = path.join(dir, "maker.recovery.wallet.json");
  const recoveryNoid = JSON.parse(runChecked(["wallet", "new", "--out", recoveryWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: MAKER_PASS })).address;
  runChecked(["wallet", "new", "--out", spendWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: MAKER_PASS });
  const vaultPath = path.join(dir, "maker.mm-vault.json");
  runChecked(
    ["mm-vault", "create", "--out", vaultPath, "--vault-id", "taker-e2e", "--spending-wallet", spendWallet, "--recovery-key", recoveryNoid, "--start-height", String(START_HEIGHT), "--period-blocks", "1000", "--budget-micronoid", "30000000", "--max-payout-micronoid", "15000000", "--max-fee-micronoid", "50000", "--min-retained-micronoid", "1000000", "--recover-at", String(START_HEIGHT + 5000), "--json"],
    { SWAP_PASSPHRASE: MAKER_PASS },
  );
  const doc = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
  mock.registerVault(vaultPath);
  mock.setSlot(doc.current_opening_hex, doc.current_root_address, 42, 50_000_000, 7001);
  return { vaultPath, spendWallet, recoveryNoid };
}

/**
 * The whole world for one chain id: the mock Parano1d, the chain, the relays, the maker engine, and the program (its server started by `W.startProgram()`).
 */
async function world(t, chainId) {
  const spec = PINS[chainId];
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "no1d-taker-e2e-")));
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const chain = await startChain(chainId, dir);
  const relays = new FakeNetwork();
  for (const u of K.URLS) relays.add(u);
  const W = { dir, mock, chain, relays, spec, chainId, pools: [], stopped: false };
  // each step is bounded: a test that timed out mid-call must not leave the file hanging on its cleanup
  const bounded = (label, fn) =>
    Promise.race([Promise.resolve().then(fn), sleep(15_000).then(() => t.diagnostic(`cleanup: ${label} did not finish in 15 s`))]).catch((e) => t.diagnostic(`cleanup: ${label}: ${e.message}`));
  t.after(async () => {
    if (W.exec) await bounded("engine stop", () => W.exec.stop());
    for (const p of W.pools) p.stop();
    if (W.env) await bounded("program stop", () => W.env.cleanup());
    if (W.eth2) await bounded("second node stop", () => W.eth2.stop());
    await bounded("chain stop", () => chain.stop());
    await bounded("mock stop", () => mock.stop());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---- the maker engine
  const aliceKey = path.join(dir, "maker.eth.key");
  const aliceEth = await newFundedKey(chain, aliceKey);
  const vault = makerVault(dir, mock);
  const pool = new RelayPool({ urls: K.URLS, WebSocket: relays.WebSocket, fetchInfo: null });
  pool.on("error", () => {});
  pool.start();
  await pool.ready(2);
  W.pools.push(pool);
  W.published = [];
  const relay = {
    subscribe: (...a) => pool.subscribe(...a),
    on: (...a) => pool.on(...a),
    off: (...a) => pool.off(...a),
    relays: pool.relays,
    openCount: () => pool.openCount(),
    publish: (ev, ...a) => {
      W.published.push(ev);
      return pool.publish(ev, ...a);
    },
  };
  const adapters = createCliAdapters({
    live: true,
    swapCliBin: SWAP_CLI_BIN,
    ethLiveScript: ETH_LIVE_SCRIPT,
    vaultPath: vault.vaultPath,
    spendingWallet: vault.spendWallet,
    noidRpc: mock.url,
    singleNodeOk: true,
    allowPlainHttp: true,
    transport: "tcp",
    ethRpc: chain.url,
    ethKeyFile: aliceKey,
    ethMarginS: 300,
    addresses: { makerNoid: vault.recoveryNoid, quoteAddresses: { [spec.chain]: aliceEth } },
    env: { SWAP_PASSPHRASE: MAKER_PASS },
    timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
  });
  W.quote = { ...(spec.gas ? { gas_reserved_wei: "20000000000000" } : {}), quote_id: `${spec.chain}-sell-t0-e2e${chainId}`.slice(0, 32), side: "sell-noid", chain: spec.chain, network: spec.network, asset: "ETH", noid_micro: "5000000", quote_units: "500000000000000", tier_index: 0, tier_usd_cents: 500, eff_price_e8: 5_000_000, expires_at: nowS() + 3600 };
  W.makerSk = N.generateSecretKey();
  W.execOpts = {
    live: true,
    stateDir: path.join(dir, "maker-state"),
    sessionsDir: path.join(dir, "maker-sessions"),
    nostrSecret: W.makerSk,
    now: nowS,
    vaultPath: vault.vaultPath,
    addresses: { makerNoid: vault.recoveryNoid, quoteAddresses: { [spec.chain]: aliceEth } },
    limits: { maxSwapNoidMicro: "10000000", maxHourlyNoidOutflowMicro: "30000000", maxDailyNoidOutflowMicro: "60000000", maxConsecutiveErrors: 5 },
    readQuotes: () => ({ version: 1, mode: "live", simulated: false, generated_at: nowS(), halted: false, halt_reasons: [], quotes: [W.quote], withdraw_quote_ids: [] }),
    relay,
    adapters,
    allowProduction: spec.network === "mainnet",
  };
  W.exec = new MakerExecutor(W.execOpts);
  W.exec.on("error", () => {});
  await adapters.mmVaultSync();
  await W.exec.start(nowS());
  W.vault = vault;
  W.aliceEth = aliceEth;

  // ---- the program (Bob): real steps, real tools, every node on loopback
  const ps = programsettings.defaults();
  ps.bob_noid = noidAddress(0x88);
  ps.eth_payout = K.BOB_PAYOUT;
  ps.noid_rpc = mock.url;
  W.eth2 = spec.network === "mainnet" ? await startForwarder(chain.url) : null;
  // the profile under test reads the local chain; every other profile a closed loopback port (a stray read fails here, never reaches a public node)
  W.deadUrl = `http://127.0.0.1:${await freePort()}`;
  ps.eth = Object.fromEntries(Object.keys(ps.eth || {}).map((k) => [k, { rpc: W.deadUrl, rpc2: W.deadUrl }]));
  ps.eth[spec.profile] = { rpc: chain.url, rpc2: W.eth2 ? W.eth2.url : null };
  ps.board = { ...ps.board, relays: K.URLS };
  W.env = makeEnv({ settings: ps });
  W.env.program.tools = { swapCli: [SWAP_CLI_BIN], liveJs: [process.execPath, ETH_LIVE_SCRIPT], liveJsEnv: {}, ethDir: ETH_DIR, curl: "/usr/bin/curl" };
  W.env.node.eth.chain_id = chainId;
  W.sealer = K.makeSealer();
  W.startProgram = async () => {
    const r = await W.env.start({
      steps: undefined,
      orderbookLive: false,
      takerWebSocket: relays.WebSocket,
      takerFetchInfo: null,
      takerSealer: W.sealer,
      takerLimits: { readyPollS: 2, outcomePollS: 2, outboxRetryS: 2 },
      watchOpts: { intervalMs: 1500 },
    });
    W.srv = r.srv;
    W.api = r.api;
    return r;
  };
  W.stopProgram = async () => {
    const s = W.env.servers.pop();
    if (s) await s.stop();
  };
  return W;
}

/** Every URL the program and the engine were given is loopback (the suite never reaches a real network). */
function assertLoopbackOnly(W) {
  const s = W.env.program.settings();
  // every node URL the program may reach is on this machine (no public node is ever asked)
  const urls = [s.noid_rpc, s.noid_rpc2, ...Object.values(s.eth || {}).flatMap((e) => [e && e.rpc, e && e.rpc2])].filter((u) => typeof u === "string" && u);
  assert.ok(urls.includes(s.noid_rpc) && urls.includes(s.eth[W.spec.profile].rpc));
  for (const u of urls) assert.match(u, /^http:\/\/127\.0\.0\.1:\d+\/?$/, `loopback: ${u}`);
  for (const u of s.board.relays) assert.ok(K.URLS.includes(u), "in-process relays only");
}

/** One turn of both sides: the program's timer work, the taker, the engine's settlement tick. */
async function turn(W) {
  await W.chain.rpc("evm_mine", []); // a live chain keeps making blocks: its head never goes stale (F5 head lag)
  instrument(W);
  W.srv.swapSet.tick();
  W.srv.takerService.step();
  await W.exec.tickActiveSwaps(nowS());
}

const refOf = (ev) => ({ maker: ev.pubkey, d: ev.tags.find((x) => x[0] === "d")[1], event_id: ev.id });

const ALL_STATEMENTS = Object.fromEntries(Object.keys(require("../lib/autopilot").STATEMENTS).map((k) => [k, true]));
const invitation = require("../lib/invitation");

/** The engine publishes its offer; the book takes it in (as the order-book feed would); the program reviews and takes it through its own routes. */
async function takeTheOffer(W) {
  const pr = await W.exec.pollQuotes(nowS());
  assert.equal(pr.ok, true, JSON.stringify(pr));
  const offer = W.published.find((e) => e.kind !== N.KINDS.WRAP && e.tags.some((x) => x[0] === "d"));
  assert.ok(offer, "the engine published its offer");
  const ing = W.srv.orderbookRoutes.book.ingest(offer);
  assert.equal(ing.ok, true, JSON.stringify(ing));
  const rv = await W.api("POST", "/api/orderbook/v2/review", refOf(offer));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  const tk = await W.api("POST", "/api/orderbook/v2/take", { ...refOf(offer), terms_hash: rv.body.terms_hash });
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  W.takeId = tk.body.take.take_id;
  W.trail = [];
  return W.takeId;
}

const takeView = (W) => W.srv.takerService.manager().status(W.takeId);
const makerSwap = (W) => Object.values(W.exec.state.activeSwaps)[0] || null;

/** Turns until `pred()` is truthy (a value), else fails with what both sides were doing. */
async function drive(W, pred, label, ms = 240_000) {
  try {
    return await until(
      async () => {
        await turn(W);
        const v = takeView(W);
        const last = W.trail[W.trail.length - 1];
        const ms_ = makerSwap(W);
        const sw = v && v.run_id ? W.srv.swapSet.get(v.run_id) : null;
        const bobPhase = sw ? W.srv.swapSet.facts(sw).phase : null;
        const row = { take: v && v.phase, hv2: v && v.hv2_phase, bob: bobPhase, maker: ms_ && (ms_.terminal_phase || ms_.phase) };
        if (!last || JSON.stringify(last) !== JSON.stringify(row)) W.trail.push(row);
        return pred(v);
      },
      label,
      ms,
    );
  } catch (e) {
    const v = takeView(W);
    const rec = W.srv.takerService.manager().store.get(W.takeId);
    const ms_ = makerSwap(W);
    throw new Error(`${e.message}\nbob ${bobDiag(W, v)}\ntrail ${JSON.stringify(W.trail)}\ntake ${JSON.stringify(v)}\nstopped ${JSON.stringify(rec && rec.hv2 && rec.hv2.stopped)}\nmaker ${JSON.stringify(ms_ && { phase: ms_.phase, terminal: ms_.terminal_phase, funded: ms_.funded_txid, checked: ms_.handover_checked, attention: ms_.needs_operator_attention })} halted ${W.exec.state.halted}`);
  }
}

/** What Bob's swap was doing: its last tick, the autopilot's view, the audit log's tail. */
function bobDiag(W, v) {
  try {
    const sw = v && v.run_id ? W.srv.swapSet.get(v.run_id) : null;
    if (!sw) return "no folder";
    const read = (f, n) => {
      try {
        return fs.readFileSync(path.join(sw.dir, f), "utf8").slice(-n);
      } catch {
        return null;
      }
    };
    const run = sw.runner.readRunFn(sw.runner.cfg.runDirs, nowS());
    let ap = null;
    try {
      ap = sw.autopilot.view(run).bob;
    } catch (e) {
      ap = String(e.message);
    }
    let tick = null;
    try {
      const j = JSON.parse(read("last-tick-bob.json", 1 << 20));
      tick = { phase_before: j.phase_before, phase_after: j.phase_after, action: j.action, applied: j.applied, notes: j.notes, abort: j.abort, gates: j.gates, heights: j.heights || j.noid };
    } catch (e) {
      tick = String(e.message);
    }
    return JSON.stringify({ tick, autopilot: ap, firstSteps: sw.firstSteps.view(), watch: sw.executor.watchStatus(), fails: W.stepFails || [], audit: read("pub/ui-audit.jsonl", 2500) });
  } catch (e) {
    return `diag failed: ${e.message}`;
  }
}

/** Bob's part that is the owner's: fund the swap key's deposit address, save the backup, confirm the check line, approve the lock. */
async function ownerApproves(W, runId) {
  const sw = W.srv.swapSet.get(runId);
  const addr = invitation.readBobKeyAddress(sw.dir);
  assert.match(addr, /^0x[0-9a-fA-F]{40}$/);
  await W.chain.fund(addr, "0xDE0B6B3A7640000"); // 1 ETH to the swap key (the owner's deposit)
  const bk = await W.api("POST", "/api/backup/save", { swap: runId });
  assert.ok(bk.status === 200 || bk.status === 409, `backup: ${JSON.stringify(bk.body)}`);
  const cl = await drive(W, () => require("../lib/firststeps").readCheckLine(sw.dir), "the check line from the join", 60_000);
  const cf = await W.api("POST", "/api/checkline/confirm", { swap: runId, hex: cl.hex, matches: true });
  assert.equal(cf.status, 200, `check line: ${JSON.stringify(cf.body)}`);
  const ap = await W.api("POST", "/api/autopilot", { swap: runId, role: "bob", on: true, typed: "0.0005 ETH", statements: ALL_STATEMENTS });
  assert.equal(ap.status, 200, `approval: ${JSON.stringify(ap.body)}`);
  return addr;
}

/**
 * Counts every step the program runs in each swap folder (W.calls[id]; survives restarts: the hook is put on each folder's executor at every turn),
 * keeps the output of failed steps (W.stepFails), and learns Bob's NOID claim txid from the program's own claim dry run (the mock accepts that one plain
 * spend: its txid is body-derived).
 */
function instrument(W) {
  W.calls = W.calls || {};
  for (const sw of W.srv.swapSet.swaps.values()) {
    if (!sw.executor || sw.executor.__counted) continue;
    const run = sw.executor.run;
    sw.executor.run = async (entry, x) => {
      const id = String(entry && entry.id);
      W.calls[id] = (W.calls[id] || 0) + 1;
      const r = await run(entry, x);
      if (r && r.code !== 0) (W.stepFails = W.stepFails || []).push({ id, code: r.code, out: String(r.stdout).slice(-6000), err: String(r.stderr).slice(-3000) });
      if (/claim/.test(id) && !W.mock.plainTxid) {
        const m = /txid[^0-9a-f]{0,8}([0-9a-f]{64})/i.exec(String(r && r.stdout));
        if (m) W.mock.plainTxid = m[1];
      }
      return r;
    };
    sw.executor.__counted = true;
  }
}

test("TE1 (Sepolia chain id): the engine's own offer is taken through the program's routes; real wallet setup, signatures and join in a SwapSet Bob folder; the maker neither ticks nor funds before Bob's check", { skip: SKIP, timeout: 900_000 }, async (t) => {
  const W = await world(t, 11155111);
  await W.startProgram();
  assertLoopbackOnly(W);
  await takeTheOffer(W);
  const v = await drive(W, (x) => x && (x.end || x.hv2_phase === "await_ready") && x, "the take to wait for Bob's readiness");
  assert.equal(v.end, null, JSON.stringify(W.trail));
  const swap = W.srv.swapSet.get(v.run_id);
  assert.ok(fs.existsSync(path.join(swap.dir, "bob", "bob.swap.json")), "the real join made Bob's swap file");
  assert.equal(takerOrigin.readOrigin(swap.dir).take_id, W.takeId);
  for (let i = 0; i < 3; i++) await turn(W);
  const ms = makerSwap(W);
  assert.equal(ms.handover_checked, false);
  assert.equal(ms.funded_txid, null, "no funding before Bob's checked");
  assert.equal(ms.funding_intent_recorded, false);
  t.diagnostic(JSON.stringify(W.trail));
});

/** The engine funds after Bob's check: the funding is included and seen by Bob's engine, then 18+ blocks pass. */
async function fundAndFinal(W, runId) {
  await drive(W, () => makerSwap(W).funded_txid, "the engine's NOID funding");
  const ms = makerSwap(W);
  assert.equal(ms.handover_checked, true);
  W.mock.registerHtlc(JSON.parse(fs.readFileSync(ms.bundle_file, "utf8")));
  W.mock.includeVaultTx(W.vault.vaultPath);
  // finality is counted from first sight: Bob's engine sees the funding, then 18+ blocks pass
  await drive(W, () => W.srv.swapSet.facts(W.srv.swapSet.get(runId)).phase === "funded", "Bob's engine to see the funding");
  W.mock.tip += 20;
}

const auditLines = (W, runId) =>
  fs
    .readFileSync(path.join(W.srv.swapSet.get(runId).dir, "pub", "ui-audit.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const HOME_REFUSAL = /refusing: the home of the environment \(.*\) is not the home of this user account/;

for (const chainId of [11155111, 1, 8453, 42161]) {
  test(`TE2 (chain id ${chainId}): the owner funds and approves; the engine funds once after Bob's signed check; Bob's autopilot runs the real lock dry run (${chainId === 11155111 ? "Sepolia" : "--mainnet"}) against the pinned contract; the send stops at live.js's account-home rule with nothing sent`, { skip: SKIP, timeout: 900_000 }, async (t) => {
    const W = await world(t, chainId);
    await W.startProgram();
    assertLoopbackOnly(W);
    await takeTheOffer(W);
    const v0 = await drive(W, (x) => x && (x.end || x.hv2_phase === "await_ready") && x, "the take to wait for Bob's readiness");
    assert.equal(v0.end, null, JSON.stringify(W.trail));
    const runId = v0.run_id;
    await ownerApproves(W, runId);
    await fundAndFinal(W, runId);
    await drive(W, () => (W.stepFails || []).some((f) => f.id === "send-lock") || W.srv.swapSet.facts(W.srv.swapSet.get(runId)).in_contract === true, "Bob's lock", 300_000);
    const lines = auditLines(W, runId);
    assert.ok(lines.some((l) => l.action === "dry-lock" && l.phase === "end" && /^ok/.test(l.result)), "the real lock dry run passed");
    const send = (W.stepFails || []).find((f) => f.id === "send-lock");
    assert.ok(send, "the send was tried by the autopilot");
    assert.match(send.out, HOME_REFUSAL, "stopped by the account-home rule (live.js checks it before it signs or sends)");
    assert.equal(Number(await W.chain.rpc("eth_getTransactionCount", [invitation.readBobKeyAddress(W.srv.swapSet.get(runId).dir), "latest"])), 0, "Bob's swap key sent nothing");
    assert.equal(Object.keys(W.exec.state.fundedSwapIds).length, 1, "one funding");
    assert.equal(W.exec.state.halted, false);
  });
}

test("TE3 (Sepolia): restarts of the program after the take, after the join and after the funding, and of the engine after the join: one take, one folder, one join, one funding; at stake at every point", { skip: SKIP, timeout: 900_000 }, async (t) => {
  const W = await world(t, 11155111);
  await W.startProgram();
  await takeTheOffer(W);
  const restart = async (label) => {
    const before = takeView(W);
    await W.stopProgram();
    await W.startProgram();
    W.srv.takerService.step(); // the manager comes back from its record on the first step
    // the book refills from the relays in the app; here the engine's event is taken in again
    for (const ev of W.published.filter((e) => e.kind !== N.KINDS.WRAP && e.tags.some((x) => x[0] === "d"))) W.srv.orderbookRoutes.book.ingest(ev);
    const after = takeView(W);
    assert.equal(after.take_id, before.take_id, `${label}: the same take`);
    assert.equal(W.srv.takerService.manager().list().length, 1, `${label}: one take`);
    const folders = fs.readdirSync(W.env.runsDir).filter((n) => takerOrigin.readOrigin(path.join(W.env.runsDir, n)));
    assert.ok(folders.length <= 1, `${label}: at most one folder`);
    if (after.run_id) {
      const stake = W.srv.swapSet.atStake();
      assert.ok(stake.some((x) => (x.swap_id === after.run_id || x.swap_id === `${after.run_id}:take`) && x.active === true), `${label}: at stake at boot`);
    }
    t.diagnostic(`${label}: ${after.phase}/${after.hv2_phase}`);
  };
  // 1. after the take (before the join)
  await drive(W, (x) => x && (x.end || ["addresses_sent", "bundle_wait_tip", "bob_signing_addresses", "bob_setup"].includes(x.hv2_phase)) && x, "the take under way");
  await restart("after the take");
  // 2. after the join (the swap file exists, Bob not yet ready)
  const v = await drive(W, (x) => x && (x.end || x.hv2_phase === "await_ready") && x, "the join");
  assert.equal(v.end, null, JSON.stringify(W.trail));
  const runId = v.run_id;
  await restart("after the join");
  // the engine restarts too: its gate holds (no tick, no funding before Bob's check)
  await W.exec.stop();
  W.exec = new MakerExecutor(W.execOpts);
  W.exec.on("error", () => {});
  await W.exec.start(nowS());
  for (let i = 0; i < 2; i++) await turn(W);
  assert.equal(makerSwap(W).handover_checked, false);
  assert.equal(makerSwap(W).funded_txid, null);
  // 3. after the funding
  await ownerApproves(W, runId);
  await fundAndFinal(W, runId);
  await restart("after the funding");
  for (let i = 0; i < 3; i++) await turn(W);
  const sw = W.srv.swapSet.get(runId);
  assert.ok(W.srv.swapSet.atStake().some((x) => x.swap_id === runId && x.active === true), "the funded swap is at stake");
  assert.equal(W.calls.join, 1, "one join, across the restarts");
  assert.equal(W.calls["wallet-setup-bob"], 1, "one swap key");
  assert.equal(Object.keys(W.exec.state.fundedSwapIds).length, 1, "one funding");
  assert.equal(fs.readdirSync(W.env.runsDir).filter((n) => takerOrigin.readOrigin(path.join(W.env.runsDir, n))).length, 1, "one folder");
  assert.ok(["funded", "funding_final"].includes(W.srv.swapSet.facts(sw).phase), "the funded swap goes on after the restarts");
  assert.equal(W.exec.state.halted, false);
});

test("TE4 (Sepolia): the engine vanishes after Bob's check: nothing is funded; once the NOID chain passes Bob's lock-by, his swap aborts and the take ends aborted, off the at-stake list", { skip: SKIP, timeout: 900_000 }, async (t) => {
  const W = await world(t, 11155111);
  await W.startProgram();
  await takeTheOffer(W);
  const v = await drive(W, (x) => x && (x.end || x.hv2_phase === "await_ready") && x, "the join");
  const runId = v.run_id;
  await W.exec.stop(); // the maker is gone: no funding will come
  W.exec.tickActiveSwaps = async () => ({ ok: true, results: [] });
  await ownerApproves(W, runId);
  await drive(W, (x) => x && ["checked_sent", "watching"].includes(x.hv2_phase), "Bob's signed check sent");
  W.mock.tip += 120; // past Bob's last lock height with no funding
  const end = await drive(W, (x) => x && x.end && x, "the take to end", 300_000);
  assert.equal(end.end.reason, "aborted", JSON.stringify(W.trail));
  assert.equal(W.srv.swapSet.atStake().some((x) => x.swap_id === `${runId}:take` || (x.swap_id === runId && x.active === true)), false);
  assert.equal(Number(await W.chain.rpc("eth_getTransactionCount", [invitation.readBobKeyAddress(W.srv.swapSet.get(runId).dir), "latest"])), 0, "Bob sent nothing");
});

test("TE5 (Sepolia, opt-in: NOID_E2E_REAL_HOME=1): the whole swap settles: Bob locks, the engine reveals, Bob claims the NOID. Writes live.js's lock record under the account's home (~/.noid-swap/lock-sent)", { skip: SKIP || (process.env.NOID_E2E_REAL_HOME !== "1" && "writes a lock record under the account's home: opt-in with NOID_E2E_REAL_HOME=1"), timeout: 1_500_000 }, async (t) => {
  const W = await world(t, 11155111);
  W.env.program.home = os.userInfo().homedir;
  await W.startProgram();
  await takeTheOffer(W);
  const v0 = await drive(W, (x) => x && (x.end || x.hv2_phase === "await_ready") && x, "the join");
  const runId = v0.run_id;
  await ownerApproves(W, runId);
  await fundAndFinal(W, runId);
  await drive(W, () => W.srv.swapSet.facts(W.srv.swapSet.get(runId)).in_contract === true, "Bob's ETH lock", 300_000);
  await drive(W, () => W.mock.plainTxid && W.mock.submitted.length >= 2, "Bob's NOID claim", 300_000);
  W.mock.confirmTx(W.mock.plainTxid, W.mock.tip + 1);
  W.mock.tip += 3;
  const end = await drive(W, (x) => x && x.end && x, "the take to end", 300_000);
  assert.equal(end.end.reason, "settled", JSON.stringify(W.trail));
  await drive(W, () => makerSwap(W).terminal_phase, "the engine's swap to end", 120_000);
  assert.equal(makerSwap(W).terminal_phase, "settled");
});
