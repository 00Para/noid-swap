"use strict";
// TakerV2Manager (lib/board/taker-v2.js): the program's side of a v2 take, run against a real RelayPool on the in-process fake relays (wss:// URLs), the
// real sealed take store, and a test maker built on the real HandoverV2 maker machine (it verifies Bob's real EIP-191 signatures and the take's real
// 18-bit proof of work). The program's own steps (run folder, wallet, join, readiness, outcome) are fakes that count their calls.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const N = require("../lib/board/note");
const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const TT = require("../lib/taker-terms");
const takerOrigin = require("../lib/board/taker-origin");
const S = require("../lib/board/taker-v2-store");
const TV = require("../lib/board/taker-v2");
const PS = require("../lib/programsettings");
const rs = require("../lib/runsettings");
const sealed = require("../../../desktop/lib/sealed");
const { RelayPool } = require("../lib/board/relay");
const { SwapSet } = require("../lib/swapset");
const { keccak256 } = require("../lib/keccak");
const { toChecksum } = require("../lib/walletrun");
const { secp256k1 } = require("../vendor");
const { FakeNetwork, until } = require("./board-fake-relay");
const { noidAddress, ALICE_NOID, BOB_NOID } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const TIP = 280_000;
const URLS = ["wss://relay-one.example.com", "wss://relay-two.example.org"];
const MAKER_ETH = toChecksum("0x" + "11".repeat(20));
const ALICE_SWAP_ETH = toChecksum("0x" + "33".repeat(20));
const ALICE_SWAP_NOID = noidAddress(0xd4);
const BOB_PAYOUT = toChecksum("0x" + "2a".repeat(20));
const RUN_KEY = crypto.randomBytes(32);
const formSet = Object.create(SwapSet.prototype);
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const LIMITS = { readyPollS: 0, outcomePollS: 0, outboxRetryS: 1 };
const WAIT = 20_000;

// ---------------------------------------------------------------- keys and signatures

function ethKey(label) {
  const priv = crypto.createHash("sha256").update(`taker-v2-test:${label}`).digest();
  const pub = secp256k1.getPublicKey(priv, false).slice(1);
  return { priv, address: toChecksum("0x" + keccak256(pub).subarray(12).toString("hex")) };
}
function signEip191(text, priv) {
  const msg = Buffer.from(text, "utf8");
  const digest = keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, "ascii"), msg]));
  const sig = secp256k1.sign(digest, priv, { lowS: true });
  return "0x" + sig.r.toString(16).padStart(64, "0") + sig.s.toString(16).padStart(64, "0") + (27 + sig.recovery).toString(16);
}
const BOB_KEY = ethKey("bob-swap");

// ---------------------------------------------------------------- the offer

const makerSk = N.generateSecretKey();
const makerPub = N.getPublicKey(makerSk);
const events = new Map();
function offer(d = "a1".repeat(16), o = {}) {
  const k = d + JSON.stringify(o);
  if (!events.has(k)) {
    events.set(
      k,
      ob.buildOrderEvent({ secret: o.secret || makerSk, d, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: ALICE_NOID, maker_quote_addr: MAKER_ETH, now: NOW, expirySeconds: 3600, powBits: 18 }),
    );
  }
  return events.get(k);
}
const INPUT = { bob_noid: BOB_NOID, eth_payout: BOB_PAYOUT };

// ---------------------------------------------------------------- the world

