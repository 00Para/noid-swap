"use strict";
/*
 * Maker crash-recovery & multi-cycle soak (chaos) suite, on the REAL binaries.
 *
 *   NOID_CHAOS=1 node --test ui/app/test/maker-chaos-soak.test.js        (about 1.5-2 minutes on an idle machine; needs the prerequisites below)
 *
 * OPT-IN: without NOID_CHAOS=1 every test here is reported as skipped, so `node --test "ui/app/test/*.test.js"` (CI, `npm test`) stays fast.
 *
 * Same harness as the Wave 4 suite (maker-executor-wave4-e2e.test.js), nothing mocked on the engine side:
 *   - the REAL `swap-cli` (swap-cli/target/debug/swap-cli: `cargo build --offline` first), `--transport tcp`, over REAL HTTP to a
 *     loopback Parano1d node (helpers/mock-parano1d.js, stateful: tip, blocks, instances, mempool);
 *   - the REAL `eth/scripts/live.js` against a REAL `hardhat node` holding the REAL HTLCPoseidonV2 and HTLCPoseidonERC20 contracts and the
 *     real test tokens at the rehearsal profile's allowlisted USDT / USDC addresses;
 *   - the REAL `MakerExecutor` + `createCliAdapters`. For the crash tests the executor runs in its OWN OS process (helpers/chaos-executor-child.js)
 *     and is killed with SIGKILL: no `finally`, no `stop()`, no lock release, no state flush. The other side of each swap (the takers) is played by
 *     the test with real adapters, as in Wave 4. Every network endpoint is 127.0.0.1; every key is generated in a temp dir.
 *
 *   CHAOS-1a  SIGKILL of the whole maker process group the instant the node receives the funding transaction: the vault's `pending_tx` and the
 *             successor-log line are on disk, the node never accepted the transaction. The restart re-sends the SAME bytes once and the swap settles.
 *   CHAOS-1b  every submit endpoint is down (the typed `RpcError::NotSent`): the vault rolls `pending_tx` back and logs it; the maker is then
 *             SIGKILLed with the intent still held; the restart funds exactly once.
 *   CHAOS-2a  SIGKILL right after the real `live.js lock` of a buy-noid ETH swap was mined, before the executor booked it: the restart does not lock
 *             again, the taker reveals, the maker claims the NOID, the swap settles.
 *   CHAOS-2b  the same crash on a buy-noid USDT swap (approve + newLock), but the taker never reveals: the maker refunds the tokens, nothing stranded.
 *   CHAOS-3   a truncated / garbage trailing line of `<vault>.successors.jsonl`: fail closed (no funding, nothing appended, the executor halts, a
 *             clear operator error), the halt survives a SIGKILL + restart, and after the operator repairs the file the maker resumes.
 *   CHAOS-4   soak: eight swaps (sell-noid and buy-noid; ETH, USDT, USDC) admitted one after the other into ONE running executor with the quote
 *             producer active: zero leaked locks, zero duplicate swap ids, exact NOID and Ethereum reconciliation, clean shutdown.
 *
 * Needs: `swap-cli` built, `eth/node_modules` (Hardhat), the compiled eth artifacts.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ENABLED = process.env.NOID_CHAOS === "1";
const SKIP = ENABLED ? false : "opt-in chaos/soak suite: run with NOID_CHAOS=1 (see the header of this file)";
const TIMEOUT = 600_000; // a ceiling for a loaded machine: the whole suite takes about 1.5 minutes on an idle one

let W = null;
let N = null;
let MakerExecutor = null;
let stateStore = null;
let closedLoopbackUrl = null;
if (ENABLED) {
  W = require("./helpers/chaos-world");
  N = require("../lib/board/note");
  ({ MakerExecutor } = require("../lib/maker-executor"));
  stateStore = require("../lib/maker-executor-state");
  ({ closedLoopbackUrl } = require("./helpers/mock-parano1d"));
  assert.equal(fs.existsSync(W.SWAP_CLI_BIN), true, "build swap-cli first (cargo build --offline)");
}

const relayStub = () => {
  const sent = [];
  return { sent, async publish(ev) { sent.push(ev); return { accepted: 3, results: [] }; } };
};

const stateOf = (stateDir) => stateStore.loadExecutorState(stateDir);
const lockPathOf = (stateDir) => path.join(stateDir, stateStore.LOCK_FILENAME);
const vaultDoc = (world) => W.readJson(world.vault.vaultPath);
const logPathOf = (world) => `${world.vault.vaultPath}.successors.jsonl`;
const events = (world) => W.successorLog(world.vault.vaultPath).map((e) => e.event);

/** Every NOID-side invariant of the shard after `funded` finalised fundings. */
function assertVaultReconciled(world, funded, label) {
  const v = vaultDoc(world);
  assert.equal(v.pending_tx, null, `${label}: no stuck pending_tx`);
  assert.equal(v.closed === true, false, `${label}: the shard is not closed`);
  assert.equal(v.history.length, funded, `${label}: ${funded} finalised vault transition(s)`);
  assert.equal(new Set(v.history.map((h) => h.txid)).size, v.history.length, `${label}: no txid twice in the history`);
  let spent = 0n;
  for (const h of v.history) {
    assert.equal(h.kind, "fund_htlc");
    assert.equal(BigInt(h.payout_micronoid), W.NOID_FILL, `${label}: every funding pays exactly one fill`);
    spent += BigInt(h.payout_micronoid) + BigInt(h.fee_micronoid);
  }
  assert.equal(BigInt(v.current_balance_micronoid), BigInt(world.vault.initialBalance) - spent, `${label}: balance = start - sum(payout + fee)`);
  const slots = world.mock.slots.get(v.current_opening_hex) || [];
  assert.equal(slots.length, 1, `${label}: the chain holds exactly the one successor coin`);
  assert.equal(BigInt(slots[0].value), BigInt(v.current_balance_micronoid), `${label}: the coin on the chain equals the vault's books`);
  // the audit log: one pre_broadcast per transaction ever persisted, followed (in the end) by its confirmation
  const log = W.successorLog(world.vault.vaultPath);
  const confirmed = log.filter((e) => e.event === "confirmed").map((e) => e.txid);
  assert.deepEqual([...confirmed].sort(), v.history.map((h) => h.txid).sort(), `${label}: every finalised transaction has its confirmed line`);
  return v;
}

