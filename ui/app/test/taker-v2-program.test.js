"use strict";
// The program's callbacks of the v2 taker (lib/board/taker-v2-program.js) over a fake swap set and fake executors: only a take's own folder, one join per
// folder, a join that finds the swap file already made reports it, a signature is given out only for the hand-over's very text, and the readiness /
// outcome rules (nothing_funded true only on a clean reading).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const firststeps = require("../lib/firststeps");
const { createTakerV2Program, digestOf } = require("../lib/board/taker-v2-program");

const RUN = "ab".repeat(16);
const OTHER = "cd".repeat(16);
const ADDR = "0x" + "4b".repeat(20);
const D = "ef".repeat(32);
const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function setup(t, o = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-tv2p-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runs = [];
  const mk = (id, origin) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const swap = {
      id,
      dir,
      origin,
      facts: { role: "bob", phase: null, in_contract: false, unstarted: false, active: false },
      settingsSource: { load: () => ({ ok: true, settings: { role: "bob", amount_wei: "5", eth_token_amount: undefined } }) },
      runner: { walletStatus: {}, mayHaveSentIds: () => [], readRunFn: () => ({}), cfg: { runDirs: [dir] } },
      autopilot: { approvalState: () => ({ in_force: true }), readFile: () => ({ exists: true }), turnOff: () => (swap.turnedOff = (swap.turnedOff || 0) + 1) },
      executor: {
        calls: [],
        run: async (entry, x) => {
          swap.executor.calls.push(entry.id);
          const f = swap.answers[entry.id];
          return typeof f === "function" ? f(x) : f || { code: 0, stdout: "" };
        },
      },
      answers: {},
    };
    runs.push(swap);
    return swap;
  };
  const take = mk(RUN, { take_id: "11".repeat(32) });
  const plain = mk(OTHER, null);
  const swapSet = {
    get: (id) => runs.find((s) => s.id === id) || null,
    originOf: (s) => s.origin,
    findByTakeId: (id) => runs.find((s) => s.origin && s.origin.take_id === id) || null,
    facts: (s) => ({ ...s.facts }),
    emitStake: () => {},
    create: () => {
      throw new Error("not in these tests");
    },
  };
  const clock = { ms: 1_800_000_000_000 };
  const cb = createTakerV2Program({ swapSet, readTip: async () => o.tip ?? 280000, now: () => clock.ms, walletRetryMs: 0 });
  return { cb, take, plain, clock, swapSet };
}
const writeAddr = (s) => fs.writeFileSync(path.join(s.dir, "wallet-addresses.txt"), `ROLE=bob\nBOB_ETH=${ADDR}\n`);
const writeSwap = (s) => {
  fs.mkdirSync(path.join(s.dir, "bob"), { recursive: true });
  fs.writeFileSync(path.join(s.dir, "bob", "bob.swap.json"), "{}\n");
};

test("TS-PC1: a folder no take made is refused by every callback; a bad run id too", async (t) => {
  const { cb, plain } = setup(t);
  for (const [name, args] of [["readRun", []], ["walletSetup", []], ["signMessage", ["addresses", "no1d-swap-v2 addresses\nx"]], ["joinedDigest", []], ["writeBundle", ["{}"]], ["join", []], ["readiness", []], ["outcome", []]]) {
    await assert.rejects(cb[name](plain.id, ...args), { code: "NOT_A_TAKE" }, name);
    await assert.rejects(cb[name]("../x", ...args), { code: "BAD_RUN" }, name);
  }
  assert.equal(plain.executor.calls.length, 0, "no step ran");
  // P2-4: a take whose folder lost its origin reads its outcome as it is (a read only); a bad run id is still refused
  plain.facts = { ...plain.facts, phase: "refunded" };
  assert.equal(await cb.outcome(plain.id, { originLost: true }), "refunded");
  await assert.rejects(cb.outcome("../x", { originLost: true }), { code: "BAD_RUN" });
  await assert.rejects(cb.outcome("0f".repeat(16), { originLost: true }), { code: "NO_RUN" });
  await assert.rejects(cb.outcome(plain.id, { originLost: "yes" }), { code: "NOT_A_TAKE" }, "only the exact flag");
  assert.equal(plain.executor.calls.length, 0, "still no step ran");
});