function world() {
  const net = new FakeNetwork();
  for (const u of URLS) net.add(u);
  const clock = { t: NOW + 5 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-taker-v2-"));
  const pools = [];
  const managers = [];
  const pool = () => {
    const p = new RelayPool({ urls: URLS, WebSocket: net.WebSocket, fetchInfo: null });
    p.on("error", () => {});
    p.start();
    pools.push(p);
    return p;
  };
  const sealer = {
    seal: (plain, fileName) => Buffer.from(sealed.sealToText({ key: RUN_KEY, label: "board", runId: "0".repeat(32), fileName, plain }), "utf8"),
    open: (blob, fileName) => sealed.open({ key: RUN_KEY, label: "board", runId: "0".repeat(32), fileName, envelope: blob }),
  };
  const W = { net, clock, dir, pools, managers, pool, sealer };
  W.store = () => new S.TakerV2Store({ dir, sealer, now: () => clock.t });
  /** A manager on its own pool and a fresh store read from disk (a restart of the program). `spy` sees every publish with the store's record at that moment. */
  W.manager = async (program, { spy = null, limits = LIMITS, ownMakerKeys } = {}) => {
    const p = pool();
    await p.ready(2);
    const store = W.store();
    const save = store.save.bind(store);
    store.failOnce = null; // (next) => boolean: that save throws once, as a full disk would
    store.save = (next) => {
      if (store.failOnce && store.failOnce(next)) {
        store.failOnce = null;
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      }
      return save(next);
    };
    const wrapped = {
      subscribe: (...a) => p.subscribe(...a),
      forget: (...a) => p.forget(...a),
      on: (...a) => p.on(...a),
      off: (...a) => p.off(...a),
      publish: (ev, ...a) => {
        if (spy) spy(ev, store);
        return p.publish(ev, ...a);
      },
    };
    const views = [];
    const m = new TV.TakerV2Manager({
      store,
      pool: wrapped,
      callbacks: { ...program.callbacks, onChange: (v) => views.push(v) },
      now: () => clock.t,
      relays: URLS,
      limits,
      ...(ownMakerKeys ? { ownMakerKeys } : {}),
    });
    m.views = views;
    m.storeRef = store;
    m.start();
    managers.push(m);
    return m;
  };
  W.cleanup = () => {
    for (const m of managers) m.stop();
    for (const p of pools) p.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return W;
}

/** The program's own steps, faked: they count their calls; `gate[name]` (a promise) holds a step at its risky point. */
function fakeProgram(o = {}) {
  const P = { recorded: [], early: [], runs: new Map(), created: 0, joins: 0, joined: new Map(), bundles: new Map(), settings: new Map(), outcomes: new Map(), revoked: [], signed: [], gate: {}, args: [] };
  P.ready = { depositCovered: false, approvalInForce: false, nothingFunded: true };
  const hold = async (name) => {
    if (P.gate[name]) await P.gate[name];
  };
  P.callbacks = {
    prepareRun: async (a) => {
      P.args.push(a);
      // the folder's origin: valid, this take's, and the context of the texts the hand-over will ask to sign (checked in signMessage)
      assert.equal(takerOrigin.originProblem(a.origin), null);
      assert.equal(a.origin.take_id, a.take_id);
      P.origin = a.origin;
      if (!P.runs.has(a.take_id)) {
        P.created++;
        const runId = sha256("run:" + a.take_id).slice(0, 32);
        P.runs.set(a.take_id, runId);
        const v = formSet.validateForm(TT.formOf(a.terms), PS.defaults());
        assert.equal(v.ok, true, JSON.stringify(v.errors));
        P.settings.set(runId, { ...rs.newSettings(v.runFields), ...(o.runPatch || {}) });
      }
      await hold("prepareRun"); // the folder exists; the answer is lost on a crash here
      return { run_id: P.runs.get(a.take_id) };
    },
    readRun: async (runId) => {
      P.args.push(runId);
      return P.settings.get(runId);
    },
    walletSetup: async (runId) => {
      P.args.push(runId);
      return { bob_counter_addr: BOB_KEY.address };
    },
    signMessage: async (runId, purpose, text) => {
      P.args.push(runId, purpose, text);
      // the steps/takersign.js text built from the origin is the hand-over's own: the five context lines are the same
      const fromOrigin = HV2.signingTextV2("addresses", { ...P.origin.sign, bob_noid: P.settings.get(runId).bob_noid, bob_counter_addr: BOB_KEY.address });
      assert.deepEqual(text.split("\n").slice(1, 6), fromOrigin.split("\n").slice(1, 6), "origin context = hand-over context");
      P.signed.push(purpose);
      await hold("sign_" + purpose);
      return signEip191(text, BOB_KEY.priv);
    },
    readTip: async () => TIP,
    joinedDigest: async (runId) => P.joined.get(runId) || null,
    writeBundle: async (runId, text) => {
      P.args.push(runId, text);
      P.bundles.set(runId, text);
    },
    join: async (runId) => {
      P.joins++;
      const d = sha256(P.bundles.get(runId));
      if (o.joinLate) await hold("join"); // still running when the program restarts in the same process
      P.joined.set(runId, d); // swap-cli new-bob has made the swap file
      if (!o.joinLate) await hold("join"); // ... and the answer is lost on a crash here
      return { exit_code: 0, digest: d };
    },
    recordCheck: async (runId, digest) => {
      // only after the hand-over matched Bob's join digest with the maker's bundle message
      if (digest !== P.joined.get(runId)) P.early.push([runId, digest]); // never before Bob's join printed that very digest
      P.recorded.push([runId, digest]);
      return true;
    },
    readiness: async () => ({ ...P.ready }),
    outcome: async (runId) => P.outcomes.get(runId) || null,
    revokeUnstarted: async (runId, info) => {
      P.revoked.push([runId, info]);
    },
  };
  P.gateUntil = (name) => {
    let release;
    P.gate[name] = new Promise((r) => {
      release = r;
    });
    return () => {
      delete P.gate[name];
      release();
    };
  };
  return P;
}

/** The engine's side, on the real HandoverV2 maker machine over its own pool. `paused` queues incoming wraps. */
async function testMaker(W, terms, o = {}) {
  const p = W.pool();
  await p.ready(2);
  const M = { received: [], sent: [], takeWraps: new Set(), queue: [], paused: false, seen: new Set() };
  M.hv = new HV2.HandoverV2({ maker: true, order: TT.handoverOrderOf(terms), ourKey: makerPub, own: { noidPayout: ALICE_NOID, counterPayout: MAKER_ETH }, allowProduction: true });
  M.hv.start(W.clock.t);
  if (o.closed) M.hv.offerClosed();
  M.apply = async (out) => {
    for (const s of out.send) {
      const { wrap } = HV2.wrapMessageV2(s.content, makerSk, s.to, { now: W.clock.t });
      M.sent.push(s.type);
      await p.publish(wrap);
    }
    for (const a of out.actions) {
      if (a.action === "wallet_setup" && a.args.role === "alice") {
        setImmediate(() => M.apply(M.hv.helperResult("wallet_setup_alice", { alice_noid: ALICE_SWAP_NOID, alice_counter_addr: ALICE_SWAP_ETH }, W.clock.t)));
      }
      if (a.action === "prepare_alice") {
        const g = a.args;
        const bundle = {
          hashlock: sha256("hashlock:" + g.swap_id),
          params: { h_create: TIP + 10, alice_noid: g.alice_noid, bob_noid: g.bob_noid, amount_micronoid: g.fill_noid_micro, eth: { chain_id: 1, alice_receiver: g.alice_counter_addr, bob_sender: g.bob_counter_addr, contract: M.hv.spec.pinnedContract, amount_wei: g.locked_quote_units } },
        };
        const text = JSON.stringify(bundle);
        M.bundleText = text;
        setImmediate(() => M.apply(M.hv.helperResult("prepare_alice", { bundle_text: text, digest: sha256(text) }, W.clock.t)));
      }
    }
  };
  M.handle = (ev) => {
    const u = HV2.unwrapMessageV2(ev, makerSk);
    if (!u.ok) return;
    M.received.push(u.msg.type);
    if (u.msg.type === "take") M.takeWraps.add(ev.id);
    return M.apply(M.hv.receive({ from: u.author, content: u.content, at: W.clock.t }));
  };
  p.on("event", (ev) => {
    if (!ev || ev.kind !== N.KINDS.WRAP || M.seen.has(ev.id)) return;
    M.seen.add(ev.id);
    if (M.paused) M.queue.push(ev);
    else M.handle(ev);
  });
  p.subscribe([{ kinds: [N.KINDS.WRAP], "#p": [makerPub], since: 0 }]);
  M.resume = () => {
    M.paused = false;
    for (const ev of M.queue.splice(0)) M.handle(ev);
  };
  return M;
}

function bind(W, d) {
  const ev = offer(d);
  const r = TT.bindTakerTerms(ev, INPUT, { now: W.clock.t });
  assert.equal(r.ok, true, r.why);
  return { ev, terms: r.terms, hash: r.hash };
}
const recOf = (m, id) => m.storeRef.get(id);
const waitPhase = (m, id, phase, step = true) =>
  until(
    () => {
      if (step) m.step();
      const v = m.status(id);
      return v && (Array.isArray(phase) ? phase.includes(v.phase) : v.phase === phase) ? v : null;
    },
    WAIT,
    `phase ${phase}`,
  );
const SECRET_SCAN = (obj, rec) => {
  const s = JSON.stringify(obj);
  assert.equal(s.includes(rec.taker_sk), false, "the take's messaging key never leaves");
  assert.equal(/"taker_sk"|"wrap"|"sig":/.test(s), false);
};

// ---------------------------------------------------------------- tests

test("TM1: a whole take on Ethereum mainnet: take -> accept -> signed addresses -> bundle -> one join -> funded check -> checked -> funded -> settled -> done", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const order = [];
  const unsaved = [];
  const spy = (wrap, store) => {
    // persist, then send: the wrap being published is already in the saved record (recorded, not thrown: publish errors are retried)
    const live = store.list().find((v) => v.end === null) || store.list()[0];
    const rec = store.get(live.take_id);
    if (!rec.outbox.some((m) => m.wrap.id === wrap.id)) unsaved.push(wrap.id);
    order.push(wrap.id);
  };
  const m = await W.manager(P, { spy });
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  assert.equal(r.ok, true, r.why);
  const id = r.take.take_id;
  SECRET_SCAN(r, recOf(m, id));

  await waitPhase(m, id, "funding");
  assert.deepEqual(M.received.slice(0, 2), ["take", "bob_addresses"]);
  await until(() => P.recorded.length === 1, WAIT, "the program's own record of the bundle check, after the digests matched");
  assert.deepEqual(P.early, [], "recorded only after the join digest matched the maker's");
  assert.equal(P.created, 1);
  assert.equal(P.joins, 1);
  const rec = recOf(m, id);
  assert.equal(P.bundles.get(rec.run_id), M.bundleText, "the maker's bundle was written to the run folder");
  assert.ok(HV2.verifyTakePow({ ...m._powInput(rec), pow_nonce: rec.pow_nonce }, HV2.MIN_TAKE_POW_BITS).ok, "the stored proof of work holds");

  // the deposit arrives and the approval is armed: Bob signs "checked"
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked (real signature)");
  assert.deepEqual(P.signed, ["addresses", "checked"]);

  // the maker funds; the swap screen settles; the hand-over closes with "done"
  await M.apply(M.hv.fact("funding_sent", { txid: "ab".repeat(32) }, W.clock.t));
  await waitPhase(m, id, "settling");
  P.outcomes.set(rec.run_id, "settled");
  const done = await waitPhase(m, id, "done");
  assert.deepEqual(done.end && done.end.reason, "settled");
  await until(() => M.received.includes("done"), WAIT, "maker got done");
  assert.equal(M.takeWraps.size, 1, "one take");
  assert.equal(P.revoked.length, 0, "nothing revoked on a settled swap");

  const phases = [...new Set(m.views.map((v) => v.phase))];
  assert.deepEqual(phases, ["preparing", "mining", "sent", "handing_over", "funding", "checked_sent", "settling", "done"]);
  for (const v of m.views) SECRET_SCAN(v, rec);
  SECRET_SCAN(m.list(), rec);
  SECRET_SCAN(P.args, rec);
  assert.equal(new Set(order).size, order.length, "no wrap was published twice in a clean run");
  assert.deepEqual(unsaved, [], "every wrap was saved before it was published");
  assert.ok(order.length >= 4, "take, addresses, checked, done");
});

test("TM2: a declined take ends with its reason, revokes the unfunded folder and frees the offer", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  await testMaker(W, terms, { closed: true });
  const r = m.take(ev, INPUT, { termsHash: hash });
  const v = await waitPhase(m, r.take.take_id, "ended");
  assert.equal(v.end.reason, "declined_closed");
  assert.equal(v.stop_code, "declined_closed");
  assert.equal(P.revoked.length, 1);
  assert.equal(P.revoked[0][1].nothingFunded, true);
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).ok, true, "the offer is free again");
});