async function noStrandedFunds(world, swaps, outcomes, label) {
  const problems = await W.reconcileEthereum(world, swaps, outcomes);
  assert.deepEqual(problems, [], `${label}: Ethereum side reconciles exactly`);
}

const outcomesOf = (swaps, state) => Object.fromEntries(swaps.map((s) => [s.sid, state.activeSwaps[s.sid] && state.activeSwaps[s.sid].terminal_phase]));

/**
 * Age the HELD intent of a swap file past swap-cli's anti-double-send guard (`min_cancel_age_s`: 120 s on the rehearsal profile, 600 s in
 * production) instead of waiting it out: while the vault could not fund, the engine had already recorded its fund_noid intent, and
 * `swap-cli intent --cancel` refuses a young one. The guard itself is exercised in real time by the Wave 4 test W4-4.
 */
function ageHeldIntent(swapFile, seconds = 400) {
  const sf = JSON.parse(fs.readFileSync(swapFile, "utf8"));
  assert.ok(sf.pending_intent, "the swap file holds a recorded intent to age");
  sf.pending_intent.decided_at -= seconds;
  fs.writeFileSync(swapFile, JSON.stringify(sf, null, 2), { mode: 0o600 });
}

async function reapAll(...procs) {
  for (const p of procs) if (p && p.child && !p.exit) await p.kill();
}

// ------------------------------------------------------------------ CHAOS-1a