test("TS-PC2: one join per folder: concurrent callers share one run; exit 3 (the swap file exists) reports its digest, never a second join", async (t) => {
  const { cb, take } = setup(t);
  let release;
  const gate = new Promise((r) => (release = r));
  take.answers.join = async () => {
    await gate;
    writeSwap(take);
    return { code: 0, stdout: `  | tool line\n  | bundle digest: ${"00".repeat(32)}\nbundle digest: ${D}\n` };
  };
  const a = cb.join(RUN);
  const b = cb.join(RUN);
  await new Promise((r) => setImmediate(r));
  release();
  assert.deepEqual(await a, { exit_code: 0, digest: D });
  assert.deepEqual(await b, { exit_code: 0, digest: D });
  assert.equal(take.executor.calls.filter((x) => x === "join").length, 1, "one join step");
  // a later join of the same folder (a restart lost the answer): the step refuses with 3, the digest is read
  take.answers.join = { code: 3, stdout: "" };
  take.answers["board-digest-bob"] = { code: 0, stdout: `board-digest: role bob\nboard-digest: digest ${D}\n` };
  assert.deepEqual(await cb.join(RUN), { exit_code: 0, digest: D });
  // two different digests: none
  take.answers["board-digest-bob"] = { code: 0, stdout: `board-digest: digest ${D}\nboard-digest: digest ${"aa".repeat(32)}\n` };
  await assert.rejects(cb.joinedDigest(RUN), { code: "DIGEST" });
  // a refused step is a failed join, not an exit code
  fs.rmSync(path.join(take.dir, "bob"), { recursive: true });
  take.answers.join = { code: null, refused: true, stdout: "" };
  assert.deepEqual(await cb.join(RUN), { failed: true });
  assert.equal(digestOf(`  | bundle digest: ${D}`), null, "a passed-on tool line never counts");
});

test("TS-PC3: a signature is given out only when the folder's text is the hand-over's text, byte for byte", async (t) => {
  const { cb, take } = setup(t);
  const text = "no1d-swap-v2 addresses\nline";
  const sig = "0x" + "12".repeat(65);
  take.answers["taker-sign-addresses"] = { code: 0, stdout: `taker-sign: text-sha256 ${sha(text)}\ntaker-sign: signature ${sig}\n` };
  assert.equal(await cb.signMessage(RUN, "addresses", text), sig);
  await assert.rejects(cb.signMessage(RUN, "addresses", text + " "), { code: "TEXT_MISMATCH" });
  await assert.rejects(cb.signMessage(RUN, "checked", text), { code: "BAD_TEXT" }, "the purpose and the text agree");
  await assert.rejects(cb.signMessage(RUN, "other", text), { code: "BAD_PURPOSE" });
  take.answers["taker-sign-addresses"] = { code: 1, stdout: "" };
  await assert.rejects(cb.signMessage(RUN, "addresses", text), { code: "SIGN_FAILED" });
});