test("TM3: cancel while mining: nothing reaches the relays, the record ends cancelled_here, the folder is revoked", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P, { limits: { ...LIMITS, powChunk: 16 } });
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  await waitPhase(m, r.take.take_id, "mining", false);
  const c = await m.cancel(r.take.take_id);
  assert.equal(c.ok, true);
  const v = await waitPhase(m, r.take.take_id, "ended");
  assert.equal(v.end.reason, "cancelled_here");
  assert.equal(recOf(m, r.take.take_id).outbox.length, 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(M.received.length, 0, "the maker never saw a take");
  assert.equal(P.revoked.length, 1);
});

test("TM4: mining yields to the event loop (the program never freezes while the take's proof of work is found)", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const CHUNK = 16;
  const m = await W.manager(fakeProgram(), { limits: { powChunk: CHUNK } });
  await testMaker(W, terms);
  // every slice of the search ends in a turn of the event loop: count the turns given while mining (other code may add some, never fewer)
  let yields = 0;
  const realSetImmediate = global.setImmediate;
  global.setImmediate = (fn, ...a) => {
    yields++;
    return realSetImmediate(fn, ...a);
  };
  try {
    const r = m.take(ev, INPUT, { termsHash: hash });
    await waitPhase(m, r.take.take_id, ["sent", "handing_over", "funding"], false);
    const nonce = Number(recOf(m, r.take.take_id).pow_nonce);
    assert.ok(Number.isSafeInteger(nonce), "a decimal nonce");
    assert.ok(yields >= Math.floor(nonce / CHUNK), `one turn per slice of ${CHUNK} tries: nonce ${nonce}, turns ${yields}`);
  } finally {
    global.setImmediate = realSetImmediate;
  }
});

