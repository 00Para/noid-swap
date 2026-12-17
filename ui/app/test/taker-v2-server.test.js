"use strict";
// The in-app v2 taker inside the program server (lib/board/taker-v2-service.js, lib/board/taker-v2-program.js, server.js): its routes take only an offer
// reference and a fill (every other input from the program's settings and vault), a take makes one swap folder that counts as at stake from that moment
// (quit text, tray, keep-awake), its steps run through the swap's own executor and a restart resumes it without a second folder, take or join.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const K = require("./taker-v2-kit");
const HV2 = require("../lib/board/handover-v2");
const TT = require("../lib/taker-terms");
const programsettings = require("../lib/programsettings");
const takerOrigin = require("../lib/board/taker-origin");
const { makeEnv, until } = require("./program-harness");
const { FakeNetwork } = require("./board-fake-relay");
const quit = require("../../../desktop/lib/quit");
const { createKeepAwake } = require("../../../desktop/lib/keepawake");

const WAIT = 20_000;
const SETTINGS = () => ({ ...programsettings.defaults(), bob_noid: K.BOB_NOID, eth_payout: K.BOB_PAYOUT, board: { ...(programsettings.defaults().board || {}), relays: K.URLS } });

function world(t, o = {}) {
  const net = new FakeNetwork();
  for (const u of K.URLS) net.add(u);
  const clock = { t: K.NOW + 5 };
  const env = makeEnv({ settings: o.settings || SETTINGS() });
  const sealer = K.makeSealer();
  const W = { net, clock, env, sealer, makers: [] };
  W.deps = (extra = {}) => ({ takerWebSocket: net.WebSocket, takerFetchInfo: null, takerSealer: sealer, takerLimits: { readyPollS: 0, outcomePollS: 0, outboxRetryS: 1 }, now: () => clock.t * 1000, readTip: async () => K.TIP, ...extra });
  W.start = async (extra) => {
    const r = await env.start(W.deps(extra));
    W.srv = r.srv;
    W.api = r.api;
    return r;
  };
  W.stop = async () => {
    const s = env.servers.pop();
    if (s) await s.stop();
  };
  t.after(async () => {
    for (const m of W.makers) m.pool.stop();
    await env.cleanup();
  });
  return W;
}

/** Bob's steps, as the stub steps module answers them: a real swap key file, real signatures of the folder's own texts, one swap file per join. */
function bobSteps(W) {
  const S = W.env.steps.results;
  const count = { join: 0, setup: 0, sign: [] };
  S.walletSetup = (ctx) => {
    count.setup++;
    fs.writeFileSync(path.join(ctx.runDir, "wallet-addresses.txt"), `ROLE=bob\nBOB_ETH=${K.BOB_KEY.address}\n`);
    return { code: 0, stdout: "wallet-setup: done\n", stderr: "", files: [] };
  };
  const textOf = (ctx, purpose) => {
    const o = takerOrigin.readOrigin(ctx.runDir);
    const base = { ...o.sign, bob_noid: ctx.settings.bob_noid, bob_counter_addr: K.BOB_KEY.address };
    if (purpose === "addresses") return HV2.signingTextV2("addresses", base);
    const text = fs.readFileSync(path.join(ctx.runDir, "board", "taker-bundle.json"), "utf8");
    return HV2.signingTextV2("checked", { ...base, digest: K.sha256(text) });
  };
  S.takerSign = (ctx, purpose) => {
    count.sign.push(purpose);
    const text = textOf(ctx, purpose);
    const sig = K.signEip191(text, K.BOB_KEY.priv);
    return { code: 0, stdout: `taker-sign: purpose ${purpose}\ntaker-sign: text-sha256 ${K.sha256(text)}\ntaker-sign: address ${K.BOB_KEY.address}\ntaker-sign: signature ${sig}\ntaker-sign: done\n`, stderr: "", files: [] };
  };
  S.join = (ctx, bundlePath) => {
    const file = path.join(ctx.runDir, "bob", "bob.swap.json");
    if (fs.existsSync(file)) return { code: 3, stdout: "join: Bob's swap file already exists\n", stderr: "", files: [] };
    count.join++;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"sealed":"x"}\n');
    return { code: 0, stdout: `bundle digest: ${K.sha256(fs.readFileSync(bundlePath, "utf8"))}\n`, stderr: "", files: [] };
  };
  S.boardDigest = (ctx) => ({ code: 0, stdout: `board-digest: role bob\nboard-digest: digest ${K.sha256(fs.readFileSync(path.join(ctx.runDir, "board", "taker-bundle.json"), "utf8"))}\n`, stderr: "", files: [] });
  return count;
}