test("CHAOS-1a. SIGKILL the instant the node receives the funding transaction (pending_tx + successor line persisted, never accepted): the restart re-sends the same bytes ONCE and settles; no double spend, no stuck lock", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c1a" });
  const stateDir = path.join(world.dir, "exec-state");
  const producer = new W.QuoteProducer(path.join(world.dir, "quotes.json"));
  producer.write();
  let A = null;
  let B = null;
  try {
    const swap = await W.createSwap(world, { index: 0, side: "sell", asset: "ETH" });
    A = await new W.ChaosExecutor(world, { name: "A", stateDir, execExtra: { allowStaleReclaim: true, quotesFile: producer.file } }).spawn();
    await A.call("start");
    await A.call("seed", { swaps: [swap.exec] });

    // The hook runs inside the node's request handler: the request body is fully read, so `swap-cli` has persisted `pending_tx` and written
    // the successor line (both happen BEFORE the first byte is sent). The maker's whole process group dies right there.
    let seen = null;
    world.mock.onSubmit = (method, params) => {
      const intentHex = String(params[0]);
      const hit = world.mock.findPendingByIntent(intentHex);
      seen = { intentHex, persisted: Boolean(hit), txid: hit && hit.pending.txid };
      process.kill(-A.child.pid, "SIGKILL");
      return "hang_after_read";
    };
    await assert.rejects(A.call("tick"), /maker process ended/);
    assert.equal((await A.waitExit()).signal, "SIGKILL");
    world.mock.onSubmit = null;

    // ---- the state a power cut leaves
    assert.ok(seen && seen.persisted, "the node saw the transaction only AFTER the vault had persisted it as pending_tx");
    const v1 = vaultDoc(world);
    assert.equal(v1.pending_tx.intent_hex, seen.intentHex, "the persisted bytes are exactly the bytes that were being sent");
    assert.equal(v1.history.length, 0);
    assert.deepEqual(events(world), ["pre_broadcast"], "the successor opening is in the durable log before the send");
    assert.equal(W.successorLog(world.vault.vaultPath)[0].expected_successor_opening_hex, v1.pending_tx.expected_successor_opening_hex);
    assert.equal(world.mock.submitted.length, 0, "the node never accepted it");
    const st1 = stateOf(stateDir);
    assert.equal(st1.activeSwaps[swap.sid].funding_attempt_kind, "fund_htlc", "the durable attempt marker survived the crash");
    assert.equal(st1.fundedSwapIds[swap.sid], undefined, "nothing was booked as funded");
    assert.equal(fs.existsSync(lockPathOf(stateDir)), true, "the dead maker left its lock file behind");
    // the dead maker holds no flock: a real vault sync takes the shard lock at once and reports the shard busy with the persisted transaction
    const probe = await world.makerAdapters({ rpcTimeoutS: 20 }).mmVaultSync();
    assert.equal(probe.busy_pending_tx, true, "the shard is busy with its persisted pending_tx, not wedged by the dead process");
    assert.equal(vaultDoc(world).pending_tx.intent_hex, seen.intentHex, "and the sync did not touch the pending record");
    const held = JSON.parse((await W.runCheckedAsync(W.SWAP_CLI_BIN, ["intent", swap.prep.swap_file, "--show"])).stdout);
    assert.equal(held.pending_intent.action, "fund_noid", "the REAL swap file holds the decided, never-confirmed fund_noid intent");

    // ---- restart on the same state dir: the stale lock is reclaimed (the old holder is provably dead)
    B = await new W.ChaosExecutor(world, { name: "B", stateDir, execExtra: { allowStaleReclaim: true, quotesFile: producer.file } }).spawn();
    const started = await B.call("start");
    assert.equal(started.started, true);
    assert.equal(started.recoveryPending, true, "the restart knows it has a swap to recover");
    producer.write();
    const poll = await B.call("poll");
    assert.equal(poll.skippedPublish, "recovery_pending", "no new quote is published while a pre-restart swap is being recovered");
    assert.equal(poll.published, 0);

    const exB = W.remoteExec(B);
    const out = await W.driveSwaps(world, exB, { swaps: [swap], producer, maxRounds: 80, deadlineMs: 200_000 });
    assert.equal(out.terminal, true, `settled; last rounds: ${JSON.stringify(out.rounds.slice(-3))}`);
    const stB = exB.state;
    assert.equal(stB.activeSwaps[swap.sid].terminal_phase, "settled");
    assert.equal(stB.fundedSwapIds[swap.sid].txid, v1.pending_tx.txid, "the swap is booked against the transaction that was persisted before the crash");

    // ---- no double spend: ONE transaction, its own bytes, re-sent once
    assert.equal(world.mock.submitted.length, 1, "exactly one transaction was ever accepted");
    assert.equal(world.mock.submitted[0], v1.pending_tx.intent_hex, "the re-sent bytes are the persisted bytes (no second proof, no new transaction)");
    assert.equal(world.mock.count("paranoid_submitTxIntent"), 2, "the request that died with the maker, plus ONE re-send");
    assert.deepEqual(events(world), ["pre_broadcast", "confirmed"], "no second pre_broadcast line: the shard was never spent twice");
    const v2 = assertVaultReconciled(world, 1, "after recovery");
    assert.equal(v2.history[0].txid, v1.pending_tx.txid);

    // ---- no stuck lock, clean shutdown
    await B.call("stop");
    assert.equal((await B.waitExit()).code, 0);
    assert.deepEqual(W.leakedLocks(world.dir), [], "no executor lock, reclaim lock, temp file or held flock left after the clean stop");
    await noStrandedFunds(world, [swap], outcomesOf([swap], stB), "1a");
  } finally {
    await reapAll(A, B);
    await world.stop();
  }
});