test("TM5: restart after the folder was made but before its run id was saved: the same folder is found, never a second one", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  P.gate.prepareRun = new Promise(() => {});
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => P.created === 1, WAIT, "folder made");
  assert.equal(recOf(m1, id).run_id, null);
  m1.stop(); // crash

  delete P.gate.prepareRun;
  const m2 = await W.manager(P);
  await waitPhase(m2, id, "funding");
  assert.equal(P.created, 1, "one folder");
  assert.equal(M.takeWraps.size, 1, "one take");
});

test("TM6: restart after the take was sent and before the maker answered: no second take, the same swap and proof of work, the hand-over goes on", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  M.paused = true;
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m1, id, "sent");
  await until(() => M.queue.length >= 1, WAIT, "take on the relays");
  const before = recOf(m1, id);
  m1.stop(); // crash

  const m2 = await W.manager(P);
  const after = recOf(m2, id);
  assert.equal(after.pow_nonce, before.pow_nonce);
  assert.equal(after.swap_id, before.swap_id);
  assert.deepEqual(after.outbox.map((x) => x.wrap.id), before.outbox.map((x) => x.wrap.id), "the saved wrap, not a new one");
  M.resume();
  await waitPhase(m2, id, "funding");
  assert.equal(M.takeWraps.size, 1, "the maker saw one take");
  assert.equal(M.received.filter((x) => x === "take").length, 1);
});