test("TS-PC3b: recordCheck records the program's own check (line match + an audit line naming the digest) only when the check line is the first 16 digits of the matched digest; once", async (t) => {
  const { cb, take } = setup(t);
  const audit = [];
  take.audit = { append: (l) => audit.push(l) };
  const DIG = "b4271c7f3ea51fe7" + "0c".repeat(24);
  writeSwap(take);
  fs.writeFileSync(path.join(take.dir, "join-new-bob.out"), `bundle check: ${DIG.slice(0, 16)} ok\nbundle digest: ${DIG}\n`);
  // a digest whose first 16 digits are not the join's check line: no record
  assert.equal(await cb.recordCheck(RUN, "9".repeat(64)), false);
  assert.equal(await cb.recordCheck(RUN, "not hex"), false);
  assert.equal(firststeps.readLineMatch(take.dir), null);
  assert.equal(audit.length, 0);
  // the join's own line for this digest: recorded once
  assert.equal(await cb.recordCheck(RUN, DIG), true);
  assert.equal(await cb.recordCheck(RUN, DIG), true);
  assert.deepEqual(firststeps.lineMatchFor(take.dir, "bob"), { hex: DIG.slice(0, 16), at: 1_800_000_000 });
  assert.equal(audit.length, 1, "one audit line");
  assert.equal(audit[0].action, "check-line");
  assert.match(audit[0].result, /checked by the program/);
  assert.equal(audit[0].detail, `${DIG.slice(0, 16)}; bundle digest ${DIG}`);
});

test("TS-PC4: nothing_funded is true only on a clean reading; outcome maps Bob's ended phases and ends a take that never joined only when nothing was funded", async (t) => {
  const { cb, take, clock } = setup(t);
  // no swap key yet: nothing can have been sent
  assert.equal((await cb.readiness(RUN)).nothingFunded, true);
  assert.equal(await cb.outcome(RUN), "aborted");
  // a swap key and no reading: one wallet-status read of its own; unreadable -> unknown, and not read again within 20 s
  writeAddr(take);
  take.answers["wallet-status-bob"] = { code: 1, stdout: "" };
  assert.equal((await cb.readiness(RUN)).nothingFunded, "unknown");
  assert.equal(await cb.outcome(RUN), null);
  assert.equal(take.executor.calls.filter((x) => x === "wallet-status-bob").length, 1, "throttled");
  // a fresh zero reading of the same address: true; a balance: false
  take.runner.walletStatus.bob = { at_ms: clock.ms, ok: true, eth: { address: ADDR, balance_wei: "0", covered: false, key_checked: true }, token: null };
  assert.deepEqual(await cb.readiness(RUN), { depositCovered: false, approvalInForce: true, nothingFunded: true });
  take.runner.walletStatus.bob = { at_ms: clock.ms, ok: true, eth: { address: ADDR, balance_wei: "7", covered: true, key_checked: true }, token: null };
  assert.deepEqual(await cb.readiness(RUN), { depositCovered: true, approvalInForce: true, nothingFunded: false });
  assert.equal(await cb.outcome(RUN), null);
  // another address's reading, or a stale one: unknown
  take.runner.walletStatus.bob = { at_ms: clock.ms, ok: true, eth: { address: "0x" + "99".repeat(20), balance_wei: "0", covered: false, key_checked: true }, token: null };
  assert.equal((await cb.readiness(RUN)).nothingFunded, "unknown");
  take.runner.walletStatus.bob = { at_ms: clock.ms - 121_000, ok: true, eth: { address: ADDR, balance_wei: "0", covered: false, key_checked: true }, token: null };
  assert.equal((await cb.readiness(RUN)).nothingFunded, "unknown");
  // a possible send or a lock record: false, whatever the balance says
  take.runner.walletStatus.bob = { at_ms: clock.ms, ok: true, eth: { address: ADDR, balance_wei: "0", covered: false, key_checked: true }, token: null };
  take.runner.mayHaveSentIds = () => ["lock"];
  assert.equal((await cb.readiness(RUN)).nothingFunded, false);
  take.runner.mayHaveSentIds = () => [];
  take.facts.in_contract = true;
  assert.equal((await cb.readiness(RUN)).nothingFunded, false);
  take.facts.in_contract = false;
  // joined: Bob's ended phases decide; a running swap is no outcome
  writeSwap(take);
  for (const [phase, out] of [["done", "settled"], ["refunded", "refunded"], ["aborted", "aborted"], ["locked", null], [null, null]]) {
    take.facts.phase = phase;
    assert.equal(await cb.outcome(RUN), out, String(phase));
  }
  // revoke only on a clean "nothing funded"
  take.facts.phase = null;
  assert.deepEqual(await cb.revokeUnstarted(RUN, { nothingFunded: "unknown" }), { ok: true, revoked: false });
  assert.deepEqual(await cb.revokeUnstarted(RUN, { nothingFunded: true }), { ok: true, revoked: true });
  take.runner.walletStatus.bob.eth.balance_wei = "1";
  assert.deepEqual(await cb.revokeUnstarted(RUN, { nothingFunded: true }), { ok: true, revoked: false }, "the program reads again before it revokes");
});