// ------------------------------------------------------------------ CHAOS-1b

test("CHAOS-1b. typed NotSent on every submit endpoint, then SIGKILL with the intent still held: the vault rolled pending_tx back (logged), the restart funds exactly once", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c1b" });
  const stateDir = path.join(world.dir, "exec-state");
  let A = null;
  let B = null;
  try {
    const swap = await W.createSwap(world, { index: 0, side: "sell", asset: "ETH" });
    const closed = await closedLoopbackUrl(); // nothing listens: connect refused = strictly before the first request byte = RpcError::NotSent
    A = await new W.ChaosExecutor(world, { name: "A", stateDir, adapterExtra: { submitRpcs: [closed] }, execExtra: { allowStaleReclaim: true } }).spawn();
    await A.call("start");
    await A.call("seed", { swaps: [swap.exec] });
    const t = await A.call("tick");
    assert.match(JSON.stringify(t.results), /fund_noid_refused|not_sent|rolled_back/, `the maker saw the typed refusal: ${JSON.stringify(t.results)}`);
    await A.kill(); // power cut right after the failed send
    assert.equal(A.exit.signal, "SIGKILL");

    assert.equal(vaultDoc(world).pending_tx, null, "rolled back: a restarting maker is never locked out of its own shard");
    assert.deepEqual(events(world), ["pre_broadcast", "rolled_back_not_sent"], "both the persist and the rollback are in the durable log");
    assert.equal(world.mock.count("paranoid_submitTxIntent"), 0, "nothing ever reached a node");
    assert.equal(world.mock.submitted.length, 0);
    assert.equal(stateOf(stateDir).fundedSwapIds[swap.sid], undefined, "no tombstone was burnt by a transaction that never left");

    ageHeldIntent(swap.prep.swap_file);

    B = await new W.ChaosExecutor(world, { name: "B", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    await B.call("start");
    const exB = W.remoteExec(B);
    const out = await W.driveSwaps(world, exB, { swaps: [swap], maxRounds: 80, deadlineMs: 200_000 });
    assert.equal(out.terminal, true, `settled; last rounds: ${JSON.stringify(out.rounds.slice(-4))}`);
    const stB = exB.state;
    assert.equal(stB.activeSwaps[swap.sid].terminal_phase, "settled");
    assert.equal(world.mock.submitted.length, 1, "funded exactly once");
    assert.deepEqual(events(world), ["pre_broadcast", "rolled_back_not_sent", "pre_broadcast", "confirmed"]);
    assertVaultReconciled(world, 1, "1b");
    await B.call("stop");
    await B.waitExit();
    assert.deepEqual(W.leakedLocks(world.dir), []);
    await noStrandedFunds(world, [swap], outcomesOf([swap], stB), "1b");
  } finally {
    await reapAll(A, B);
    await world.stop();
  }
});

// ------------------------------------------------------------------ CHAOS-2

/** Shared by 2a / 2b: a buy-noid swap whose maker is SIGKILLed the instant the real `live.js lock` returned. */
async function crashAfterLock(world, asset, { stateDir, takerReveals }) {
  const swap = await W.createSwap(world, { index: 0, side: "buy", asset });
  const A = await new W.ChaosExecutor(world, { name: "A", stateDir, crashAfter: "lockCounter", execExtra: { allowStaleReclaim: true } }).spawn();
  await A.call("start");
  await A.call("seed", { swaps: [swap.exec] });
  const exA = W.remoteExec(A);
  const bots = [takerReveals ? new W.BuyTakerBot(world, swap, { holder: null }, world.makerAdapters({ live: false, vaultPath: undefined, spendingWallet: undefined })) : { done: false, swap, step: async () => {} }];
  const out = await W.driveSwaps(world, exA, { swaps: [swap], bots, maxRounds: 60, deadlineMs: 120_000, stopOnTickError: true });
  return { swap, A, out };
}

const erc20Units = (asset) => (asset === "ETH" ? W.ETH_AMOUNT_WEI : W.ERC20_UNITS);
const heldByContract = (world, asset) => (asset === "ETH" ? world.ethBalance(world.contracts.eth) : world.tokenBalance(asset, world.contracts.erc20));

test("CHAOS-2a. SIGKILL right after the real ETH lock was mined, before the executor booked it: the restart does not lock twice, the taker reveals, the maker claims the NOID, settled", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c2a" });
  const stateDir = path.join(world.dir, "exec-state");
  let A = null;
  let B = null;
  try {
    const crashed = await crashAfterLock(world, "ETH", { stateDir, takerReveals: true });
    A = crashed.A;
    const { swap, out } = crashed;
    assert.equal(out.died, true, `the maker died inside lockCounter; rounds: ${JSON.stringify(out.rounds.slice(-3))}`);
    assert.equal((await A.waitExit()).signal, "SIGKILL");

    // the lock is ON the chain, the executor knows nothing about it
    assert.equal(await heldByContract(world, "ETH"), W.ETH_AMOUNT_WEI, "the maker's ETH sits in the HTLC");
    const makerNonce = BigInt(await world.hh.rpc("eth_getTransactionCount", [world.addrs.makerEth, "latest"]));
    assert.equal(makerNonce, 1n, "one lock transaction so far");
    const st1 = stateOf(stateDir);
    assert.equal(st1.fundedSwapIds[swap.sid], undefined, "the lock was never booked (no tombstone)");
    assert.equal(st1.activeSwaps[swap.sid].counter_lock_txid, null);
    assert.equal(st1.activeSwaps[swap.sid].funding_attempt_kind, "lock_counter", "only the attempt marker reached the disk");

    B = await new W.ChaosExecutor(world, { name: "B", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    assert.equal((await B.call("start")).recoveryPending, true);
    const exB = W.remoteExec(B);
    const out2 = await W.driveSwaps(world, exB, { swaps: [swap], maxRounds: 80, deadlineMs: 200_000 });
    assert.equal(out2.terminal, true, `settled; last rounds: ${JSON.stringify(out2.rounds.slice(-4))}`);
    const stB = exB.state;
    assert.equal(stB.activeSwaps[swap.sid].terminal_phase, "settled");
    assert.ok(stB.fundedSwapIds[swap.sid], "the restart booked the lock the dead maker had sent");
    assert.equal(BigInt(await world.hh.rpc("eth_getTransactionCount", [world.addrs.makerEth, "latest"])), 1n, "the maker never locked a second time");
    assert.equal(world.mock.submitted.length, 1, "exactly one NOID claim submitted");
    await B.call("stop");
    await B.waitExit();
    assert.deepEqual(W.leakedLocks(world.dir), []);
    await noStrandedFunds(world, [swap], outcomesOf([swap], stB), "2a");
  } finally {
    await reapAll(A, B);
    await world.stop();
  }
});

test("CHAOS-2b. SIGKILL right after the USDT approve + newLock, the taker never reveals: the maker refunds the tokens after the timelock; zero funds stranded", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c2b" });
  const stateDir = path.join(world.dir, "exec-state");
  let A = null;
  let B = null;
  try {
    const before = await world.tokenBalance("USDT", world.addrs.makerEth);
    const crashed = await crashAfterLock(world, "USDT", { stateDir, takerReveals: false });
    A = crashed.A;
    const { swap, out } = crashed;
    assert.equal(out.died, true, `the maker died inside lockCounter; rounds: ${JSON.stringify(out.rounds.slice(-3))}`);
    assert.equal((await A.waitExit()).signal, "SIGKILL");
    assert.equal(await heldByContract(world, "USDT"), W.ERC20_UNITS, "the maker's USDT sits in the HTLC");
    assert.equal(await world.tokenBalance("USDT", world.addrs.makerEth), before - W.ERC20_UNITS);
    assert.equal(stateOf(stateDir).fundedSwapIds[swap.sid], undefined, "never booked");

    B = await new W.ChaosExecutor(world, { name: "B", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    await B.call("start");
    const exB = W.remoteExec(B);
    const idle = { done: false, swap, step: async () => {} }; // the taker is gone: she never reveals
    // let the restart see its own lock (it books it, it does not repeat it) ...
    const watch = await W.driveSwaps(world, exB, { swaps: [swap], bots: [idle], maxRounds: 6 });
    assert.equal(watch.terminal, false, `still waiting for the taker; ${JSON.stringify({ sw: exB.state.activeSwaps[swap.sid], rounds: watch.rounds })}`.slice(0, 3000));
    assert.ok(exB.state.fundedSwapIds[swap.sid], "the restart booked the lock that was already on the chain");
    assert.equal(await heldByContract(world, "USDT"), W.ERC20_UNITS, "still exactly one lock");
    // ... then the timelock runs out and the maker takes the tokens back
    await world.hh.rpc("evm_increaseTime", [24 * 3600]);
    await world.hh.rpc("evm_mine", []);
    const out2 = await W.driveSwaps(world, exB, { swaps: [swap], bots: [idle], maxRounds: 40, deadlineMs: 150_000 });
    const stB = exB.state;
    assert.equal(out2.terminal, true, `refunded; swap ${JSON.stringify({ phase: stB.activeSwaps[swap.sid].phase, t: stB.activeSwaps[swap.sid].terminal_phase })}; last rounds: ${JSON.stringify(out2.rounds.slice(-4))}`);
    assert.notEqual(stB.activeSwaps[swap.sid].terminal_phase, "settled", "a swap nobody claimed does not settle");
    assert.equal(await heldByContract(world, "USDT"), 0n, "the HTLC is empty again");
    assert.equal(await world.tokenBalance("USDT", world.addrs.makerEth), before, "the maker has every USDT unit back");
    assert.equal(world.mock.submitted.length, 0, "no NOID was claimed: the taker's NOID is hers to refund");
    await B.call("stop");
    await B.waitExit();
    assert.deepEqual(W.leakedLocks(world.dir), []);
    await noStrandedFunds(world, [swap], outcomesOf([swap], stB), "2b");
  } finally {
    await reapAll(A, B);
    await world.stop();
  }
});

// ------------------------------------------------------------------ CHAOS-3

test("CHAOS-3. truncated / garbage trailing line of <vault>.successors.jsonl: fail closed (nothing funded or appended), the executor halts with a clear operator error, the halt survives a SIGKILL restart, and the maker resumes after the repair", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c3" });
  const stateDir = path.join(world.dir, "exec-state");
  const logPath = logPathOf(world);
  let A = null;
  let B = null;
  let C = null;
  let D = null;
  try {
    // ---- swap #1 settles normally: the log now holds a pre_broadcast and a confirmed line
    const swap1 = await W.createSwap(world, { index: 0, side: "sell", asset: "ETH" });
    A = await new W.ChaosExecutor(world, { name: "A", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    await A.call("start");
    await A.call("seed", { swaps: [swap1.exec] });
    const out1 = await W.driveSwaps(world, W.remoteExec(A), { swaps: [swap1], maxRounds: 60, deadlineMs: 150_000 });
    assert.equal(out1.terminal, true, JSON.stringify(out1.rounds.slice(-3)));
    await A.call("stop");
    await A.waitExit();
    assert.deepEqual(events(world), ["pre_broadcast", "confirmed"]);
    const intact = fs.readFileSync(logPath);
    assert.equal(intact[intact.length - 1], 0x0a, "a healthy log ends with a newline");

    // ---- the crash tears the LAST line apart (a partial write of the confirmed line)
    const torn = intact.subarray(0, intact.length - 41);
    fs.writeFileSync(logPath, torn, { mode: 0o600 });
    const swap2 = await W.createSwap(world, { index: 1, side: "sell", asset: "ETH" });
    const submittedBefore = world.mock.submitted.length;

    // The CLI itself: a damaged recovery log stops the vault operations (nothing persisted, nothing sent, nothing appended).
    const cliRead = world.makerAdapters();
    await assert.rejects(cliRead.mmVaultSync(), (e) => {
      assert.match(e.message, /successor log/i, "the operator error names the damaged file");
      assert.match(e.message, /truncated|does not end|not a valid/i, "and what is wrong with it");
      assert.match(e.message, /repair|archive|restore|inspect/i, "and what to do");
      return true;
    });
    assert.deepEqual(fs.readFileSync(logPath), torn, "a refused sync leaves the damaged log byte-for-byte as it is");

    // The maker: a restart on this damaged vault halts after its error budget, funds nothing, burns nothing.
    B = await new W.ChaosExecutor(world, { name: "B", stateDir, execExtra: { allowStaleReclaim: true, fundingRefusalMax: 2, fundingRefusalRetryBaseS: 0, limits: { ...W.LIMITS, maxConsecutiveErrors: 2 } } }).spawn();
    const startedB = await B.call("start");
    assert.equal(startedB.started, true);
    await B.call("seed", { swaps: [swap2.exec] });
    const ticks = [];
    for (let i = 0; i < 5; i++) ticks.push(await B.call("tick"));
    const stB = stateOf(stateDir);
    assert.equal(stB.halted, true, `the executor halted; ticks: ${JSON.stringify(ticks.map((t) => [t.ok, t.errors, t.halted, t.results.map((r) => r.dispatched || r.error || r.skipped)]))}`);
    assert.match(stB.haltReasons.join(" | "), /successor log/i, "the halt reason is the operator's error, not a generic breaker");
    assert.equal(stB.fundedSwapIds[swap2.sid], undefined, "no tombstone burnt: nothing was funded");
    assert.equal(world.mock.submitted.length, submittedBefore, "no transaction was sent");
    assert.equal(vaultDoc(world).pending_tx, null, "nothing was persisted");
    assert.deepEqual(fs.readFileSync(logPath), torn, "nothing was appended onto the torn line");
    // a direct fund-htlc is refused too (this is the line that used to glue a new record onto the fragment)
    // (swap-cli answers a refusal that happened before anything was persisted with exit 0 and a typed status, N-3; either shape is a refusal)
    const direct = await world.makerAdapters().fundHtlc({ bundleFile: swap2.prep.bundle_file, live: true }).then((r) => r, (e) => ({ status: "refused_before_persist", refused_reason: e.message }));
    assert.equal(direct.status, "refused_before_persist", `a direct fund-htlc is refused: ${JSON.stringify(direct).slice(0, 400)}`);
    assert.match(String(direct.refused_reason), /successor log/i);
    assert.equal(vaultDoc(world).pending_tx, null);
    assert.deepEqual(fs.readFileSync(logPath), torn);

    // ---- SIGKILL, restart: the halt is on disk and holds
    await B.kill();
    C = await new W.ChaosExecutor(world, { name: "C", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    const startedC = await C.call("start");
    assert.equal(startedC.halted, true, "a restarted maker is still halted");
    for (let i = 0; i < 2; i++) await C.call("tick");
    assert.equal(world.mock.submitted.length, submittedBefore);
    assert.deepEqual(fs.readFileSync(logPath), torn);

    // ---- the other damage shape: a COMPLETE but garbage trailing line
    await C.kill();
    fs.writeFileSync(logPath, Buffer.concat([intact, Buffer.from("this is not a record\n")]), { mode: 0o600 });
    await assert.rejects(world.makerAdapters().mmVaultSync(), /successor log.*line \d+|line \d+.*successor log/is);

    // ---- repair by the operator (the restored file), clear the latch, resume
    fs.writeFileSync(logPath, intact, { mode: 0o600 });
    ageHeldIntent(swap2.prep.swap_file); // the engine recorded swap #2's fund_noid intent while the maker could not fund
    const summary = stateStore.clearExecutorHalt(stateDir, { allowStaleReclaim: true });
    assert.equal(summary.wasHalted, true);
    assert.equal(summary.cleared, true);
    D = await new W.ChaosExecutor(world, { name: "D", stateDir, execExtra: { allowStaleReclaim: true } }).spawn();
    assert.equal((await D.call("start")).halted, false);
    const exD = W.remoteExec(D);
    const out2 = await W.driveSwaps(world, exD, { swaps: [swap2], maxRounds: 80, deadlineMs: 200_000 });
    assert.equal(out2.terminal, true, `settled after the repair; last rounds: ${JSON.stringify(out2.rounds.slice(-3))}`);
    assert.equal(exD.state.activeSwaps[swap2.sid].terminal_phase, "settled");
    assert.equal(world.mock.submitted.length, submittedBefore + 1, "swap #2 funded exactly once, after the repair");
    assert.deepEqual(events(world), ["pre_broadcast", "confirmed", "pre_broadcast", "confirmed"]);
    assertVaultReconciled(world, 2, "3");
    await D.call("stop");
    await D.waitExit();
    assert.deepEqual(W.leakedLocks(world.dir), []);
    await noStrandedFunds(world, [swap1, swap2], { ...outcomesOf([swap1], stateOf(stateDir)), ...outcomesOf([swap2], exD.state) }, "3");
  } finally {
    await reapAll(A, B, C, D);
    await world.stop();
  }
});

// ------------------------------------------------------------------ CHAOS-4

const SOAK_PLAN = [
  { side: "sell", asset: "ETH" },
  { side: "buy", asset: "USDT" },
  { side: "sell", asset: "USDC" },
  { side: "buy", asset: "ETH" },
  { side: "sell", asset: "USDT" },
  { side: "buy", asset: "USDC" },
  { side: "sell", asset: "ETH" },
  { side: "buy", asset: "ETH" },
];

test("CHAOS-4. soak: eight interleaved sell-noid / buy-noid swaps over ETH, USDT and USDC in ONE executor with the quote producer active: zero leaked locks, zero duplicate swap ids, exact reconciliation on both chains, clean shutdown", { skip: SKIP, timeout: TIMEOUT }, async () => {
  const world = await W.createWorld({ tag: "c4" });
  const stateDir = path.join(world.dir, "exec-state");
  const producer = new W.QuoteProducer(path.join(world.dir, "quotes.json"));
  const relay = relayStub();
  const alerts = [];
  let exec = null;
  try {
    exec = new MakerExecutor({
      ...W.executorOptions(world, stateDir, { quotesFile: producer.file }),
      nostrSecret: N.generateSecretKey(),
      relay,
      adapters: world.makerAdapters(),
    });
    exec.on("error", () => {});
    exec.on("alert", (a) => alerts.push(a));
    await exec.start();
    const scheduler = W.makeScheduler(world, exec, SOAK_PLAN, { everyRounds: 2 });
    const out = await W.driveSwaps(world, exec, { scheduler, producer, maxRounds: 200, deadlineMs: 520_000 });
    const swaps = out.swaps;
    const failedRounds = out.rounds.filter((r) => r.errors > 0 || r.botErrors.length > 0);
    assert.deepEqual(failedRounds.map((r) => ({ r: r.r, e: r.errors, ticks: r.ticks, bots: r.botErrors })).slice(0, 3), [], "no tick or taker error in the whole soak");
    assert.equal(swaps.length, SOAK_PLAN.length, "every planned swap was admitted");
    assert.equal(out.terminal, true, `all terminal; last rounds ${JSON.stringify(out.rounds.slice(-3))}`);

    // ---- identity: no swap id twice, every swap settled, every funding / lock booked exactly once
    const ids = swaps.map((s) => s.sid);
    assert.equal(new Set(ids).size, ids.length, "zero duplicate swapIds");
    assert.equal(new Set(swaps.map((s) => s.prep.hashlock)).size, ids.length, "zero duplicate hashlocks");
    const st = exec.state;
    for (const s of swaps) assert.equal(st.activeSwaps[s.sid].terminal_phase, "settled", `${s.tag} settled`);
    assert.equal(Object.keys(st.fundedSwapIds).length, ids.length, "one funding tombstone per swap, no more");
    assert.deepEqual(Object.keys(st.fundedSwapIds).sort(), [...ids].sort());
    const txids = Object.values(st.fundedSwapIds).map((f) => f.txid).filter(Boolean);
    assert.equal(new Set(txids).size, txids.length, "no transaction id booked twice");
    assert.equal(Object.keys(st.fundedHashlocks).length, ids.length);

    // ---- the quote producer was active the whole time and never halted the maker
    assert.ok(relay.sent.length > 0, "quotes were published to the relay");
    assert.equal(st.halted, false);
    assert.deepEqual(alerts, [], "no operator alert");
    assert.ok(out.rounds.every((r) => r.quotes && r.quotes.ok === true), "every quote poll succeeded");
    assert.ok(Object.values(st.quoteMap).some((q) => q.status === "open"), "quotes are open while the maker is up");

    // ---- exact reconciliation: NOID (the shard) and Ethereum (every party, both contracts, both tokens)
    const sells = swaps.filter((s) => s.side === "sell").length;
    assertVaultReconciled(world, sells, "soak");
    const buys = swaps.length - sells;
    assert.equal(world.mock.submitted.length, sells + buys, "one NOID transaction per swap: a vault funding (sell) or a claim (buy)");
    assert.equal(new Set(world.mock.submitted).size, world.mock.submitted.length, "no transaction accepted twice");
    await noStrandedFunds(world, swaps, outcomesOf(swaps, st), "soak");

    // ---- clean shutdown: quotes withdrawn, lock released, nothing left behind
    await exec.stop({ withdrawQuotes: true });
    assert.equal(exec.status().started, false);
    assert.equal(Object.values(exec.state.quoteMap).filter((q) => q.status === "open").length, 0, "every quote withdrawn on shutdown");
    assert.equal(fs.existsSync(lockPathOf(stateDir)), false, "the executor lock is released");
    assert.deepEqual(W.leakedLocks(world.dir), [], "zero leaked locks: no executor / reclaim lock, no held flock, no temp file");
    exec = null;
    // and a fresh process can take the state dir at once (no stale lock to reclaim)
    const again = new MakerExecutor({ ...W.executorOptions(world, stateDir), nostrSecret: N.generateSecretKey(), relay, adapters: world.makerAdapters() });
    again.on("error", () => {});
    await again.start();
    assert.equal(again.status().activeSwaps, 0);
    await again.stop();
  } finally {
    if (exec) await exec.stop().catch(() => {});
    await world.stop();
  }
});