test("TM6b: restart while no relay had taken the saved take: the restart itself publishes that very wrap, once", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  for (const u of URLS) W.net.relays.get(u).refuse = "blocked: rate-limited";
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m1, id, "sent", false);
  await new Promise((res) => setTimeout(res, 100));
  const saved = recOf(m1, id).outbox[0];
  assert.equal(saved.sent_at, null, "no relay took it");
  assert.equal(M.received.length, 0);
  m1.stop(); // crash

  for (const u of URLS) W.net.relays.get(u).refuse = null;
  const m2 = await W.manager(P); // no step(): only the restart publishes
  await until(() => M.takeWraps.size === 1, WAIT, "the take reached the maker");
  assert.deepEqual([...M.takeWraps], [saved.wrap.id], "the saved wrap, same id");
  await until(() => recOf(m2, id).outbox[0].sent_at !== null, WAIT, "marked sent");
});

test("TM7: restart in the join after swap-cli made the swap but before its answer: the join is never run twice", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  P.gate.join = new Promise(() => {});
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => P.joins === 1, WAIT, "join running");
  assert.equal(recOf(m1, id).hv2.phase, "joining");
  m1.stop(); // crash

  delete P.gate.join;
  const m2 = await W.manager(P);
  await waitPhase(m2, id, "funding");
  assert.equal(P.joins, 1, "one join (the folder's own join was found)");
  await until(() => P.recorded.length >= 1, WAIT, "the check recorded after the restart too");
  assert.deepEqual(P.early, [], "never recorded while the join was still running (the bundle was in, its digest not yet matched)");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m2, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
});

test("TM7c: the program's own record of the bundle check waits for the join's digest to match the maker's: nothing while the join runs, once after", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram({ joinLate: true });
  const release = P.gateUntil("join");
  const m = await W.manager(P);
  await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => P.joins === 1, WAIT, "join running");
  for (let i = 0; i < 5; i++) {
    m.step();
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(recOf(m, id).hv2.phase, "joining");
  assert.deepEqual(P.recorded, [], "the maker's bundle is in, but no digest matched yet");
  release();
  await waitPhase(m, id, "funding");
  await until(() => P.recorded.length === 1, WAIT, "recorded after the match");
  assert.deepEqual(P.early, []);
  for (let i = 0; i < 3; i++) {
    await new Promise((res) => setTimeout(res, 20));
    m.step();
  }
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(P.recorded.length, 1, "once");
});

test("TM8: restart while signing \"checked\": it is signed again from the saved state and sent once", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  P.gate.sign_checked = new Promise(() => {});
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m1, id, "funding");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await until(() => {
    m1.step();
    return P.signed.includes("checked");
  }, WAIT, "signing checked");
  assert.equal(recOf(m1, id).hv2.phase, "bob_signing_checked");
  m1.stop(); // crash

  delete P.gate.sign_checked;
  const m2 = await W.manager(P);
  await waitPhase(m2, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(M.received.filter((x) => x === "checked").length, 1, "one checked");

  // and a restart after "checked" sends nothing again and keeps the take live until the swap's outcome
  m2.stop();
  const m3 = await W.manager(P);
  const v = m3.status(id);
  assert.equal(v.end, null);
  assert.equal(v.checked, true);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(M.received.filter((x) => x === "checked").length, 1);
  P.outcomes.set(recOf(m3, id).run_id, "settled");
  const done = await waitPhase(m3, id, "done");
  assert.equal(done.end.reason, "settled");
});

test("TM8b: restart while signing the addresses: signed again from the saved state, the maker sees one set of addresses", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  P.gate.sign_addresses = new Promise(() => {});
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => P.signed.includes("addresses"), WAIT, "signing the addresses");
  assert.equal(recOf(m1, id).hv2.phase, "bob_signing_addresses");
  m1.stop(); // crash

  delete P.gate.sign_addresses;
  const m2 = await W.manager(P);
  await waitPhase(m2, id, "funding");
  assert.equal(M.received.filter((x) => x === "bob_addresses").length, 1);
  assert.equal(P.joins, 1);
});

test("TM9: stray wraps (a stranger, another swap id, a replay) never touch the record", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  M.paused = true;
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "sent");
  await new Promise((res) => setTimeout(res, 50));
  const rec = recOf(m, id);
  const rev = rec.rev;
  const relay = W.net.relays.get(URLS[0]);
  const msg = (o) => HV2.serializeMessageV2({ swap: rec.swap_id, taker: rec.taker_pub, seq: 2, type: "decline", body: { reason: "busy" }, ...o });
  const stranger = N.generateSecretKey();
  relay.inject(HV2.wrapMessageV2(msg(), stranger, rec.taker_pub, { now: W.clock.t }).wrap); // not the maker
  relay.inject(HV2.wrapMessageV2(msg({ swap: "ee".repeat(32) }), makerSk, rec.taker_pub, { now: W.clock.t }).wrap); // another swap
  relay.inject({ ...rec.outbox[0].wrap }); // our own take, addressed to the maker
  await new Promise((res) => setTimeout(res, 150));
  m.step();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(recOf(m, id).rev, rev, "no save");
  assert.equal(m.status(id).phase, "sent");
});