test("TS-PC5: the bundle is written once; the same text again is a no-op; a different text after the join is refused", async (t) => {
  const { cb, take } = setup(t);
  await cb.writeBundle(RUN, "one");
  await cb.writeBundle(RUN, "one");
  await cb.writeBundle(RUN, "two");
  assert.equal(fs.readFileSync(path.join(take.dir, "board", "taker-bundle.json"), "utf8"), "two", "before the join it may be replaced");
  writeSwap(take);
  await cb.writeBundle(RUN, "two");
  await assert.rejects(cb.writeBundle(RUN, "three"), { code: "BUNDLE_CHANGED" });
  fs.rmSync(path.join(take.dir, "board", "taker-bundle.json"));
  fs.symlinkSync(path.join(take.dir, "wallet-addresses.txt"), path.join(take.dir, "board", "taker-bundle.json"));
  await assert.rejects(cb.writeBundle(RUN, "two"), { code: "BAD_BUNDLE" });
});

test("TS-PC6: the swap key is made here only, once: Set up, then the wallet setup; a refused step is tried again a counted number of times; an address on file is the answer", async (t) => {
  const { cb, take } = setup(t);
  const deployBlock = () => fs.writeFileSync(path.join(take.dir, "eth-deploy-block.txt"), "123\n");
  // a fresh folder: Set up, then the wallet setup; two callers share the one run
  take.answers.setup = () => (deployBlock(), { code: 0, stdout: "" });
  take.answers["wallet-setup-bob"] = () => (writeAddr(take), { code: 0, stdout: "" });
  const [a, b] = await Promise.all([cb.walletSetup(RUN), cb.walletSetup(RUN)]);
  assert.deepEqual(a, { bob_counter_addr: ADDR });
  assert.deepEqual(b, a);
  assert.deepEqual(take.executor.calls, ["setup", "wallet-setup-bob"]);
  // a restart with the address on file runs nothing
  take.executor.calls.length = 0;
  assert.deepEqual(await cb.walletSetup(RUN), { bob_counter_addr: ADDR });
  assert.deepEqual(take.executor.calls, []);
  // a wallet setup refused once (the runner held another action) is tried again
  fs.rmSync(path.join(take.dir, "wallet-addresses.txt"));
  let refusals = 1;
  take.answers["wallet-setup-bob"] = () => (refusals-- > 0 ? { code: 1, stdout: "busy" } : (writeAddr(take), { code: 0, stdout: "" }));
  assert.deepEqual(await cb.walletSetup(RUN), { bob_counter_addr: ADDR });
  assert.deepEqual(take.executor.calls, ["wallet-setup-bob", "wallet-setup-bob"], "Set up is not run again: its file is there");
  // always refused (or an exit 0 that makes no address): a counted end, never a loop
  for (const answer of [{ code: 2, stdout: "" }, { code: 0, stdout: "" }]) {
    fs.rmSync(path.join(take.dir, "wallet-addresses.txt"), { force: true });
    take.executor.calls.length = 0;
    take.answers["wallet-setup-bob"] = answer;
    await assert.rejects(cb.walletSetup(RUN), (e) => e.code === "WALLET_SETUP" && /wallet setup exit/.test(e.message));
    assert.equal(take.executor.calls.length, 4, "the wallet setup and three more tries, no more");
  }
});