const ref = (ev, extra = {}) => ({ maker: ev.pubkey, d: ev.tags.find((x) => x[0] === "d")[1], event_id: ev.id, ...extra });
const { PASSPHRASE } = require("./program-harness");
/** No secret in a route's answer: the take's own messaging key (from its sealed record), the run passphrase, Bob's swap key, and no wrap or signature field. */
function noSecrets(W, res) {
  const s = JSON.stringify(res.body);
  const mgr = W.srv.takerService.manager();
  const recs = mgr ? mgr.list().map((v) => mgr.store.get(v.take_id)) : [];
  const secrets = [String(PASSPHRASE), K.BOB_KEY.priv.toString("hex"), ...recs.map((r) => r.taker_sk)];
  for (const x of secrets) {
    assert.ok(typeof x === "string" && x.length >= 16, "a real secret is scanned for");
    assert.equal(s.includes(x), false, "no secret in a route's answer");
  }
  assert.equal(/"taker_sk"|"wrap"|"sig"|passphrase/i.test(s), false, "no key, wrap or signature in a route's answer");
}

test("TS-SV1: the routes take an offer reference and a fill only; addresses, mode and relays come from the settings; the offer must be the book's open event", { timeout: 60_000 }, async (t) => {
  const W = world(t);
  await W.start();
  // nothing connects at start, nor for the list: the relays open when the page reviews or takes
  W.srv.takerService.step();
  assert.equal((await W.api("GET", "/api/orderbook/v2/takes")).body.running, false);
  assert.equal(W.srv.takerService.manager(), null, "no relay pool before a review");
  const ev = K.offer();
  assert.equal(W.srv.orderbookRoutes.book.ingest(ev).ok, true);
  const api = W.api;
  // strict keys: the page cannot hand in addresses, relays, a mode or the event itself
  for (const extra of [{ bob_noid: K.BOB_NOID }, { eth_payout: K.BOB_PAYOUT }, { relays: K.URLS }, { noid_mode: "local" }, { single_node_ok: true }, { event: ev }]) {
    const r = await api("POST", "/api/orderbook/v2/review", ref(ev, extra));
    assert.equal(r.status, 400, JSON.stringify(extra));
  }
  // a missing (maker, d) slot is refused; a rotated event_id on an open slot is reviewed seamlessly against the current open event (never /v2/take)
  assert.equal((await api("POST", "/api/orderbook/v2/review", ref(ev, { d: "ff".repeat(16) }))).body.code, "OFFER_GONE");
  const rotatedRv = await api("POST", "/api/orderbook/v2/review", ref(ev, { event_id: "ee".repeat(32) }));
  assert.equal(rotatedRv.status, 200);
  assert.equal(rotatedRv.body.event_id, ev.id);
  const staleTake = await api("POST", "/api/orderbook/v2/take", ref(ev, { event_id: "ee".repeat(32), terms_hash: rotatedRv.body.terms_hash }));
  assert.equal(staleTake.body.code, "OFFER_GONE", "/v2/take still strictly requires exact event_id");
  const rv = await api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  noSecrets(W, rv);
  assert.equal(rv.body.terms.bob_noid, K.BOB_NOID, "the settings' NOID address");
  assert.equal(rv.body.terms.eth_payout, K.BOB_PAYOUT, "the settings' refund address");
  assert.equal(rv.body.terms.fees.priority_fee_gwei, "1", "Ethereum mainnet tip");
  // a settings change between the review and the take: TERMS_CHANGED, nothing recorded
  const changed = SETTINGS();
  changed.eth_payout = K.ethKey("other-payout").address;
  W.env.setProgramSettings(changed);
  const tc = await api("POST", "/api/orderbook/v2/take", ref(ev, { terms_hash: rv.body.terms_hash }));
  assert.equal(tc.body.code, "TERMS_CHANGED");
  assert.equal((await api("GET", "/api/orderbook/v2/takes")).body.takes.length, 0);
  // no addresses in the settings
  W.env.setProgramSettings({ ...SETTINGS(), bob_noid: null });
  assert.equal((await api("POST", "/api/orderbook/v2/review", ref(ev))).body.code, "NO_ADDRESSES");
  W.env.setProgramSettings(SETTINGS());
  // the program's own engine key: never taken; a key that cannot be read refuses the review
  W.env.vault.makerSecrets = () => ({ nostr: Buffer.from(K.makerSk) });
  assert.equal((await api("POST", "/api/orderbook/v2/review", ref(ev))).body.code, "OWN_OFFER");
  W.env.vault.makerSecrets = () => {
    throw new Error("vault closed");
  };
  assert.equal((await api("POST", "/api/orderbook/v2/review", ref(ev))).body.code, "CHECK_FAILED");
  delete W.env.vault.makerSecrets;
  // a signed notice pausing new swaps, and read-only mode, refuse review and take (cancel and the list still answer)
  W.env.program.updateStatus = () => ({ unsafeForNewSwaps: true, unsafeNote: "paused" });
  assert.equal((await api("POST", "/api/orderbook/v2/review", ref(ev))).body.code, "NEW_SWAP_PAUSED");
  delete W.env.program.updateStatus;
  W.env.program.readOnly = true;
  assert.equal((await api("POST", "/api/orderbook/v2/take", ref(ev, { terms_hash: rv.body.terms_hash }))).body.code, "READ_ONLY");
  assert.equal((await api("GET", "/api/orderbook/v2/takes")).status, 200);
  delete W.env.program.readOnly;
});