test("TM10: the commitment window runs out while Bob funds: the take stops (timeout), the maker is told, nothing was funded, the record ends", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  const f = await waitPhase(m, id, "funding");
  assert.equal(f.valid_until_ts, W.clock.t + terms.accept_valid_s);
  W.clock.t = f.valid_until_ts + 1;
  const v = await waitPhase(m, id, "ended");
  assert.equal(v.end.reason, "timeout");
  await until(() => M.received.includes("cancel"), WAIT, "maker told");
  assert.equal(P.revoked.length, 1);
  assert.equal(P.revoked[0][1].nothingFunded, true);
});

test("TM11: a run.json that differs from the terms is never taken; a changed review, a second live take and one's own offer are refused", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const bad = fakeProgram({ runPatch: { eth_payout: toChecksum("0x" + "44".repeat(20)) } });
  const m = await W.manager(bad);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const v = await waitPhase(m, r.take.take_id, "ended");
  assert.equal(v.end.reason, "run_mismatch");
  assert.equal(M.received.length, 0);

  assert.equal(m.take(ev, INPUT, { termsHash: "00".repeat(32) }).code, "TERMS_CHANGED");
  assert.equal(m.take(ev, { ...INPUT, eth_payout: toChecksum("0x" + "55".repeat(20)) }, { termsHash: hash }).code, "TERMS_CHANGED");
  const P = fakeProgram();
  P.gate.prepareRun = new Promise(() => {});
  const m2 = await W.manager(P);
  assert.equal(m2.take(ev, INPUT, { termsHash: hash }).ok, true);
  assert.equal(m2.take(ev, INPUT, { termsHash: hash }).code, "LIVE_TAKE_EXISTS");
  const m3 = await W.manager(fakeProgram(), { ownMakerKeys: () => [makerPub] });
  assert.equal(m3.take(ev, INPUT, { termsHash: hash }).code, "OWN_OFFER");
});

test("TM12: a stop after \"checked\" keeps the take live (money may be in the swap) until the swap's outcome", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "funding");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
  await M.apply(M.hv.cancel("other", W.clock.t)); // the maker walks away after checked
  await until(() => {
    m.step();
    return m.status(id).stop_code === "maker_cancelled";
  }, WAIT, "stopped");
  const v = await waitPhase(m, id, "settling");
  assert.equal(v.end, null, "not ended: the offer stays locked");
  assert.notEqual(v.nothing_funded, true);
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).code, "LIVE_TAKE_EXISTS");
  assert.equal(P.revoked.length, 1, "unstarted spends revoked");
  P.outcomes.set(recOf(m, id).run_id, "refunded");
  const done = await waitPhase(m, id, "done");
  assert.equal(done.end.reason, "refunded");
});

test("TM13: stopCode maps every hand-over stop to a fixed code", () => {
  const cases = {
    "the maker declined (busy)": "declined_busy",
    "the maker declined (stale_price)": "declined_stale_price",
    "the other side cancelled (timeout)": "maker_cancelled",
    "cancelled here (user)": "cancelled_here",
    "commitment window expired (valid_until_ts)": "timeout",
    "time limit in taking": "timeout",
    "join refused": "join_refused",
    "join digest differs from bundle message digest": "join_refused",
    "helper failed: wallet_setup_bob": "local_step_failed",
    "h_create 5 is outside the accepted range around tip 9": "bundle_refused",
    "ETH bundle eth.contract missing or does not match pinned HTLC contract": "bundle_refused",
    "maker locked_quote_units disagrees with requested pro-rata quote": "bad_accept",
    "accept maker_noid does not match order maker_noid": "bad_accept",
    "anything else": "stopped",
  };
  for (const [reason, code] of Object.entries(cases)) assert.equal(TV.stopCode(reason), code, reason);
});

test("TM14: the manager needs a store, a pool and every program callback", () => {
  const P = fakeProgram();
  const pool = { subscribe() {}, publish() {}, on() {} };
  const store = { create() {}, save() {}, list: () => [] };
  assert.throws(() => new TV.TakerV2Manager({ pool, callbacks: P.callbacks }), (e) => e.code === "NO_STORE");
  assert.throws(() => new TV.TakerV2Manager({ store, callbacks: P.callbacks }), (e) => e.code === "NO_POOL");
  for (const k of Object.keys(P.callbacks)) {
    const cb = { ...P.callbacks };
    delete cb[k];
    assert.throws(() => new TV.TakerV2Manager({ store, pool, callbacks: cb }), (e) => e.code === "NO_CALLBACK", k);
  }
  assert.throws(() => new TV.TakerV2Manager({ store, pool, callbacks: P.callbacks, limits: { nope: 1 } }), (e) => e.code === "BAD_LIMIT");
});

test("TM15: the vault locks and unlocks in one process while the join is running: the new manager waits for it, never joins again", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram({ joinLate: true });
  const release = P.gateUntil("join");
  const m1 = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m1.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => P.joins === 1, WAIT, "join running");
  m1.stop(); // the vault locks: the old manager's join keeps running in this process
  const m2 = await W.manager(P); // ... and unlocks
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(P.joins, 1, "the new manager waits for the running join");
  release();
  await waitPhase(m2, id, "funding");
  assert.equal(P.joins, 1, "one join");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m2, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
});

