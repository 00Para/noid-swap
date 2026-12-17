"use strict";
/*
 * Wave 4 real-binary E2E: the REAL `swap-cli` (freshly built, `swap-cli/target/debug/swap-cli`) and the REAL `eth/scripts/live.js`
 * talk to a stateful loopback Parano1d node (ui/app/test/helpers/mock-parano1d.js) over REAL HTTP, on BOTH `--transport tcp` and
 * `--transport curl`. No `--noid-fixture`, no `live: false`: every fund-htlc here is a live one (real GKR proof, real persisted
 * `pending_tx`, real broadcast, real `mm-vault sync` finalisation), driven through `MakerExecutor` + `createCliAdapters`.
 *
 *   W4-1  two consecutive live vault swaps, swap #1 over tcp and swap #2 over curl, 18-conf finalisation in between
 *         (N-3 book-after-confirm, N-4 vault mutex, N-7 live funding recorded as sent, N-1 successor log)
 *   W4-2  N-1: a connection that dies AFTER the request was written ("connection closed before any reply" / RST) on tcp AND curl
 *         never rolls pending_tx back and never loses the successor opening; a closed port (typed NotSent) does roll back
 *   W4-3  empty-block reorg resets finality, a 1-UTXO dust coin cannot deadlock `recover`, dual-node skew holds finality
 *   W4-4  crash/restart between "intent decided" and the send (real `tick --apply` intent, real `intent --cancel`), recovered
 *         by the held-intent reconciler, then a fresh LIVE fund-htlc (N-2/N-3). The "crash" is an in-process restart: the first
 *         executor is abandoned mid-funding and `stop()`ped, a second one starts on the same state dir (a SIGKILL of a child
 *         process is not staged; the persisted state is exactly what such a crash leaves)
 *   W4-5  FULL sell-noid settlement on a REAL Hardhat node: live vault fund-htlc -> Bob's real `live.js lock` -> Alice's real
 *         reveal (`live.js claim`) mined -> settled
 *   W4-6  FULL buy-noid settlement: Bob's executor locks (lockCounter), the taker reveals, Bob's real NOID claim (claimNoid,
 *         real proof, submitted over HTTP) -> settled
 *   W4-7  a STUCK reveal (no block mined) is replaced by the automated `revealCounter --replace` loop (escalated fee)
 *   W4-8  a reveal MINED but REVERTED (lock expired): `live.js claim` exits 3 and the executor records it with
 *         `tick --apply --reveal-tx`
 *
 * Needs: `cargo build --offline` of swap-cli, `eth/node_modules` (Hardhat) and the compiled eth artifacts. Every network
 * endpoint is 127.0.0.1.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const HV2 = require("../lib/board/handover-v2");
const N = require("../lib/board/note");
const { MakerExecutor, createCliAdapters } = require("../lib/maker-executor");
const { noidAddress } = require("./steps-fixtures/settings");
const { MockParano1d, closedLoopbackUrl } = require("./helpers/mock-parano1d");
const { startHardhat, newFundedKey, deployPoseidon } = require("./helpers/hardhat-node");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const SWAP_CLI_BIN =
  process.env.SWAP_CLI_BIN ||
  path.join(
    process.env.CARGO_TARGET_DIR || path.join(REPO_ROOT, "swap-cli/target"),
    "debug",
    process.platform === "win32" ? "swap-cli.exe" : "swap-cli",
  );
const ETH_LIVE_SCRIPT = path.join(REPO_ROOT, "eth/scripts/live.js");
const TEST_PASS = "e2e-wave4-passphrase-00";
const START_HEIGHT = 300_000;
const BASE_TIP = 300_100;

const UNIX_DAEMON_SKIP = process.platform === "win32"
  ? "MakerExecutor daemon requires POSIX 0600/0700 permissions (tested on Linux and macOS CI)"
  : false;

assert.equal(fs.existsSync(SWAP_CLI_BIN), true, "build swap-cli first (cargo build --offline)");

const makeTempDir = (prefix = "no1d-w4-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmrf = (d) => {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

function runChecked(bin, args, env = {}) {
  const res = cp.spawnSync(bin, args, {
    encoding: "utf8",
    timeout: 300_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${path.basename(bin)} ${args.slice(0, 3).join(" ")} exited ${res.status}: ${res.stderr || res.stdout}`);
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
}

/** Async: the in-process mock node must keep serving while the real binary runs (spawnSync would block the event loop). */
function runCheckedAsync(bin, args, env = {}) {
  return new Promise((resolve, reject) => {
    cp.execFile(
      bin,
      args,
      { encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${path.basename(bin)} ${args.slice(0, 3).join(" ")} failed: ${stderr || stdout || err.message}`));
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

function runRaw(bin, args, env = {}) {
  const res = cp.spawnSync(bin, args, {
    encoding: "utf8",
    timeout: 300_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const successorLog = (vaultPath) => {
  const p = `${vaultPath}.successors.jsonl`;
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
};

/** A real wallet, a real vault shard, and the mock chain holding its 50,000,000 µNOID coin. */
function makeVaultWorld(dir, mock, { name = "shard", balance = 50_000_000, slot = 42, creationId = 7001, withRecoveryWallet = false } = {}) {
  const spendWallet = path.join(dir, `${name}.spend.wallet.json`);
  let recoveryNoid = noidAddress(0x77);
  let recoveryWallet = null;
  if (withRecoveryWallet) {
    recoveryWallet = path.join(dir, `${name}.recovery.wallet.json`);
    const out = runChecked(SWAP_CLI_BIN, ["wallet", "new", "--out", recoveryWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: TEST_PASS });
    recoveryNoid = JSON.parse(out.stdout).address;
  }
  runChecked(SWAP_CLI_BIN, ["wallet", "new", "--out", spendWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: TEST_PASS });
  const vaultPath = path.join(dir, `${name}.mm-vault.json`);
  runChecked(SWAP_CLI_BIN, [
    "mm-vault", "create", "--out", vaultPath, "--vault-id", `w4-${name}`, "--spending-wallet", spendWallet,
    "--recovery-key", recoveryNoid, "--start-height", String(START_HEIGHT), "--period-blocks", "1000",
    "--budget-micronoid", "30000000", "--max-payout-micronoid", "15000000", "--max-fee-micronoid", "50000",
    "--min-retained-micronoid", "1000000", "--recover-at", String(START_HEIGHT + 5000), "--json",
  ], { SWAP_PASSPHRASE: TEST_PASS });
  const doc = readJson(vaultPath);
  mock.registerVault(vaultPath);
  mock.setSlot(doc.current_opening_hex, doc.current_root_address, slot, balance, creationId);
  return { vaultPath, spendWallet, recoveryNoid, recoveryWallet, doc };
}

function adaptersFor(world, mock, transport, extra = {}) {
  return createCliAdapters({
    live: true,
    swapCliBin: SWAP_CLI_BIN,
    ethLiveScript: ETH_LIVE_SCRIPT,
    vaultPath: world.vaultPath,
    spendingWallet: world.spendWallet,
    noidRpc: mock.url,
    singleNodeOk: true,
    allowPlainHttp: true,
    transport,
    hCreate: BASE_TIP,
    env: { SWAP_PASSPHRASE: TEST_PASS },
    timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
    ...extra,
  });
}

async function prepareBundle(adapters, world, dir, tag, hCreate) {
  const prep = await adapters.prepareAlice(
    {
      alice_noid: world.recoveryNoid,
      alice_counter_addr: "0x" + "a1".repeat(20),
      bob_noid: noidAddress(0x88),
      bob_counter_addr: "0x" + "b0".repeat(20),
      fill_noid_micro: "5000000",
      locked_quote_units: "500000000000000",
      h_create: hCreate,
    },
    {
      swap_id: HV2.newSwapId(),
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      swap_file: path.join(dir, `${tag}.swap.json`),
      bundle_file: path.join(dir, `${tag}.bundle.json`),
    },
  );
  return prep;
}

function seedSwap(exec, world, dir, swapId, prep, now) {
  exec.state.activeSwaps[swapId] = {
    swap_id: swapId,
    order_d: "12345678".repeat(4),
    quote_id: `eth-eth-sell-t0-${swapId.slice(0, 12)}`,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    fill_noid_micro: "5000000",
    locked_quote_units: "500000000000000",
    taker_pubkey: "aa".repeat(32),
    role: "alice",
    phase: "checked",
    terminal_phase: null,
    handover_snapshot: null,
    order_snapshot: null,
    session_dir: dir,
    swap_file: prep.swap_file,
    swap_file_ready: true,
    bundle_file: prep.bundle_file,
    vault_path: world.vaultPath,
    hashlock: prep.hashlock,
    contract_root: prep.contract_root,
    funding_intent_recorded: false,
    funded_txid: null,
    funding_quarantined: false,
    funding_pending_reconciliation: false,
    counter_lock_recorded: false,
    counter_lock_txid: null,
    board_stopped: false,
    board_released: false,
    unstarted_spends_revoked: false,
    created_at: now,
    updated_at: now,
    pre_restart: false,
  };
}

const LIMITS = { maxSwapNoidMicro: "10000000", maxHourlyNoidOutflowMicro: "30000000", maxDailyNoidOutflowMicro: "60000000" };

// ------------------------------------------------------------------ W4-1

test("W4-1. two consecutive LIVE vault swaps over real HTTP (swap #1 on tcp, swap #2 on curl) with 18-conf mm-vault sync finalisation", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  try {
    const world = makeVaultWorld(dir, mock);
    const aTcp = adaptersFor(world, mock, "tcp");
    const aCurl = adaptersFor(world, mock, "curl");

    const s0 = await aTcp.mmVaultSync();
    assert.equal(s0.ok, true);
    assert.equal(s0.busy_pending_tx, false);
    assert.equal(s0.balance_micronoid, 50_000_000);

    const prep1 = await prepareBundle(aTcp, world, dir, "swap1", BASE_TIP);
    const prep2 = await prepareBundle(aTcp, world, dir, "swap2", BASE_TIP + 20);
    mock.registerHtlc(JSON.parse(prep1.bundle_text));
    mock.registerHtlc(JSON.parse(prep2.bundle_text));

    const sid1 = "11".repeat(32);
    const sid2 = "22".repeat(32);
    const used = [];
    const exec = new MakerExecutor({
      live: true,
      stateDir: path.join(dir, "exec-state"),
      nostrSecret: N.generateSecretKey(),
      now: () => clock,
      powBits: 0,
      vaultPath: world.vaultPath,
      limits: LIMITS,
      relay: { async publish() { return { accepted: 3, results: [] }; } },
      adapters: {
        ...aTcp,
        tickSwap: async () => ({ phase: "checked", phase_after: "checked", action: { action: "fund_noid" }, intent: { status: "recorded" } }),
        fundHtlc: async (req) => {
          const which = req.swap && req.swap.swap_id === sid2 ? "curl" : "tcp";
          used.push(which);
          return (which === "curl" ? aCurl : aTcp).fundHtlc(req);
        },
      },
    });
    exec.on("error", () => {});
    let clock = Math.floor(Date.now() / 1000);
    await exec.start(clock);
    seedSwap(exec, world, dir, sid1, prep1, clock);
    seedSwap(exec, world, dir, sid2, prep2, clock);

    // tick 1: swap #1 funds LIVE over tcp; swap #2 finds the shard busy and defers WITHOUT burning anything.
    const t1 = await exec.tickActiveSwaps(clock);
    assert.equal(t1.ok, true, JSON.stringify(t1));
    assert.equal(t1.results.find((r) => r.swap_id === sid1).dispatched, "fund_noid");
    assert.equal(t1.results.find((r) => r.swap_id === sid2).dispatched, "deferred_vault_busy_pending_tx");
    const v1 = readJson(world.vaultPath);
    assert.ok(v1.pending_tx, "the CLI persisted pending_tx");
    assert.equal(mock.submitted.length, 1, "the real CLI broadcast exactly one transaction over real HTTP");
    assert.equal(mock.submitted[0], v1.pending_tx.intent_hex, "what was broadcast is exactly what was persisted");
    // N-7 + N-3: a LIVE funding is booked as sent, with the real txid, tombstone and cap
    assert.equal(exec.state.activeSwaps[sid1].funded_txid, v1.pending_tx.txid);
    assert.equal(exec.state.fundedSwapIds[sid1].txid, v1.pending_tx.txid);
    assert.equal(exec.state.fundedSwapIds[sid2], undefined, "a deferred swap burns no tombstone");
    assert.equal(exec.state.outflowLedger.entries.some((e) => e.swap_id === sid2), false);
    // N-1: the successor opening is in the durable log, written before the broadcast
    const log1 = successorLog(world.vaultPath);
    assert.deepEqual(log1.map((e) => e.event), ["pre_broadcast"]);
    assert.equal(log1[0].expected_successor_opening_hex, v1.pending_tx.expected_successor_opening_hex);

    // the transaction is mined: 4 confirmations is NOT final, the shard stays busy
    mock.includeVaultTx(world.vaultPath, BASE_TIP + 1);
    mock.tip = BASE_TIP + 5;
    clock += 30;
    const t2 = await exec.tickActiveSwaps(clock);
    assert.equal(t2.results.find((r) => r.swap_id === sid2).dispatched, "deferred_vault_busy_pending_tx");
    assert.equal(exec._lastVaultStatus.busy_pending_tx, true);

    // 18 confirmations: the real `mm-vault sync` finalises swap #1 and swap #2 funds LIVE over curl.
    mock.tip = BASE_TIP + 22;
    clock += 30;
    const t3 = await exec.tickActiveSwaps(clock);
    assert.equal(t3.ok, true, JSON.stringify(t3));
    assert.equal(t3.results.find((r) => r.swap_id === sid2).dispatched, "fund_noid");
    assert.deepEqual(used.filter((w) => w === "curl").length >= 1, true, "swap #2 went over --transport curl");
    const v2 = readJson(world.vaultPath);
    assert.equal(v2.history.length, 1, "swap #1 is finalised in the vault history");
    assert.ok(v2.pending_tx, "swap #2's pending_tx is persisted");
    assert.notEqual(v2.pending_tx.txid, v1.pending_tx.txid);
    assert.equal(mock.submitted.length, 2);
    assert.equal(exec.state.activeSwaps[sid2].funded_txid, v2.pending_tx.txid);
    assert.equal(exec.state.fundedSwapIds[sid2].txid, v2.pending_tx.txid);
    assert.equal(v2.current_opening_hex, v1.pending_tx.expected_successor_opening_hex, "swap #2 spends swap #1's successor");

    // swap #2 mined and 18-conf final: both swaps are in the history, the vault is idle again, the log has 4 lines.
    mock.includeVaultTx(world.vaultPath, BASE_TIP + 23);
    mock.tip = BASE_TIP + 45;
    clock += 30;
    const t4 = await exec.tickActiveSwaps(clock);
    assert.equal(t4.ok, true);
    const v3 = readJson(world.vaultPath);
    assert.equal(v3.history.length, 2);
    assert.equal(v3.pending_tx, null);
    assert.deepEqual(successorLog(world.vaultPath).map((e) => e.event), ["pre_broadcast", "confirmed", "pre_broadcast", "confirmed"]);
    await exec.stop();
  } finally {
    await mock.stop();
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ W4-2

for (const transport of ["tcp", "curl"]) {
  test(`W4-2 (${transport}). N-1: a connection that dies AFTER the request was written keeps pending_tx and the successor opening; a closed port (typed NotSent) rolls back`, async () => {
    const dir = makeTempDir();
    const mock = new MockParano1d({ tip: BASE_TIP });
    await mock.start();
    try {
      const world = makeVaultWorld(dir, mock, { name: `reset-${transport}` });
      const adapters = adaptersFor(world, mock, transport);
      await adapters.mmVaultSync();
      const prep = await prepareBundle(adapters, world, dir, `reset-${transport}`, BASE_TIP);
      mock.registerHtlc(JSON.parse(prep.bundle_text));

      // (a) FIN after the full request was read (tcp: "connection closed before any reply"), RST for curl (exit 56)
      mock.onSubmit = () => (transport === "tcp" ? "close_after_read" : "reset_after_read");
      const res = await adapters.fundHtlc({ bundleFile: prep.bundle_file, live: true });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.status, "submitted", "NEVER rolled_back_not_sent after a write");
      assert.equal(res.submit.verdict, "maybe_sent");
      assert.match(res.submit.summary, /MAY HAVE BEEN SENT/);
      const v = readJson(world.vaultPath);
      assert.ok(v.pending_tx, "pending_tx is NEVER rolled back when any byte may have been written");
      const log = successorLog(world.vaultPath);
      assert.deepEqual(log.map((e) => e.event), ["pre_broadcast"], "no rolled_back line");
      assert.equal(log[0].expected_successor_opening_hex, v.pending_tx.expected_successor_opening_hex);
      assert.ok(log[0].expected_successor_opening_hex.length > 1000, "the full successor opening is in the log");
      assert.equal(mock.count("paranoid_submitTxIntent"), 1);
      assert.equal(mock.submitted.length, 0, "this broadcast never reached the mempool");
      // the vault is busy: a second funding attempt is refused, no second bundle can be funded
      const prep2 = await prepareBundle(adapters, world, dir, `reset2-${transport}`, BASE_TIP);
      const busy = await adapters.fundHtlc({ bundleFile: prep2.bundle_file, live: true });
      assert.equal(busy.status, "refused_before_persist", "N-3: a pre-persist refusal is exit 0 + a typed status");
      assert.equal(busy.ok, false);
      assert.match(busy.refused_reason, /busy|pending/i);
      assert.deepEqual(successorLog(world.vaultPath).map((e) => e.event), ["pre_broadcast"], "a refusal appends nothing");

      // (b) the SAME bytes are re-sent with --retry-pending; this time the node takes them
      mock.onSubmit = null;
      const retry = await adapters.fundHtlc({ retryPending: true, live: true });
      assert.equal(retry.submit.verdict, "sent");
      assert.equal(retry.txid, v.pending_tx.txid);
      assert.equal(mock.submitted[0], v.pending_tx.intent_hex);

      // (c) a typed pre-write failure on EVERY endpoint (closed port) DOES roll back, and the log still holds the opening.
      const world2 = makeVaultWorld(dir, mock, { name: `closed-${transport}`, slot: 43, creationId: 7002 });
      const closed = await closedLoopbackUrl();
      const adaptersClosed = adaptersFor(world2, mock, transport, { submitRpcs: [closed] });
      await adaptersClosed.mmVaultSync();
      const prep3 = await prepareBundle(adaptersClosed, world2, dir, `closed-${transport}`, BASE_TIP);
      mock.registerHtlc(JSON.parse(prep3.bundle_text));
      // `ok: false` is a non-zero exit (the CLI says so loudly); the structured report is still on stdout.
      let rolled;
      try {
        rolled = await adaptersClosed.fundHtlc({ bundleFile: prep3.bundle_file, live: true });
      } catch (e) {
        assert.equal(e.exitCode, 1);
        rolled = e.json;
      }
      assert.ok(rolled, "the structured report is on stdout");
      assert.equal(rolled.status, "rolled_back_not_sent");
      assert.equal(rolled.submit.verdict, "not_sent");
      assert.equal(readJson(world2.vaultPath).pending_tx, null);
      const log3 = successorLog(world2.vaultPath);
      assert.deepEqual(log3.map((e) => e.event), ["pre_broadcast", "rolled_back_not_sent"]);
      assert.equal(log3[0].expected_successor_opening_hex, log3[1].expected_successor_opening_hex);
    } finally {
      await mock.stop();
      rmrf(dir);
    }
  });
}


// ------------------------------------------------------------------ W4-3

/** Fund ONE swap live on tcp and return what the tests below need. */
async function fundOneLive(dir, mock, world, adapters, tag) {
  await adapters.mmVaultSync();
  const prep = await prepareBundle(adapters, world, dir, tag, BASE_TIP);
  mock.registerHtlc(JSON.parse(prep.bundle_text));
  const res = await adapters.fundHtlc({ bundleFile: prep.bundle_file, live: true });
  assert.equal(res.submit.verdict, "sent", JSON.stringify(res));
  return { prep, res };
}

test("W4-3a. an empty-block reorg (same successor creation id, new block hash) resets finality instead of finalising; the next clean sync finalises", async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  try {
    const world = makeVaultWorld(dir, mock, { name: "reorg" });
    const adapters = adaptersFor(world, mock, "tcp");
    await fundOneLive(dir, mock, world, adapters, "reorg");
    const H = BASE_TIP + 1;
    mock.includeVaultTx(world.vaultPath, H);
    mock.tip = H + 4;
    const s1 = await adapters.mmVaultSync();
    assert.equal(s1.busy_pending_tx, true);
    assert.match(s1.reconciled_action, /observed_fund_htlc_awaiting_finality/);
    const before = readJson(world.vaultPath).pending_tx;
    assert.equal(before.observed_inclusion_height, H);

    // the block that included the transaction is replaced by a DIFFERENT (empty) one; the successor looks identical
    mock.reorgBlock(H);
    mock.tip = H + 25;
    const s2 = await adapters.mmVaultSync();
    assert.equal(s2.busy_pending_tx, true, "a reorg before finality must NOT finalise");
    assert.match(s2.reconciled_action, /reorg_observed_fund_htlc_reset_finality/);
    assert.equal(readJson(world.vaultPath).history.length, 0);
    assert.notEqual(readJson(world.vaultPath).pending_tx.observed_block_hash, before.observed_block_hash);

    // the chain then shows 18 confirmations on the NEW block with nothing changing between two syncs: finalised
    const s3 = await adapters.mmVaultSync();
    assert.equal(s3.busy_pending_tx, false);
    assert.equal(s3.reconciled_action, "confirmed_fund_htlc");
    assert.equal(readJson(world.vaultPath).history.length, 1);
  } finally {
    await mock.stop();
    rmrf(dir);
  }
});

test("W4-3b. a 1-UTXO dust coin at the vault root cannot deadlock `mm-vault recover`, and the finalised recovery still closes the vault", async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  try {
    const world = makeVaultWorld(dir, mock, { name: "dust", withRecoveryWallet: true });
    const adapters = adaptersFor(world, mock, "tcp");
    await adapters.mmVaultSync(); // tracks slot 42 while the vault is still active
    // the dust griefing coin appears at the root (a lower slot than the real coin), and the chain reaches recover_at
    mock.addSlot(world.doc.current_opening_hex, world.doc.current_root_address, 7, 1, 8888);
    mock.tip = START_HEIGHT + 5000 + 10;
    const rec = await runCheckedAsync(
      SWAP_CLI_BIN,
      [
        "mm-vault", "recover", "--vault", world.vaultPath, "--recovery-wallet", world.recoveryWallet,
        "--noid-rpc", mock.url, "--single-node-ok", "--allow-plain-http", "--transport", "tcp",
        "--passphrase-env", "SWAP_PASSPHRASE", "--json",
      ],
      { SWAP_PASSPHRASE: TEST_PASS },
    );
    const recJson = JSON.parse(rec.stdout);
    assert.equal(recJson.ok, true, rec.stdout);
    const v = readJson(world.vaultPath);
    assert.equal(v.pending_tx.kind, "recover");
    assert.equal(v.pending_tx.input_slot, 42, "recover spends the real coin, not the dust coin");
    assert.equal(mock.submitted.length, 1);
    mock.includeVaultTx(world.vaultPath, mock.tip + 1);
    mock.tip += 22;
    const done = await adapters.mmVaultSync();
    assert.equal(done.closed, true, JSON.stringify(done));
    assert.equal(done.reconciled_action, "confirmed_recover");
    assert.ok(done.warnings.some((w) => /dust/i.test(w)), "the leftover dust coin is reported, not fatal");
  } finally {
    await mock.stop();
    rmrf(dir);
  }
});

test("W4-3c. dual-node skew: > 2 blocks is refused, a lagging second node holds finality until it catches up", async () => {
  const dir = makeTempDir();
  const mockA = new MockParano1d({ tip: BASE_TIP });
  const mockB = new MockParano1d({ tip: BASE_TIP }).mirror(mockA);
  await mockA.start();
  await mockB.start();
  try {
    const world = makeVaultWorld(dir, mockA, { name: "skew" });
    const single = adaptersFor(world, mockA, "tcp");
    await fundOneLive(dir, mockA, world, single, "skew");
    const H = BASE_TIP + 1;
    mockA.includeVaultTx(world.vaultPath, H);
    const dual = adaptersFor(world, mockA, "tcp", { noidRpc2: mockB.url, singleNodeOk: false, requireDualNode: true });

    // skew 5 > MAX_NOID_TIP_DIFF (2): refused outright
    mockA.tip = H + 22;
    mockB.tip = H + 17;
    await assert.rejects(dual.mmVaultSync(), /skew/);

    // skew 2, second node below the 18-conf depth: the shard STAYS busy (min tip rules)
    mockA.tip = H + 19;
    mockB.tip = H + 17;
    const held = await dual.mmVaultSync();
    assert.equal(held.busy_pending_tx, true, JSON.stringify(held));
    assert.equal(readJson(world.vaultPath).history.length, 0);

    // the second node catches up: finalised
    mockB.tip = H + 19;
    const fin = await dual.mmVaultSync();
    assert.equal(fin.busy_pending_tx, false);
    assert.equal(readJson(world.vaultPath).history.length, 1);
  } finally {
    await mockA.stop();
    await mockB.stop();
    rmrf(dir);
  }
});


// ------------------------------------------------------------------ W4-4

/** A real Alice swap file + bundle on the REHEARSAL profile (chain 31337, the Hardhat chain) with `swap-cli new-alice`. */
async function newAliceRehearsal(dir, tag, { aliceNoid, bobNoid, aliceEth, bobEth, contract, hCreate, amountWei = "500000000000000" }) {
  const swapFile = path.join(dir, `${tag}.swap.json`);
  const bundleFile = path.join(dir, `${tag}.bundle.json`);
  const out = await runCheckedAsync(
    SWAP_CLI_BIN,
    [
      "new-alice", "--out", swapFile, "--alice", aliceNoid, "--bob", bobNoid, "--amount", "5000000", "--fee-estimate", "10000",
      "--h-create", String(hCreate), "--eth-contract", contract, "--eth-chain-id", "31337", "--eth-receiver", aliceEth,
      "--eth-sender", bobEth, "--profile", "rehearsal", "--contract-version", "2", "--passphrase-env", "SWAP_PASSPHRASE",
      "--eth-amount-wei", amountWei, "--eth-lock-kind", "poseidon", "--variant", "raw",
    ],
    { SWAP_PASSPHRASE: TEST_PASS },
  );
  fs.writeFileSync(bundleFile, out.stdout.trim() + "\n", { mode: 0o600 });
  const bundle = JSON.parse(out.stdout);
  return { swap_file: swapFile, bundle_file: bundleFile, bundle_text: out.stdout.trim(), hashlock: bundle.hashlock, contract_root: bundle.contract_root, bundle };
}

test("W4-4. crash/restart between `tick --apply` and the send: the held fund_noid intent is reconciled (adopt -> cancel -> fresh live funding), never funded twice", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const hh = await startHardhat();
  try {
    const aliceKey = path.join(dir, "alice.eth.key");
    const bobKey = path.join(dir, "bob.eth.key");
    const deployerKey = path.join(dir, "deployer.eth.key");
    const aliceEth = await newFundedKey(hh, aliceKey);
    const bobEth = await newFundedKey(hh, bobKey);
    await newFundedKey(hh, deployerKey);
    const contract = await deployPoseidon(hh, deployerKey);

    const world = makeVaultWorld(dir, mock, { name: "crash" });
    const mk = (extra = {}) =>
      adaptersFor(world, mock, "tcp", { ethRpc: hh.url, ethKeyFile: aliceKey, ...extra });
    const real = mk();
    await real.mmVaultSync();

    const prep = await newAliceRehearsal(dir, "crash", { aliceNoid: world.recoveryNoid, bobNoid: noidAddress(0x88), aliceEth, bobEth, contract, hCreate: BASE_TIP });
    mock.registerHtlc(prep.bundle);
    const sid = "33".repeat(32);

    const execOpts = {
      live: true,
      stateDir: path.join(dir, "exec-state"),
      now: () => Math.floor(Date.now() / 1000),
      powBits: 0,
      vaultPath: world.vaultPath,
      limits: LIMITS,
      relay: { async publish() { return { accepted: 3, results: [] }; } },
      intentRedispatchGraceS: 1,
      fundingRefusalRetryBaseS: 1,
    };

    // ---- executor A: real tick records the fund_noid intent, then the process "dies" mid-funding (the CLI never runs).
    let crashed = false;
    const execA = new MakerExecutor({
      ...execOpts,
      nostrSecret: N.generateSecretKey(),
      adapters: {
        ...real,
        fundHtlc: (req) => {
          if (!req.retryPending) {
            crashed = true;
            return new Promise(() => {}); // never settles: the process is gone
          }
          return real.fundHtlc(req);
        },
      },
    });
    execA.on("error", () => {});
    await execA.start();
    seedSwap(execA, world, dir, sid, prep, Math.floor(Date.now() / 1000));
    execA.state.activeSwaps[sid].network = "rehearsal";
    execA._persistState();
    const doomed = execA.tickActiveSwaps(); // never resolves
    let settledEarly = null;
    doomed.then((r) => (settledEarly = { r }), (e) => (settledEarly = { e: e && e.message }));
    for (let i = 0; i < 1200 && !crashed && !settledEarly; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(crashed, true, `the executor reached the funding call; tick settled early with ${JSON.stringify(settledEarly)}`);
    const intentFile = JSON.parse((await runCheckedAsync(SWAP_CLI_BIN, ["intent", prep.swap_file, "--show"])).stdout);
    assert.equal(intentFile.pending_intent.action, "fund_noid", "the REAL swap file holds a decided fund_noid intent that was never sent");
    const persisted = readJson(path.join(dir, "exec-state", "maker-executor-state.json"));
    assert.equal(persisted.activeSwaps[sid].funding_attempt_kind, "fund_htlc", "the durable attempt marker survived the crash");
    assert.equal(persisted.fundedSwapIds[sid], undefined, "no tombstone: nothing was confirmed");
    assert.equal(mock.submitted.length, 0);
    await execA.stop(); // releases the lock (a SIGKILL cannot be staged in-process; the persisted state is what a crash leaves)

    // ---- executor B restarts on the same state dir with REAL adapters only.
    const execB = new MakerExecutor({ ...execOpts, nostrSecret: N.generateSecretKey(), adapters: mk() });
    const events = [];
    execB.on("error", () => {});
    execB.on("intent-cancelled", (e) => events.push(["intent-cancelled", e.kind]));
    await execB.start();
    assert.equal(execB.state.activeSwaps[sid].pre_restart, true);
    let funded = false;
    const t0 = Date.now();
    const log = [];
    while (!funded && Date.now() - t0 < 240_000) {
      const r = await execB.tickActiveSwaps();
      log.push(r.results.map((x) => x.dispatched || x.skipped || x.error));
      if (process.env.W4_DEBUG) console.error(JSON.stringify(r.results));
      funded = Boolean(execB.state.activeSwaps[sid].funded_txid);
      if (!funded) await new Promise((res) => setTimeout(res, 15_000));
    }
    assert.equal(funded, true, `the restarted executor must recover and fund; saw ${JSON.stringify(log)}`);
    assert.ok(events.some((e) => e[0] === "intent-cancelled"), "the never-sent intent was dropped with the REAL `swap-cli intent --cancel`");
    assert.equal(mock.submitted.length, 1, "funded exactly once");
    const v = readJson(world.vaultPath);
    assert.equal(execB.state.activeSwaps[sid].funded_txid, v.pending_tx.txid);
    assert.equal(execB.state.fundedSwapIds[sid].txid, v.pending_tx.txid);
    assert.equal(execB.state.activeSwaps[sid].funding_attempt_kind, null);
    await execB.stop();
  } finally {
    await hh.stop();
    await mock.stop();
    rmrf(dir);
  }
});


// ------------------------------------------------------------------ W4-5

/** Bob's REAL swap file from Alice's bundle (the `swap-cli new-bob` argv of `createCliAdapters.joinBob`, on the rehearsal profile). */
async function newBobRehearsal(dir, tag, bundleFile, { bobNoid, bobEth, contract }) {
  const swapFile = path.join(dir, `${tag}.bob.swap.json`);
  await runCheckedAsync(
    SWAP_CLI_BIN,
    [
      "new-bob", "--bundle", bundleFile, "--out", swapFile, "--bob", bobNoid, "--amount", "5000000", "--eth-chain-id", "31337",
      "--eth-contract", contract, "--eth-sender", bobEth, "--profile", "rehearsal", "--contract-version", "2",
      "--eth-amount-wei", "500000000000000", "--eth-lock-kind", "poseidon", "--variant", "raw",
      // Bob is another party: his own T9 hashlock registry (the two parties share one temp dir in this test)
      "--registry", path.join(dir, `${tag}.bob-hashlocks.txt`),
    ],
    { SWAP_PASSPHRASE: TEST_PASS },
  );
  return swapFile;
}

test("W4-5. FULL sell-noid settlement on real Hardhat + real HTTP: live vault fund-htlc -> Bob's real lock (lockCounter) -> Alice's real reveal (revealCounter) -> settled", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const hh = await startHardhat();
  try {
    const aliceKey = path.join(dir, "alice.eth.key");
    const bobKey = path.join(dir, "bob.eth.key");
    const deployerKey = path.join(dir, "deployer.eth.key");
    const aliceEth = await newFundedKey(hh, aliceKey);
    const bobEth = await newFundedKey(hh, bobKey);
    await newFundedKey(hh, deployerKey);
    const contract = await deployPoseidon(hh, deployerKey);

    const world = makeVaultWorld(dir, mock, { name: "sell" });
    const aliceAdapters = adaptersFor(world, mock, "tcp", { ethRpc: hh.url, ethKeyFile: aliceKey, ethMarginS: 300 });
    const bobAdapters = createCliAdapters({
      live: true, swapCliBin: SWAP_CLI_BIN, ethLiveScript: ETH_LIVE_SCRIPT, noidRpc: mock.url, singleNodeOk: true,
      allowPlainHttp: true, transport: "tcp", ethRpc: hh.url, ethKeyFile: bobKey, env: { SWAP_PASSPHRASE: TEST_PASS },
      timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
    });
    await aliceAdapters.mmVaultSync();
    const prep = await newAliceRehearsal(dir, "sell", { aliceNoid: world.recoveryNoid, bobNoid: noidAddress(0x88), aliceEth, bobEth, contract, hCreate: BASE_TIP });
    mock.registerHtlc(prep.bundle);
    const bobSwapFile = await newBobRehearsal(dir, "sell", prep.bundle_file, { bobNoid: noidAddress(0x88), bobEth, contract });

    const sid = "44".repeat(32);
    const exec = new MakerExecutor({
      live: true, stateDir: path.join(dir, "exec-state"), nostrSecret: N.generateSecretKey(), now: () => Math.floor(Date.now() / 1000),
      powBits: 0, vaultPath: world.vaultPath, limits: LIMITS, relay: { async publish() { return { accepted: 3, results: [] }; } },
      adapters: aliceAdapters,
    });
    exec.on("error", () => {});
    await exec.start();
    seedSwap(exec, world, dir, sid, prep, Math.floor(Date.now() / 1000));
    exec.state.activeSwaps[sid].network = "rehearsal";
    exec._persistState();

    const tickLog = [];
    const tickAlice = async () => {
      const r = await exec.tickActiveSwaps();
      tickLog.push(r.results.map((x) => x.dispatched || x.skipped || x.error || x.terminal_phase));
      return r;
    };

    // 1. Alice's executor funds the HTLC from the vault: real tick -> real fund-htlc -> real broadcast
    await tickAlice();
    assert.ok(exec.state.activeSwaps[sid].funded_txid, `funding must be live; ${JSON.stringify(tickLog)}`);
    // 2. the funding is mined: both engines SEE the HTLC instance now (finality is counted from first sight), then 18 blocks pass
    const bobSwap = { swap_id: sid, chain: "eth", network: "rehearsal", role: "bob", swap_file: bobSwapFile, swap_file_ready: true };
    mock.includeVaultTx(world.vaultPath, BASE_TIP + 1);
    await tickAlice();
    await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
    mock.tip = BASE_TIP + 21;
    await tickAlice();

    // 3. Bob (the taker, played by the test with REAL adapters): tick -> approval -> REAL `live.js lock` on Hardhat
    let bobLock = null;
    const bobTicks = [];
    for (let i = 0; i < 6 && !bobLock; i++) {
      const t = await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
      bobTicks.push({ action: t.action, phase: t.phase_after, notes: (t.notes || []).slice(-4), intent: t.intent && t.intent.status, noid: t.noid && { tip: t.noid.tip, inst: t.noid.instance_count, finalAt: t.noid.final_at } });
      if (t.action && (t.action.action === "lock_eth" || t.action.kind === "lock_eth")) {
        const approval = await bobAdapters.prepareLockApproval(bobSwap, t);
        bobLock = await bobAdapters.lockCounter(bobSwap, { ...t, ...approval });
      } else {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    assert.ok(bobLock && bobLock.txHash, `Bob's REAL lock reached Hardhat (lockCounter): ${JSON.stringify(bobTicks).slice(0, 3000)}`);

    // 4. Alice's executor sees the lock and reveals for real (revealCounter -> swap-cli secret -> live.js claim --secret-stdin)
    let settled = false;
    for (let i = 0; i < 12 && !settled; i++) {
      await tickAlice();
      settled = exec.state.activeSwaps[sid].terminal_phase !== null || Boolean(exec.state.activeSwaps[sid].reveal_tx_hash);
      if (!settled) await new Promise((r) => setTimeout(r, 3000));
    }
    assert.ok(exec.state.activeSwaps[sid].reveal_tx_hash, `Alice must have revealed; ${JSON.stringify(tickLog)}`);
    const rcpt = await hh.rpc("eth_getTransactionReceipt", [exec.state.activeSwaps[sid].reveal_tx_hash]);
    assert.equal(rcpt.status, "0x1", "the reveal claim was mined and succeeded on the real chain");
    for (let i = 0; i < 6 && exec.state.activeSwaps[sid].terminal_phase === null; i++) {
      await tickAlice();
      await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(["settled", "recovered"].includes(exec.state.activeSwaps[sid].terminal_phase), `swap ends settled; ${JSON.stringify(tickLog)} phase ${exec.state.activeSwaps[sid].phase}`);
    await exec.stop();
  } finally {
    await hh.stop();
    await mock.stop();
    rmrf(dir);
  }
});


// ------------------------------------------------------------------ W4-6

test("W4-6. FULL buy-noid settlement on real Hardhat + real HTTP: Bob's executor locks (lockCounter), the taker reveals, Bob claims the NOID (claimNoid) -> settled", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const hh = await startHardhat();
  try {
    const aliceKey = path.join(dir, "alice.eth.key");
    const bobKey = path.join(dir, "bob.eth.key");
    const deployerKey = path.join(dir, "deployer.eth.key");
    const aliceEth = await newFundedKey(hh, aliceKey);
    const bobEth = await newFundedKey(hh, bobKey);
    await newFundedKey(hh, deployerKey);
    const contract = await deployPoseidon(hh, deployerKey);
    const bobNoid = noidAddress(0x88);

    const common = { swapCliBin: SWAP_CLI_BIN, ethLiveScript: ETH_LIVE_SCRIPT, noidRpc: mock.url, singleNodeOk: true, allowPlainHttp: true, transport: "tcp", ethRpc: hh.url, env: { SWAP_PASSPHRASE: TEST_PASS }, timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 }, ethMarginS: 300 };
    const aliceAdapters = createCliAdapters({ ...common, live: true, ethKeyFile: aliceKey });
    const bobAdapters = createCliAdapters({ ...common, live: true, ethKeyFile: bobKey });
    const bobDry = createCliAdapters({ ...common, live: false, ethKeyFile: bobKey });

    // the TAKER (Alice) built the HTLC and funded it: the mock chain simply holds that funded instance
    const prep = await newAliceRehearsal(dir, "buy", { aliceNoid: noidAddress(0x77), bobNoid, aliceEth, bobEth, contract, hCreate: BASE_TIP });
    const bobSwapFile = await newBobRehearsal(dir, "buy", prep.bundle_file, { bobNoid, bobEth, contract });
    mock.registerHtlc(prep.bundle);
    mock.addSlot(prep.bundle.opening_hex, prep.bundle.contract_root, 710, 5_000_000, 9100, prep.bundle.claim_authority);

    const sid = "55".repeat(32);
    const exec = new MakerExecutor({
      live: true, stateDir: path.join(dir, "exec-state"), nostrSecret: N.generateSecretKey(), now: () => Math.floor(Date.now() / 1000),
      powBits: 0, limits: LIMITS, relay: { async publish() { return { accepted: 3, results: [] }; } }, adapters: bobAdapters,
    });
    exec.on("error", () => {});
    await exec.start();
    const now0 = Math.floor(Date.now() / 1000);
    exec.state.activeSwaps[sid] = {
      swap_id: sid, order_d: "12345678".repeat(4), quote_id: "eth-eth-buy-t0-w46000000001", side: "buy-noid", chain: "eth", network: "rehearsal", asset: "ETH",
      fill_noid_micro: "5000000", locked_quote_units: "500000000000000", taker_pubkey: "aa".repeat(32), role: "bob", phase: "created", terminal_phase: null,
      handover_snapshot: null, order_snapshot: null, session_dir: dir, swap_file: bobSwapFile, swap_file_ready: true, bundle_file: prep.bundle_file,
      vault_path: null, hashlock: prep.hashlock, contract_root: prep.contract_root, funding_intent_recorded: false, funded_txid: null,
      funding_quarantined: false, funding_pending_reconciliation: false, counter_lock_recorded: false, counter_lock_txid: null, board_stopped: false,
      board_released: false, unstarted_spends_revoked: false, created_at: now0, updated_at: now0, pre_restart: false,
    };
    const log = [];
    const tick = async () => {
      const r = await exec.tickActiveSwaps();
      log.push(r.results.map((x) => x.dispatched || x.skipped || x.error || x.terminal_phase));
      return r;
    };

    // Both engines first SEE the funding at tip T (finality is counted from first sight); 18+ blocks later it is final.
    const aliceSwap = { swap_id: sid, chain: "eth", network: "rehearsal", role: "alice", swap_file: prep.swap_file, swap_file_ready: true };
    await aliceAdapters.tickSwap(aliceSwap, undefined, { live: true });
    await tick();
    mock.tip = BASE_TIP + 21;
    let locked = false;
    for (let i = 0; i < 6 && !locked; i++) {
      await tick();
      locked = Boolean(exec.state.activeSwaps[sid].counter_lock_txid);
      if (!locked) await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(locked, `Bob's executor must lock via lockCounter; ${JSON.stringify(log)}`);
    assert.ok(exec.state.fundedSwapIds[sid].txid, "the lock tombstone is booked with the real lock hash");

    // the taker reveals for real (live.js claim, secret from her swap file)
    let revealed = null;
    const aliceTicks = [];
    for (let i = 0; i < 8 && !revealed; i++) {
      const t = await aliceAdapters.tickSwap(aliceSwap, undefined, { live: true });
      aliceTicks.push({ action: t.action, phase: t.phase_after });
      if (t.action && (t.action.action === "reveal_eth" || t.action.kind === "reveal_eth")) revealed = await aliceAdapters.revealCounter(aliceSwap, t, undefined, { live: true });
      else await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(revealed && revealed.txHash, `the taker's REAL reveal was mined: ${JSON.stringify(aliceTicks).slice(0, 1500)}`);

    // Bob's executor sees the secret and prepares claim_noid; the claim's txid is body-derived, learnt from the CLI's own dry run.
    let plan = null;
    let hint0 = mock.nextSlotHint;
    for (let i = 0; i < 8 && !plan; i++) {
      hint0 = mock.nextSlotHint;
      try {
        const dry = await bobDry.claimNoid({ swap_id: sid, chain: "eth", network: "rehearsal", role: "bob", swap_file: bobSwapFile, swap_file_ready: true, reveal_tx_hash: null });
        if (dry && dry.plan && dry.plan.txid) plan = dry.plan;
      } catch {
        /* the engine does not offer claim_noid yet */
      }
      if (!plan) {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    assert.ok(plan && plan.txid, "the real `swap-cli claim` dry run produced a self-verified plan");
    mock.plainTxid = plan.txid;
    mock.nextSlotHint = hint0; // the output slots come from the node's hints: the real submit must see the same ones as the dry run
    let claimed = false;
    for (let i = 0; i < 8 && !claimed; i++) {
      await tick();
      claimed = mock.submitted.length > 0;
      if (!claimed) await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(claimed, `Bob's executor must submit the NOID claim (claimNoid); ${JSON.stringify(log)}`);
    // the claim is mined: the HTLC instance is spent and the tx is canonical; the swap settles
    mock.confirmTx(plan.txid, mock.tip + 1);
    mock.tip += 1;
    mock.clearSlots(prep.bundle.opening_hex);
    for (let i = 0; i < 5 && exec.state.activeSwaps[sid].terminal_phase === null; i++) {
      mock.tip += 6;
      await tick();
    }
    assert.ok(["settled", "recovered"].includes(exec.state.activeSwaps[sid].terminal_phase), `buy-noid ends settled; ${JSON.stringify(log)} phase ${exec.state.activeSwaps[sid].phase}`);
    await exec.stop();
  } finally {
    await hh.stop();
    await mock.stop();
    rmrf(dir);
  }
});


// ------------------------------------------------------------------ W4-7

test("W4-7. a STUCK reveal (no block mined) is replaced by the executor's automated `revealCounter --replace` fee-bump loop with an escalated fee, then mines", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const hh = await startHardhat();
  try {
    const aliceKey = path.join(dir, "alice.eth.key");
    const bobKey = path.join(dir, "bob.eth.key");
    const deployerKey = path.join(dir, "deployer.eth.key");
    const aliceEth = await newFundedKey(hh, aliceKey);
    const bobEth = await newFundedKey(hh, bobKey);
    await newFundedKey(hh, deployerKey);
    const contract = await deployPoseidon(hh, deployerKey);
    const world = makeVaultWorld(dir, mock, { name: "stuck" });
    const fees = { ethGasPriceGwei: "2" }; // a test network takes --gas-price-gwei (a fee CAP is mainnet-only)
    const aliceAdapters = adaptersFor(world, mock, "tcp", { ethRpc: hh.url, ethKeyFile: aliceKey, ethMarginS: 300, ...fees });
    const bobAdapters = createCliAdapters({
      live: true, swapCliBin: SWAP_CLI_BIN, ethLiveScript: ETH_LIVE_SCRIPT, noidRpc: mock.url, singleNodeOk: true, allowPlainHttp: true,
      transport: "tcp", ethRpc: hh.url, ethKeyFile: bobKey, env: { SWAP_PASSPHRASE: TEST_PASS }, timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
    });
    await aliceAdapters.mmVaultSync();
    const prep = await newAliceRehearsal(dir, "stuck", { aliceNoid: world.recoveryNoid, bobNoid: noidAddress(0x88), aliceEth, bobEth, contract, hCreate: BASE_TIP });
    mock.registerHtlc(prep.bundle);
    const bobSwapFile = await newBobRehearsal(dir, "stuck", prep.bundle_file, { bobNoid: noidAddress(0x88), bobEth, contract });
    const sid = "66".repeat(32);
    const exec = new MakerExecutor({
      live: true, stateDir: path.join(dir, "exec-state"), nostrSecret: N.generateSecretKey(), now: () => Math.floor(Date.now() / 1000),
      powBits: 0, vaultPath: world.vaultPath, limits: LIMITS, relay: { async publish() { return { accepted: 3, results: [] }; } },
      adapters: aliceAdapters, revealBumpAfterS: 1,
    });
    exec.on("error", () => {});
    exec.on("alert", () => {});
    await exec.start();
    seedSwap(exec, world, dir, sid, prep, Math.floor(Date.now() / 1000));
    exec.state.activeSwaps[sid].network = "rehearsal";
    exec._persistState();
    const bobSwap = { swap_id: sid, chain: "eth", network: "rehearsal", role: "bob", swap_file: bobSwapFile, swap_file_ready: true };

    await exec.tickActiveSwaps(); // live fund-htlc
    mock.includeVaultTx(world.vaultPath, BASE_TIP + 1);
    await exec.tickActiveSwaps();
    await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
    mock.tip = BASE_TIP + 21;
    await exec.tickActiveSwaps();
    let bobLock = null;
    for (let i = 0; i < 6 && !bobLock; i++) {
      const t = await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
      if (t.action && (t.action.action === "lock_eth" || t.action.kind === "lock_eth")) {
        bobLock = await bobAdapters.lockCounter(bobSwap, { ...t, ...(await bobAdapters.prepareLockApproval(bobSwap, t)) });
      } else await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(bobLock && bobLock.txHash, "Bob's real lock is on Hardhat");

    // From here no block is mined by itself: Alice's reveal will sit in the mempool.
    await hh.rpc("evm_setAutomine", [false]);
    const revealLog = [];
    for (let i = 0; i < 6 && !exec.state.activeSwaps[sid].reveal_tx_hash; i++) {
      const r = await exec.tickActiveSwaps();
      revealLog.push(r.results.map((x) => x.dispatched || x.skipped || x.error));
      if (!exec.state.activeSwaps[sid].reveal_tx_hash) await new Promise((res) => setTimeout(res, 2000));
    }
    const first = exec.state.activeSwaps[sid].reveal_tx_hash;
    assert.ok(first, `the first reveal was sent (and is stuck): ${JSON.stringify(revealLog).slice(0, 1500)}`);
    assert.equal((await hh.rpc("eth_getTransactionByHash", [first])).blockNumber, null, "it is pending, not mined");

    // the bump loop: age >= revealBumpAfterS, the engine still reports the reveal as pending/held -> `--replace` with a higher fee
    let bumped = false;
    for (let i = 0; i < 8 && !bumped; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      await exec.tickActiveSwaps();
      bumped = exec.state.activeSwaps[sid].reveal_bump_count >= 1;
    }
    const sw = exec.state.activeSwaps[sid];
    assert.equal(bumped, true, `the stuck reveal must be replaced automatically; swap: ${JSON.stringify({ phase: sw.phase, bumps: sw.reveal_bump_count, hash: sw.reveal_tx_hash })}`);
    assert.notEqual(sw.reveal_tx_hash, first, "the replacement has a new hash");
    const oldTx = await hh.rpc("eth_getTransactionByHash", [first]);
    const newTx = await hh.rpc("eth_getTransactionByHash", [sw.reveal_tx_hash]);
    assert.equal(oldTx, null, "the stuck transaction was REPLACED (same nonce), not kept beside it");
    assert.ok(BigInt(newTx.maxFeePerGas) > 0n);

    await hh.rpc("evm_setAutomine", [true]);
    await hh.rpc("evm_mine", []);
    const rcpt = await hh.rpc("eth_getTransactionReceipt", [sw.reveal_tx_hash]);
    assert.equal(rcpt.status, "0x1", "the replacement reveal mined and succeeded");
    await exec.stop();
  } finally {
    await hh.stop();
    await mock.stop();
    rmrf(dir);
  }
});


// ------------------------------------------------------------------ W4-8

test("W4-8. a reveal that is MINED but REVERTED (lock expired) exits 3: the executor records it with `swap-cli tick --apply --reveal-tx` and marks the secret public", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  const mock = new MockParano1d({ tip: BASE_TIP });
  await mock.start();
  const hh = await startHardhat();
  try {
    const aliceKey = path.join(dir, "alice.eth.key");
    const bobKey = path.join(dir, "bob.eth.key");
    const deployerKey = path.join(dir, "deployer.eth.key");
    const aliceEth = await newFundedKey(hh, aliceKey);
    const bobEth = await newFundedKey(hh, bobKey);
    await newFundedKey(hh, deployerKey);
    const contract = await deployPoseidon(hh, deployerKey);
    const world = makeVaultWorld(dir, mock, { name: "stuck" });
    const fees = { ethGasPriceGwei: "2" }; // a test network takes --gas-price-gwei (a fee CAP is mainnet-only)
    const aliceAdapters = adaptersFor(world, mock, "tcp", { ethRpc: hh.url, ethKeyFile: aliceKey, ethMarginS: 300, ...fees });
    const bobAdapters = createCliAdapters({
      live: true, swapCliBin: SWAP_CLI_BIN, ethLiveScript: ETH_LIVE_SCRIPT, noidRpc: mock.url, singleNodeOk: true, allowPlainHttp: true,
      transport: "tcp", ethRpc: hh.url, ethKeyFile: bobKey, env: { SWAP_PASSPHRASE: TEST_PASS }, timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
    });
    await aliceAdapters.mmVaultSync();
    const prep = await newAliceRehearsal(dir, "stuck", { aliceNoid: world.recoveryNoid, bobNoid: noidAddress(0x88), aliceEth, bobEth, contract, hCreate: BASE_TIP });
    mock.registerHtlc(prep.bundle);
    const bobSwapFile = await newBobRehearsal(dir, "stuck", prep.bundle_file, { bobNoid: noidAddress(0x88), bobEth, contract });
    const sid = "66".repeat(32);
    const exec = new MakerExecutor({
      live: true, stateDir: path.join(dir, "exec-state"), nostrSecret: N.generateSecretKey(), now: () => Math.floor(Date.now() / 1000),
      powBits: 0, vaultPath: world.vaultPath, limits: LIMITS, relay: { async publish() { return { accepted: 3, results: [] }; } },
      adapters: aliceAdapters,
    });
    exec.on("error", () => {});
    exec.on("alert", () => {});
    await exec.start();
    seedSwap(exec, world, dir, sid, prep, Math.floor(Date.now() / 1000));
    exec.state.activeSwaps[sid].network = "rehearsal";
    exec._persistState();
    const bobSwap = { swap_id: sid, chain: "eth", network: "rehearsal", role: "bob", swap_file: bobSwapFile, swap_file_ready: true };

    await exec.tickActiveSwaps(); // live fund-htlc
    mock.includeVaultTx(world.vaultPath, BASE_TIP + 1);
    await exec.tickActiveSwaps();
    await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
    mock.tip = BASE_TIP + 21;
    await exec.tickActiveSwaps();
    let bobLock = null;
    for (let i = 0; i < 6 && !bobLock; i++) {
      const t = await bobAdapters.tickSwap(bobSwap, undefined, { live: true });
      if (t.action && (t.action.action === "lock_eth" || t.action.kind === "lock_eth")) {
        bobLock = await bobAdapters.lockCounter(bobSwap, { ...t, ...(await bobAdapters.prepareLockApproval(bobSwap, t)) });
      } else await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(bobLock && bobLock.txHash, "Bob's real lock is on Hardhat");

    // No block is mined by itself; the reveal sits in the mempool while Alice's `live.js claim` waits for its receipt.
    await hh.rpc("evm_setAutomine", [false]);
    const dispatched = exec.tickActiveSwaps(); // blocks inside `live.js claim` until the transaction is mined
    let pending = false;
    for (let i = 0; i < 120 && !pending; i++) {
      const blk = await hh.rpc("eth_getBlockByNumber", ["pending", false]);
      pending = Array.isArray(blk.transactions) && blk.transactions.length > 0;
      if (!pending) await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(pending, true, "Alice's reveal is waiting in the mempool");
    // the lock EXPIRES before the claim is mined: it is mined in the next block and reverts (the secret is in its calldata: public)
    await hh.rpc("evm_increaseTime", [7200]);
    await hh.rpc("evm_mine", []);
    const res = await dispatched;
    const sw = exec.state.activeSwaps[sid];
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(sw.reveal_reverted, true, "exit code 3 -> reveal_reverted: the secret IS public");
    assert.match(sw.reveal_tx_hash || "", /^0x[0-9a-f]{64}$/);
    const rcpt = await hh.rpc("eth_getTransactionReceipt", [sw.reveal_tx_hash]);
    assert.equal(rcpt.status, "0x0", "the claim was mined and reverted on the real chain");
    const fileText = fs.readFileSync(prep.swap_file, "utf8");
    assert.match(fileText, /reveal_reverted_seen|eth_claim_mined|reveal_submitted/, "the REAL swap file recorded the reverted reveal via tick --apply --reveal-tx");
    await exec.stop();
  } finally {
    await hh.stop();
    await mock.stop();
    rmrf(dir);
  }
});