test("TS-SV5: the board's snapshot marks each sell-NOID row the taker would accept (take_v2): an engine offer yes; a buy-NOID offer, the program's own engine offer and an offer about to end no", { timeout: 60_000 }, async (t) => {
  const W = world(t);
  await W.start();
  const book = W.srv.orderbookRoutes.book;
  const ev = K.offer();
  assert.equal(book.ingest(ev).ok, true);
  const buy = require("../lib/orderbook").buildOrderEvent({ secret: K.makerSk, d: "b2".repeat(16), side: "buy-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: K.ALICE_NOID, maker_quote_addr: K.MAKER_ETH, now: K.NOW, expirySeconds: 3600, powBits: 18 });
  assert.equal(book.ingest(buy).ok, true);
  const snap = async () => {
    const r = await W.api("GET", "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=ETH");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = [...r.body.view.sides.bids, ...r.body.view.sides.asks];
    return (d) => rows.find((x) => x.d === d) || null;
  };
  let row = await snap();
  assert.deepEqual(row(ev.tags.find((x) => x[0] === "d")[1]).take_v2, { ok: true, code: null });
  assert.equal(row("b2".repeat(16)).take_v2, undefined, "a buy-NOID row has no Take");
  // the program's own engine key
  W.env.vault.makerSecrets = () => ({ nostr: Buffer.from(K.makerSk) });
  row = await snap();
  assert.deepEqual(row(ev.tags.find((x) => x[0] === "d")[1]).take_v2, { ok: false, code: "OWN_OFFER" });
  delete W.env.vault.makerSecrets;
  // close to its end: not takeable (the review would refuse it)
  W.clock.t = K.NOW + 3600 - 60;
  row = await snap();
  const late = row(ev.tags.find((x) => x[0] === "d")[1]);
  assert.ok(late === null || (late.take_v2 && late.take_v2.ok === false), JSON.stringify(late && late.take_v2));
});

test("TS-SV2: a take makes one swap folder at stake at once; its steps run through the executor; the page cannot join, set up or remove it; a restart after the join resumes with one folder, one take, one join", { timeout: 120_000 }, async (t) => {
  const W = world(t);
  const count = bobSteps(W);
  // readiness/outcome of a funded swap are the swap screen's (tested in TS-PC*): here the deposit is covered at once and nothing settles
  const ready = { depositCovered: true, approvalInForce: true, nothingFunded: false };
  const takerCallbacks = { readiness: async () => ({ ...ready }), outcome: async () => null };
  await W.start({ takerCallbacks });
  const ev = K.offer();
  W.srv.orderbookRoutes.book.ingest(ev);
  const rv = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  const M = await K.testMaker(W.net, W.clock, TT.bindTakerTerms(ev, { bob_noid: K.BOB_NOID, eth_payout: K.BOB_PAYOUT }, { now: W.clock.t }).terms);
  W.makers.push(M);
  const tk = await W.api("POST", "/api/orderbook/v2/take", ref(ev, { terms_hash: rv.body.terms_hash }));
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  noSecrets(W, tk);
  const takeId = tk.body.take.take_id;
  const mgr = () => W.srv.takerService.manager();
  const view = () => mgr().status(takeId);
  const runId = (await until(() => (view() && view().run_id) || null, "the swap folder", WAIT));
  // one folder, with its origin; at stake from now: quit text, tray, keep-awake
  const swap = W.srv.swapSet.get(runId);
  assert.ok(swap);
  assert.equal(takerOrigin.readOrigin(swap.dir).take_id, takeId);
  assert.equal(W.srv.swapSet.findByTakeId(takeId).id, runId);
  const stakeNow = () => W.srv.swapSet.atStake();
  const entry = await until(() => stakeNow().find((s) => s.swap_id === `${runId}:take`), "the take's at-stake entry", WAIT);
  assert.equal(entry.active, true);
  assert.equal(entry.keep_awake, true);
  assert.equal(entry.in_contract, false);
  const text = quit.quitText(stakeNow());
  assert.ok(text && /committed to this swap/.test(text.detail || text.message || JSON.stringify(text)), "the quit guard names it");
  assert.equal(stakeNow().filter((s) => s.active === true).length >= 1, true, "the tray counts it");
  const psb = { started: [], stopped: [], start(kind) {
    this.started.push(kind);
    return this.started.length;
  }, stop(id) {
    this.stopped.push(id);
  } };
  const ka = createKeepAwake({ powerSaveBlocker: psb });
  ka.update(stakeNow());
  assert.equal(ka.held(), true, "keep-awake holds");
  // the page cannot run the take's own steps, nor remove its folder
  for (const id of ["join", "wallet-setup-bob"]) {
    const r = await W.api("POST", "/api/action", { swap: runId, id });
    assert.equal(r.status, 409, id);
  }
  assert.equal((await W.api("POST", "/api/swap/remove", { swap: runId })).status, 409);
  // up to the join, then a restart
  await until(() => {
    mgr().step();
    return count.join === 1;
  }, "the join", WAIT);
  await W.stop();
  W.env.choose.file = null;
  await W.start({ takerCallbacks });
  W.srv.orderbookRoutes.book.ingest(ev);
  // nothing asked: the live record resumes the take at the next tick
  W.srv.takerService.step();
  assert.ok(W.srv.takerService.manager(), "a live take restarts the taker");
  await until(() => {
    W.srv.takerService.step();
    const v = W.srv.takerService.manager().status(takeId);
    return v && ["funding", "checked", "funded"].includes(v.phase) ? v : null;
  }, "funding after the restart", WAIT);
  await until(() => {
    W.srv.takerService.step();
    return M.received.includes("checked");
  }, "the signed check reaches the maker", WAIT);
  assert.deepEqual(count.sign.filter((x) => x === "checked").length >= 1, true);
  assert.equal(count.join, 1, "one join");
  assert.equal(M.takeWraps.size, 1, "one take reached the maker");
  assert.equal(fs.readdirSync(W.env.runsDir).filter((n) => takerOrigin.readOrigin(path.join(W.env.runsDir, n))).length, 1, "one folder");
  assert.ok(count.sign.includes("addresses"));
  const list = await W.api("GET", "/api/orderbook/v2/takes");
  noSecrets(W, list);
  assert.equal(list.body.takes.length, 1);
});

/** Bob's wallet status as the helper prints it: the swap key's own address with `wei` on it. */
function statusOut(wei) {
  return `wallet-status: role bob\nwallet-status-eth: address=${K.BOB_KEY.address} required_wei=5000000000000000 reserve_wei=0 amount_wei=5000000000000000 balance_wei=${wei} shortfall_wei=0 covered=${BigInt(wei) >= 5000000000000000n} key_checked=true\nwallet-status: done\n`;
}

test("TS-SV3: the program's own readiness and outcome; restarts after the take (before the join) and after the signed check: one folder, one take, one join, at stake at boot before any tick; a settled swap ends the take", { timeout: 180_000 }, async (t) => {
  const W = world(t);
  const count = bobSteps(W);
  W.env.steps.results.walletStatus = () => ({ code: 0, stdout: statusOut("5000000000000000"), stderr: "", files: [] });
  // the autopilot approval is the person's, on the swap screen: here it is in force; everything else is the program's own reading
  const takerCallbacks = (real) => ({ readiness: async (id) => ({ ...(await real.readiness(id)), approvalInForce: true }) });
  await W.start({ takerCallbacks });
  const ev = K.offer();
  W.srv.orderbookRoutes.book.ingest(ev);
  const rv = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  const tk = await W.api("POST", "/api/orderbook/v2/take", ref(ev, { terms_hash: rv.body.terms_hash }));
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  const takeId = tk.body.take.take_id;
  const view = () => W.srv.takerService.manager().status(takeId);
  // no maker yet: the take is sent and waits; its folder exists
  const runId = await until(() => {
    W.srv.takerService.step();
    const v = view();
    return v && v.run_id && v.phase !== "mining" && v.outbox_pending === 0 ? v.run_id : null;
  }, "the take sent with its folder", WAIT);
  // restart 1: after the take, before any answer
  await W.stop();
  W.env.stakes.length = 0;
  await W.start({ takerCallbacks });
  W.srv.orderbookRoutes.book.ingest(ev);
  assert.ok(W.srv.swapSet.atStake().some((s) => s.swap_id === `${runId}:take` && s.active === true && s.keep_awake === true), "at stake at boot, before any tick");
  assert.ok(W.env.stakes.some((l) => l.some((s) => s.swap_id === `${runId}:take`)), "the boot emit carried it to the shell");
  // the maker comes up and answers the take it finds on the relays
  const M = await K.testMaker(W.net, W.clock, TT.bindTakerTerms(ev, { bob_noid: K.BOB_NOID, eth_payout: K.BOB_PAYOUT }, { now: W.clock.t }).terms);
  W.makers.push(M);
  await until(() => {
    W.srv.takerService.step();
    return M.received.includes("checked");
  }, "the signed check reaches the maker", WAIT);
  const v1 = view();
  assert.equal(v1.deposit_covered, true, "the program's own wallet reading");
  // restart 2: after the signed check (money may be in the swap)
  await W.stop();
  await W.start({ takerCallbacks });
  W.srv.orderbookRoutes.book.ingest(ev);
  const stake = W.srv.swapSet.atStake();
  assert.ok(stake.some((s) => (s.swap_id === runId || s.swap_id === `${runId}:take`) && s.active === true), "still at stake after the restart");
  W.srv.takerService.step();
  assert.equal(count.join, 1, "one join");
  assert.equal(M.takeWraps.size, 1, "one take reached the maker");
  assert.equal(fs.readdirSync(W.env.runsDir).filter((n) => takerOrigin.readOrigin(path.join(W.env.runsDir, n))).length, 1, "one folder");
  // the swap settles (Bob's tick says done): the outcome ends the take, and its entry leaves the at-stake list
  W.env.writeTick({ dir: path.join(W.env.runsDir, runId) }, "bob", { phase_after: "done" });
  W.clock.t += 60; // past the swap set's run snapshot
  const end = await until(() => {
    W.srv.takerService.step();
    const v = view();
    return v && v.end ? v : null;
  }, "the take ends", WAIT);
  assert.equal(end.end.reason, "settled");
  assert.equal(W.srv.swapSet.atStake().some((s) => s.swap_id === `${runId}:take`), false);
  noSecrets(W, await W.api("GET", "/api/orderbook/v2/takes"));
});

test("TS-SV4: the Parano1d mode and the single-node rule come from the settings: remote mode is carried; mainnet is never single-node", { timeout: 60_000 }, async (t) => {
  const W = world(t, { settings: { ...SETTINGS(), noid_mode: "remote", noid_remote_rpc: "https://n1.example.com", noid_remote_rpc2: "https://n2.example.org", noid_remote_ack: true } });
  await W.start();
  const ev = K.offer();
  W.srv.orderbookRoutes.book.ingest(ev);
  const rv = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  assert.equal(rv.body.terms.noid_mode, "remote");
  assert.equal(rv.body.terms.single_node_ok, false);
  const s2 = SETTINGS();
  s2.eth = { ...s2.eth, production: { ...s2.eth.production, rpc2: null } };
  W.env.setProgramSettings(s2);
  // mainnet without a second Ethereum node: refused at review (and at take) with what to do, never a later bare prepare_failed
  const rv2 = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv2.status, 409);
  assert.equal(rv2.body.code, "NEEDS_TWO_ETH_NODES");
  assert.match(rv2.body.error, /^A swap on Ethereum Mainnet checks every step against two RPC nodes .* Add a second RPC node for Ethereum Mainnet in Settings, then review this offer again\.$/);
  const tk2 = await W.api("POST", "/api/orderbook/v2/take", { ...ref(ev), terms_hash: rv.body.terms_hash });
  assert.equal(tk2.status, 409);
  assert.equal(tk2.body.code, "NEEDS_TWO_ETH_NODES");
  assert.equal(W.srv.takerService.manager() ? W.srv.takerService.manager().list().length : 0, 0, "no take was made");
  // a second node set: reviewed again, never single-node on a mainnet
  const s3 = SETTINGS();
  W.env.setProgramSettings(s3);
  const rv3 = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv3.status, 200, JSON.stringify(rv3.body));
  assert.equal(rv3.body.terms.noid_mode, "local");
  assert.equal(rv3.body.terms.single_node_ok, false, "mainnet: never single-node, whatever the second node setting");
});