test("TM16: cancel while Bob funds: the maker is told, nothing was funded, the unstarted spends are revoked, the record ends", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "funding");
  const c = await m.cancel(id);
  assert.equal(c.ok, true);
  const v = await waitPhase(m, id, "ended");
  assert.equal(v.end.reason, "cancelled_here");
  await until(() => M.received.includes("cancel"), WAIT, "maker told");
  assert.equal(M.hv.stopped !== null, true, "the maker's side stopped");
  assert.deepEqual(P.revoked.map((x) => x[1].nothingFunded), [true]);
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).ok, true);
});

test("TM17: a save that fails once (a full disk) is rolled back and the take goes on: a maker message and a local step's result are fed again", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  let hits = 0;
  const failAt = (phase) => (next) => next.hv2 && next.hv2.phase === phase && ++hits > 0;
  m.storeRef.failOnce = failAt("bob_setup"); // the save of the maker's accept
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await until(() => {
    m.step();
    return hits === 1 && m.storeRef.failOnce === null;
  }, WAIT, "the accept's save failed");
  m.storeRef.failOnce = failAt("bob_signing_addresses"); // the save of the wallet step's result
  await waitPhase(m, id, "funding");
  assert.equal(hits, 2, "both saves failed once");
  assert.equal(M.received.filter((x) => x === "bob_addresses").length, 1);
  assert.equal(P.joins, 1);
  assert.equal(M.takeWraps.size, 1);
});

test("TM18: a run.json that cannot be read for a while is tried again, never taken for a mismatch", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const readRun = P.callbacks.readRun;
  let fails = 4; // more than one round of tries
  P.callbacks.readRun = async (runId) => {
    if (fails-- > 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return readRun(runId);
  };
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  await waitPhase(m, r.take.take_id, "funding");
  assert.ok(fails < 0);
  assert.equal(M.takeWraps.size, 1);
});

// ---------------------------------------------------------------- v0.8.0 audit P2-4: a swap folder whose taker-v2.json is gone never wedges a take

const notATake = () => Object.assign(new Error("this swap folder was not made by a take"), { code: "NOT_A_TAKE" });

test("TM19 (P2-4): before the take is sent, a folder that lost its taker-v2.json ends the take (origin_lost): nothing reaches the maker", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  P.callbacks.readRun = async () => {
    throw notATake();
  };
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const v = await waitPhase(m, r.take.take_id, "ended");
  assert.equal(v.end.reason, "origin_lost");
  assert.equal(M.takeWraps.size, 0, "no take was sent");
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).ok, true, "the offer is free again");
});

test("TM20 (P2-4): sent, nothing funded, the folder lost its taker-v2.json: the hand-over is cancelled and the take ends (no silent wait)", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  let lost = false;
  const readiness = P.callbacks.readiness;
  P.callbacks.readiness = async (...a) => {
    if (lost) throw notATake();
    return readiness(...a);
  };
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "funding");
  lost = true;
  const v = await waitPhase(m, id, "ended");
  assert.equal(v.nothing_funded, true);
  await until(() => M.received.includes("cancel"), WAIT, "the maker is told");
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).ok, true);
});

test("TM21 (P2-4): after checked, the folder lost its taker-v2.json: the take stays live (money may be in the swap), says it needs the person, and still ends on the swap's outcome", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  let lost = false;
  const outcome = P.callbacks.outcome;
  const lostReads = [];
  P.callbacks.outcome = async (runId, opts) => {
    // as the program: a folder without its origin is refused, except the outcome's own read for a take whose origin is lost
    if (lost && !(opts && opts.originLost === true)) throw notATake();
    if (lost) lostReads.push(runId);
    return outcome(runId);
  };
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "funding");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
  await M.apply(M.hv.fact("funding_sent", { txid: "ab".repeat(32) }, W.clock.t));
  await waitPhase(m, id, "settling");
  lost = true;
  const v = await until(
    () => {
      m.step();
      const s = m.status(id);
      return s && s.error === "ORIGIN_LOST" ? s : null;
    },
    WAIT,
    "the take says the folder needs the person",
  );
  assert.equal(v.end, null, "not ended");
  assert.equal(v.phase, "settling");
  assert.equal(m.storeRef.canTake(makerPub, terms.order.d).code, "LIVE_TAKE_EXISTS");
  assert.ok(!M.received.includes("cancel"), "no cancel after checked");
  // the page's words: needs you, Open swap, never "Retrying"
  const TV2 = require("../lib/takeview");
  const model = TV2.takeModel(v, W.clock.t);
  assert.equal(model.title, "This swap needs you");
  assert.deepEqual(model.actions, ["open_swap"]);
  // the person finishes it on the swap screen: the outcome is still read (the folder as it is) and closes the take
  P.outcomes.set(recOf(m, id).run_id, "refunded");
  const done = await waitPhase(m, id, "done");
  assert.equal(done.end.reason, "refunded");
  assert.ok(lostReads.length >= 1 && lostReads.every((x) => x === recOf(m, id).run_id), "only the take's own run id is read without its origin");
});

// ---------------------------------------------------------------- v0.8.0 audit P2-5: wraps for a take's key are opened at most 60 a minute

test("TM22 (P2-5): a burst of strangers' wraps for the take's key opens at most 60 a minute; oversized, future and ancient wraps are never opened; the maker's message held back by the cap still arrives after the minute", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const m = await W.manager(P);
  const M = await testMaker(W, terms);
  const r = m.take(ev, INPUT, { termsHash: hash });
  const id = r.take.take_id;
  await waitPhase(m, id, "funding");
  P.ready = { depositCovered: true, approvalInForce: true, nothingFunded: true };
  await waitPhase(m, id, "checked_sent");
  await until(() => M.hv.phase === "checked", WAIT, "maker accepted checked");
  const rec = recOf(m, id);
  const takerSk = Buffer.from(rec.taker_sk, "hex");
  // count the take's own openings (the maker's machine opens its own wraps with its own key)
  const realUnwrap = HV2.unwrapMessageV2;
  let opened = 0;
  HV2.unwrapMessageV2 = (w, sk, ...rest) => {
    if (Buffer.isBuffer(sk) && sk.equals(takerSk)) opened++;
    return realUnwrap(w, sk, ...rest);
  };
  t.after(() => {
    HV2.unwrapMessageV2 = realUnwrap;
  });
  const p = W.pool();
  await p.ready(2);
  const stranger = N.generateSecretKey();
  const giftwrap = require("../lib/board/giftwrap");
  const junk = (now) => giftwrap.wrap({ kind: 14, content: `noise ${Math.random()}` }, stranger, rec.taker_pub, { now, backdateS: 0 }).wrap;
  // never opened: dated ahead, older than the backdate window before the take, too large
  const ahead = junk(W.clock.t + 3600);
  const ancient = junk(rec.created_at - 3 * 86400);
  for (const w of [ahead, ancient]) await p.publish(w);
  // 100 strangers' wraps at once
  for (let i = 0; i < 100; i++) await p.publish(junk(W.clock.t));
  // the maker's own messages earlier in this (test clock) minute count too: the take opens 60 wraps in the minute, no more
  const entry = m.entries.get(id);
  await until(() => entry.unwraps.n >= 60, WAIT, "the cap's worth of openings");
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(entry.unwraps.n, 60, "at most 60 openings in the minute");
  assert.ok(opened <= 60 && opened >= 50, `the burst's own openings (${opened})`);
  assert.equal(entry.unwrapDropped, true, "the rest were held back, not marked seen");
  // the maker's real message in the same minute: held back by the cap, not lost
  await M.apply(M.hv.fact("funding_sent", { txid: "ab".repeat(32) }, W.clock.t));
  const before = opened;
  await new Promise((res) => setTimeout(res, 300));
  m.step();
  assert.equal(opened, before);
  assert.notEqual(m.status(id).phase, "settling", "not opened yet");
  // the minute is over: the subscription is renewed, the relays send it again, and it is opened (seen strangers' wraps are not reopened)
  W.clock.t += 61;
  await waitPhase(m, id, "settling");
  assert.ok(opened <= before + 60, `at most one more minute's worth (${opened})`);
  const after = opened;
  const big = { ...junk(W.clock.t), content: "x".repeat(130000) };
  m._onWrap(big);
  m._onWrap(ahead);
  m._onWrap(ancient);
  assert.equal(opened, after, "never opened: too large, dated ahead, ancient");
});

test("TM23: duplicate relays are deduplicated and a transient _save failure clears error once the retry succeeds", { timeout: 60_000 }, async (t) => {
  const W = world();
  t.after(W.cleanup);
  const { ev, terms, hash } = bind(W);
  const P = fakeProgram();
  const store = W.store();
  const realSave = store.save.bind(store);
  let failOnce = true;
  store.save = (next) => {
    if (failOnce && next.run_id !== null) {
      failOnce = false;
      const err = new Error("transient lock");
      err.code = "WRITE_FAILED";
      throw err;
    }
    return realSave(next);
  };
  const pool = W.pool();
  await pool.ready(2);
  const m = new TV.TakerV2Manager({
    store,
    pool,
    callbacks: P.callbacks,
    now: () => W.clock.t,
    relays: [URLS[0], URLS[0], URLS[1], URLS[1]], // duplicates must not cause BAD_RECORD
    limits: { outboxRetryS: 1, readyPollS: 0, outcomePollS: 0 },
  });
  m.start();
  t.after(() => m.stop());
  const r = m.take(ev, INPUT, { termsHash: hash });
  assert.equal(r.ok, true);
  const id = r.take.take_id;
  await until(() => m.status(id).error === "WRITE_FAILED", WAIT, "transient save error surfaced");
  // next step retries, deduplicated relays save cleanly, error clears, and take reaches sent
  const v = await waitPhase(m, id, "sent");
  assert.equal(v.error, null, "error cleared after retry succeeded");
  assert.deepEqual(store.get(id).relays, [URLS[0], URLS[1]]);
});