test("TS-SV6 (v0.8.0 audit P2-4): a take's folder appears whole (taker-v2.json written before run.json, both flushed, then renamed into place); a crash mid-way leaves no swap folder; a half-made folder is removed at start", { timeout: 60_000 }, async (t) => {
  const W = world(t);
  const count = bobSteps(W);
  const takerCallbacks = { readiness: async () => ({ depositCovered: false, approvalInForce: false, nothingFunded: true }), outcome: async () => null };
  await W.start({ takerCallbacks });
  const ev = K.offer();
  W.srv.orderbookRoutes.book.ingest(ev);
  const rv = await W.api("POST", "/api/orderbook/v2/review", ref(ev));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  const tk = await W.api("POST", "/api/orderbook/v2/take", ref(ev, { terms_hash: rv.body.terms_hash }));
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  const takeId = tk.body.take.take_id;
  const runId = await until(() => {
    const v = W.srv.takerService.manager().status(takeId);
    return (v && v.run_id) || null;
  }, "the swap folder", WAIT);
  const runs = () => fs.readdirSync(W.env.runsDir);
  assert.equal(runs().some((n) => n.startsWith(".new-")), false, "no half-made folder is left");
  const dir = path.join(W.env.runsDir, runId);
  assert.equal(takerOrigin.readOrigin(dir).take_id, takeId);
  assert.ok(fs.statSync(path.join(dir, "run.json")).isFile());

  // the order inside create(): the origin is in the folder before run.json is, and both before the folder has its name
  const rs = require("../lib/runsettings");
  const realWrite = rs.write;
  const origin = { ...takerOrigin.readOrigin(dir), take_id: "77".repeat(32) };
  const terms = TT.bindTakerTerms(ev, { bob_noid: K.BOB_NOID, eth_payout: K.BOB_PAYOUT }, { now: W.clock.t }).terms;
  const seen = [];
  rs.write = (runDir, ...rest) => {
    seen.push({ name: path.basename(runDir), origin: takerOrigin.readOrigin(runDir) !== null });
    throw new Error("the process is killed here");
  };
  try {
    assert.throws(() => W.srv.swapSet.create(TT.formOf(terms), { origin }), (e) => e && e.status === 500);
  } finally {
    rs.write = realWrite;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0].name, /^\.new-[0-9a-f]{32}$/, "run.json is written in the half-made folder");
  assert.equal(seen[0].origin, true, "taker-v2.json is already there");
  assert.equal(W.srv.swapSet.findByTakeId("77".repeat(32)), null, "no swap folder for that take");
  assert.equal(runs().some((n) => n.startsWith(".new-")), false, "the half-made folder is removed");

  // a crash that left one behind: the next start removes it; a name that is not a half-made swap folder is left alone
  const left = path.join(W.env.runsDir, `.new-${"5e".repeat(16)}`);
  fs.mkdirSync(left);
  fs.writeFileSync(path.join(left, "run.json"), "{}\n");
  const other = path.join(W.env.runsDir, ".new-notes");
  fs.mkdirSync(other);
  await W.stop();
  W.env.choose.file = null;
  await W.start({ takerCallbacks });
  assert.equal(fs.existsSync(left), false, "the half-made folder is gone");
  assert.equal(fs.existsSync(other), true, "anything else is kept");
  assert.equal(W.srv.swapSet.findByTakeId(takeId).id, runId, "the take's own folder is found again");
  assert.equal(count.join, 0);
});

test("TS-SV7 (v0.8.0 audit nit): the board's Take check derives the maker secrets once per open key store, not per row: a lock drops the cached public key, another installation derives it again", () => {
  const { createTakerV2Service } = require("../lib/board/taker-v2-service");
  const N = require("../lib/board/note");
  const ev = K.offer();
  const d = ev.tags.find((x) => x[0] === "d")[1];
  let derived = 0;
  let open = true;
  let check = "c1".repeat(16);
  let nostr = Buffer.from(N.generateSecretKey());
  const vault = {
    ready: () => (open ? { ok: true, why: null } : { ok: false, why: "locked" }),
    keyCheck: () => check,
    makerSecrets: () => {
      if (!open) throw new Error("locked");
      derived++;
      return { nostr: Buffer.from(nostr), eth: Buffer.alloc(32, 1), sol: Buffer.alloc(32, 2), btc: Buffer.alloc(32, 3), vaultPass: Buffer.alloc(32, 4) };
    },
  };
  const svc = createTakerV2Service({
    program: { vault },
    swapSet: { programSettings: () => null, create: () => null, get: () => null, list: () => [] },
    book: { getOrderEvent: () => ev },
    readTip: async () => K.TIP,
    deps: { now: () => (K.NOW + 5) * 1000 },
  });
  for (let i = 0; i < 50; i++) assert.deepEqual(svc.verdict(ev.pubkey, d, ev.id), { ok: true, code: null });
  assert.equal(derived, 1, "one derivation for 50 rows");
  // a lock: no cached answer is used, the row still shows (the review checks again); the next unlock derives once more
  open = false;
  assert.deepEqual(svc.verdict(ev.pubkey, d, ev.id), { ok: true, code: null });
  open = true;
  svc.verdict(ev.pubkey, d, ev.id);
  svc.verdict(ev.pubkey, d, ev.id);
  assert.equal(derived, 2);
  // another installation (a restore): a new key check, a new key; this one's own offer is refused
  check = "c2".repeat(16);
  nostr = Buffer.from(K.makerSk);
  assert.deepEqual(svc.verdict(ev.pubkey, d, ev.id), { ok: false, code: "OWN_OFFER" });
  assert.deepEqual(svc.verdict(ev.pubkey, d, ev.id), { ok: false, code: "OWN_OFFER" });
  assert.equal(derived, 3);
});

test("TS-SV8: /v2/review seamlessly follows a republished (maker, d) slot to its fresh event_id; /v2/take strictly requires exact event_id + terms_hash", { timeout: 60_000 }, async (t) => {
  const W = world(t);
  await W.start();
  const d = "d8".repeat(16);
  const ev1 = K.offer(d, { now: K.NOW });
  const ev2 = K.offer(d, { now: K.NOW + 60 });
  assert.notEqual(ev1.id, ev2.id);
  assert.equal(W.srv.orderbookRoutes.book.ingest(ev1).ok, true);
  assert.equal(W.srv.orderbookRoutes.book.ingest(ev2).ok, true);
  // reviewing with the stale ev1.id returns ev2's fresh event_id and terms_hash
  const rv = await W.api("POST", "/api/orderbook/v2/review", ref(ev1));
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  assert.equal(rv.body.event_id, ev2.id);
  assert.equal(rv.body.terms.order.id, ev2.id);
  // taking with the stale ev1.id is strictly refused with OFFER_GONE
  const badTake = await W.api("POST", "/api/orderbook/v2/take", ref(ev1, { terms_hash: rv.body.terms_hash }));
  assert.equal(badTake.status, 404);
  assert.equal(badTake.body.code, "OFFER_GONE");
  // taking with the fresh ev2.id + fresh terms_hash succeeds
  const goodTake = await W.api("POST", "/api/orderbook/v2/take", ref(ev2, { terms_hash: rv.body.terms_hash }));
  assert.equal(goodTake.status, 200, JSON.stringify(goodTake.body));
  assert.equal(goodTake.body.take.order_id, ev2.id);
});
