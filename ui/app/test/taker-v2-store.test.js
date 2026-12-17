"use strict";
// v0.8.0 in-app v2 taker, step 2: the taker's sealed, crash-safe take records. Sealed with the vault's real envelope (desktop/lib/sealed.js, label "board", as
// vault.boardSealer does), bound to their file name; one live take per offer; strict on load; a taker HandoverV2 is rebuilt from the stored terms and snapshot.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const N = require("../lib/board/note");
const G = require("../lib/board/giftwrap");
const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const TT = require("../lib/taker-terms");
const S = require("../lib/board/taker-v2-store");
const sealed = require("../../../desktop/lib/sealed");
const { toChecksum } = require("../lib/walletrun");
const { ALICE_NOID, BOB_NOID } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const RUN_ID = crypto.createHash("sha256").update("no1d-taker-v2-test").digest("hex").slice(0, 32);
const MAKER_ETH = toChecksum("0x" + "11".repeat(20));
const BOB_PAYOUT = toChecksum("0x" + "2a".repeat(20));

/** The vault's board sealer, as desktop/lib/vault.js boardSealer builds it, on a fixed key. */
function vaultSealer(key = crypto.randomBytes(32), runId = RUN_ID) {
  return {
    seal: (plain, fileName) => Buffer.from(sealed.sealToText({ key, label: "board", runId, fileName, plain }), "utf8"),
    open: (blob, fileName) => sealed.open({ key, label: "board", runId, fileName, envelope: blob }),
  };
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "no1d-taker-store-"));
const rmrf = (d) => fs.rmSync(d, { recursive: true, force: true });

const makerSk = N.generateSecretKey();
const makerPub = N.getPublicKey(makerSk);
const events = new Map();
function engineOffer(d) {
  if (!events.has(d)) {
    events.set(
      d,
      ob.buildOrderEvent({ secret: makerSk, d, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: ALICE_NOID, maker_quote_addr: MAKER_ETH, now: NOW, expirySeconds: 3600, powBits: 18 }),
    );
  }
  return events.get(d);
}
const D1 = "a1".repeat(16);
const D2 = "b2".repeat(16);
function bound(d = D1) {
  const event = engineOffer(d);
  const r = TT.bindTakerTerms(event, { bob_noid: BOB_NOID, eth_payout: BOB_PAYOUT }, { now: NOW + 5 });
  assert.equal(r.ok, true, r.why);
  return { event, terms: r.terms, termsHash: r.hash };
}
function store(dir, sealer, now = () => NOW + 10) {
  return new S.TakerV2Store({ dir, sealer, now });
}
const fileOf = (dir, rec) => path.join(dir, `${rec.take_id}.json`);

test("ST1: a new take is written sealed (no key, no terms in clear), owner-only, before anything else of the take; a fresh store reads it back the same", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const rec = st.create(bound());
    assert.equal(rec.phase, "preparing");
    assert.equal(rec.rev, 1);
    assert.equal(rec.run_id, null);
    assert.equal(rec.hv2, null);
    assert.match(rec.take_id, /^[0-9a-f]{64}$/);
    assert.equal(N.getPublicKey(rec.taker_sk), rec.taker_pub);
    assert.notEqual(rec.taker_pub, makerPub);
    const raw = fs.readFileSync(fileOf(dir, rec), "utf8");
    for (const leak of [rec.taker_sk, rec.terms.order.maker_noid, BOB_NOID, BOB_PAYOUT, rec.terms_hash]) assert.equal(raw.includes(leak), false, "nothing of the record in clear");
    assert.ok(sealed.isEnvelope(JSON.parse(raw)));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(fileOf(dir, rec)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    assert.deepEqual(fs.readdirSync(dir), [`${rec.take_id}.json`], "no temporary file left behind");
    const again = store(dir, sealer);
    assert.deepEqual(again.get(rec.take_id), rec);
    assert.deepEqual(again.status(), { records: 1, live: 1, unreadable: [], blocked: false });
  } finally {
    rmrf(dir);
  }
});

test("ST2: the seal binds the record to its file name and to this installation: copied under another take's name, sealed by another key, cut short or rewritten, it does not open, it is listed, left untouched, and blocks every new take", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound(D1));
    const bytes = fs.readFileSync(fileOf(dir, a));
    const otherId = "c3".repeat(32);
    fs.writeFileSync(path.join(dir, `${otherId}.json`), bytes, { mode: 0o600 }); // a copy under another name
    const re = store(dir, sealer);
    assert.deepEqual(re.status().unreadable, [{ file: `${otherId}.json`, why: "SEALED_ELSEWHERE" }]);
    assert.equal(re.canTake(makerPub, D2).code, "STORE_BLOCKED");
    assert.throws(() => re.create(bound(D2)), (e) => e.code === "STORE_BLOCKED");
    assert.deepEqual(fs.readFileSync(path.join(dir, `${otherId}.json`)), bytes, "an unreadable record is never rewritten");
    // sealed under the other name by this installation, but the record inside is take A: the name and the take must agree
    fs.writeFileSync(path.join(dir, `${otherId}.json`), sealer.seal(Buffer.from(JSON.stringify(st.get(a.take_id))), `${otherId}.json`));
    assert.deepEqual(store(dir, sealer).status().unreadable, [{ file: `${otherId}.json`, why: "BAD_RECORD" }]);
    fs.unlinkSync(path.join(dir, `${otherId}.json`));
    // another installation's key
    const foreign = store(dir, vaultSealer());
    assert.deepEqual(foreign.status().unreadable, [{ file: `${a.take_id}.json`, why: "SEALED_ELSEWHERE" }]);
    assert.equal(foreign.get(a.take_id), null);
    // cut short / one byte changed
    fs.writeFileSync(fileOf(dir, a), bytes.subarray(0, bytes.length - 40));
    assert.equal(store(dir, sealer).status().blocked, true);
    const flipped = Buffer.from(bytes);
    flipped[Math.floor(flipped.length / 2)] ^= 0x01;
    fs.writeFileSync(fileOf(dir, a), flipped);
    assert.equal(store(dir, sealer).status().unreadable[0].file, `${a.take_id}.json`);
    // a stray name and a symlink are listed too
    fs.writeFileSync(fileOf(dir, a), bytes);
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    assert.deepEqual(store(dir, sealer).status().unreadable, [{ file: "notes.txt", why: "not a record name" }]);
    fs.unlinkSync(path.join(dir, "notes.txt"));
    if (process.platform !== "win32") {
      const link = path.join(dir, `${"d4".repeat(32)}.json`);
      fs.symlinkSync(fileOf(dir, a), link);
      assert.deepEqual(store(dir, sealer).status().unreadable, [{ file: path.basename(link), why: "NOT_A_FILE" }]);
      fs.unlinkSync(link);
    }
    assert.equal(store(dir, sealer).status().blocked, false);
  } finally {
    rmrf(dir);
  }
});

test("ST3: one live take per offer (maker key + order d), across restarts and re-published events; an ended take frees the offer; another offer of the same maker is free", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound(D1));
    assert.throws(() => st.create(bound(D1)), (e) => e.code === "LIVE_TAKE_EXISTS");
    // the maker re-publishes the same offer (same d, new event id): still the same offer
    const republished = ob.buildOrderEvent({ secret: makerSk, d: D1, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: ALICE_NOID, maker_quote_addr: MAKER_ETH, now: NOW + 1, expirySeconds: 3600, powBits: 18 });
    assert.notEqual(republished.id, a.terms.order.id);
    const rb = TT.bindTakerTerms(republished, { bob_noid: BOB_NOID, eth_payout: BOB_PAYOUT }, { now: NOW + 5 });
    assert.throws(() => st.create({ event: republished, terms: rb.terms, termsHash: rb.hash }), (e) => e.code === "LIVE_TAKE_EXISTS");
    // after a restart too
    const re = store(dir, sealer);
    assert.equal(re.canTake(makerPub, D1).code, "LIVE_TAKE_EXISTS");
    assert.equal(re.liveFor(makerPub, D1).take_id, a.take_id);
    const b = re.create(bound(D2));
    assert.notEqual(b.take_id, a.take_id);
    // ending frees it
    re.end(a.take_id, "declined_busy");
    assert.equal(re.canTake(makerPub, D1).ok, true);
    assert.equal(store(dir, sealer).canTake(makerPub, D1).ok, true);
    const c = re.create(bound(D1));
    assert.notEqual(c.take_id, a.take_id);
    // the count limit
    const small = new S.TakerV2Store({ dir, sealer, now: () => NOW + 10, maxRecords: 3 });
    assert.equal(small.canTake(makerPub, "e5".repeat(16)).code, "STORE_FULL");
  } finally {
    rmrf(dir);
  }
});

test("ST4: two live takes of one offer can only come from outside the store: both are flagged and the store blocks", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound(D1));
    // forge a second, valid record of the same offer (another take id, sealed under its own name)
    const twin = { ...st.get(a.take_id), take_id: "f6".repeat(32) };
    fs.writeFileSync(path.join(dir, `${twin.take_id}.json`), sealer.seal(Buffer.from(JSON.stringify(twin)), `${twin.take_id}.json`));
    const re = store(dir, sealer);
    assert.equal(re.status().blocked, true);
    assert.ok(re.status().unreadable.some((u) => u.why === "DUPLICATE_LIVE_TAKE"));
    assert.equal(re.canTake(makerPub, D2).code, "STORE_BLOCKED");
  } finally {
    rmrf(dir);
  }
});

test("ST5: a save carries the next revision, never changes what the take was made with, and fixes the run id and proof of work once set; an ended take is not changed", () => {
  const dir = tmpDir();
  try {
    const st = store(dir, vaultSealer());
    const a = st.create(bound());
    const next = (over) => ({ ...st.get(a.take_id), rev: st.get(a.take_id).rev + 1, ...over });
    assert.throws(() => st.save({ ...st.get(a.take_id) }), (e) => e.code === "STALE");
    assert.throws(() => st.save({ ...st.get(a.take_id), rev: 3 }), (e) => e.code === "STALE");
    const other = bound(D2);
    for (const [k, v] of [
      ["terms", other.terms],
      ["terms_hash", other.termsHash],
      ["event", other.event],
      ["taker_sk", "11".repeat(32)],
      ["taker_pub", N.getPublicKey("11".repeat(32))],
      ["swap_id", "22".repeat(32)],
      ["created_at", NOW],
      ["hc_lead_max", 81],
    ]) {
      assert.throws(() => st.save(next({ [k]: v })), (e) => e.code === "IMMUTABLE" || e.code === "BAD_RECORD", k);
    }
    st.save(next({ run_id: "ab".repeat(16), pow_nonce: "123", phase: "mining" }));
    assert.throws(() => st.save(next({ run_id: "cd".repeat(16) })), (e) => e.code === "IMMUTABLE");
    assert.throws(() => st.save(next({ run_id: null })), (e) => e.code === "IMMUTABLE");
    assert.throws(() => st.save(next({ pow_nonce: "124" })), (e) => e.code === "IMMUTABLE");
    assert.throws(() => st.save(next({ phase: "flying" })), (e) => e.code === "BAD_RECORD");
    assert.throws(() => st.save(next({ phase: "done" })), (e) => e.code === "BAD_RECORD", "a final phase needs an end");
    assert.throws(() => st.save(next({ extra: 1 })), (e) => e.code === "BAD_RECORD");
    assert.throws(() => st.save(next({ relays: ["ws://plain.example"] })), (e) => e.code === "BAD_RECORD");
    assert.throws(() => st.end(a.take_id, "Bad Reason"), (e) => e.code === "BAD_RECORD");
    const ended = st.end(a.take_id, "cancelled_unfunded");
    assert.deepEqual(ended.end, { reason: "cancelled_unfunded", at: NOW + 10 });
    assert.throws(() => st.save({ ...ended, rev: ended.rev + 1 }), (e) => e.code === "ENDED");
    assert.throws(() => st.save({ take_id: "99".repeat(32), rev: 2 }), (e) => e.code === "NOT_FOUND");
  } finally {
    rmrf(dir);
  }
});

test("ST6: crash at any write: a temporary file left by an interrupted write is never read as the record, the last whole record stands, and a second create of one file cannot succeed", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound());
    const r2 = st.save({ ...st.get(a.take_id), rev: 2, phase: "mining", pow_nonce: "777" });
    // an interrupted later write: the temporary file is there, the rename never happened
    fs.writeFileSync(path.join(dir, `.${a.take_id}.json.999.deadbeef.tmp`), "half a recor");
    const re = store(dir, sealer);
    assert.equal(re.status().blocked, false);
    assert.deepEqual(re.get(a.take_id), r2);
    assert.throws(() => re._writeNew(re.get(a.take_id)), (e) => e.code === "EXISTS");
    assert.deepEqual(store(dir, sealer).get(a.take_id), r2, "the refused create changed nothing");
  } finally {
    rmrf(dir);
  }
});

test("ST7: the hand-over survives a restart: a real taker HandoverV2 built from the stored terms alone takes the stored snapshot, sends the very same take again, and a snapshot that does not fit the terms does not load", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound());
    const h = new HV2.HandoverV2(S.handoverCfgOf(a));
    const out = h.start(NOW + 20);
    const take = out.send.find((m) => m.type === "take");
    assert.ok(take, JSON.stringify(out));
    const powNonce = JSON.parse(take.content).body.pow_nonce;
    const { wrap } = HV2.wrapMessageV2(take.content, a.taker_sk, makerPub, { now: NOW + 20 });
    const saved = st.save({ ...st.get(a.take_id), rev: 2, phase: "sent", pow_nonce: powNonce, hv2: h.snapshot(), outbox: [{ seq: 1, type: "take", wrap, tries: 0, sent_at: null }], relays: ["wss://relay.example.com"] });
    // restart
    const re = store(dir, sealer);
    const rec = re.get(a.take_id);
    assert.deepEqual(rec, saved);
    const h2 = new HV2.HandoverV2(S.handoverCfgOf(rec), rec.hv2);
    assert.deepEqual(h2.snapshot(), h.snapshot());
    // the outbox wrap opens for the maker as the very take that was mined
    const un = HV2.unwrapMessageV2(rec.outbox[0].wrap, makerSk);
    assert.equal(un.ok, true);
    assert.equal(un.msg.type, "take");
    assert.equal(un.author, rec.taker_pub);
    assert.equal(un.msg.body.pow_nonce, powNonce);
    // a fresh machine from the stored record is given the stored nonce (verified, not mined again) and sends the same take
    const h3 = new HV2.HandoverV2(S.handoverCfgOf(rec));
    const again = h3.start(NOW + 30).send.find((m) => m.type === "take");
    assert.equal(JSON.parse(again.content).body.pow_nonce, powNonce);
    assert.equal(S.publicView(rec).hv2_phase, h.s.phase);
    // a snapshot of another fill, sealed in by someone with the key: the record does not load
    const bad = { ...rec, rev: rec.rev, hv2: { ...rec.hv2, fillNoidMicro: "9000000" } };
    fs.writeFileSync(fileOf(dir, rec), sealer.seal(Buffer.from(JSON.stringify(bad)), `${rec.take_id}.json`));
    assert.deepEqual(store(dir, sealer).status().unreadable, [{ file: `${rec.take_id}.json`, why: "BAD_RECORD" }]);
  } finally {
    rmrf(dir);
  }
});

test("ST8: what a record must be on load: terms that match their hash, the signed event of those terms, a key that matches its public key, outbox wraps signed and to the maker", () => {
  const dir = tmpDir();
  try {
    const sealer = vaultSealer();
    const st = store(dir, sealer);
    const a = st.create(bound());
    const base = st.get(a.take_id);
    const other = bound(D2);
    const strangerSk = N.generateSecretKey();
    const { wrap: toStranger } = HV2.wrapMessageV2(
      HV2.serializeMessageV2({ swap: base.swap_id, taker: base.taker_pub, seq: 1, type: "cancel", body: { code: "user" } }),
      base.taker_sk,
      N.getPublicKey(strangerSk),
      { now: NOW },
    );
    const { wrap: big } = G.wrap({ kind: HV2.RUMOR_KIND, content: "x".repeat(S.MAX_WRAP_BYTES), tags: [] }, base.taker_sk, makerPub, { now: NOW });
    const { wrap: good } = G.wrap({ kind: HV2.RUMOR_KIND, content: "ok", tags: [] }, base.taker_sk, makerPub, { now: NOW });
    const cases = {
      terms_changed: { ...base, terms: { ...base.terms, quote_units: "1" } },
      event_of_other_order: { ...base, event: other.event },
      event_forged: { ...base, event: { ...base.event, sig: "00".repeat(64) } },
      key_mismatch: { ...base, taker_pub: N.getPublicKey(N.generateSecretKey()) },
      outbox_to_stranger: { ...base, outbox: [{ seq: 1, type: "cancel", wrap: toStranger, tries: 0, sent_at: null }] },
      outbox_too_big: { ...base, outbox: [{ seq: 1, type: "take", wrap: big, tries: 0, sent_at: null }] },
      outbox_unsigned: { ...base, outbox: [{ seq: 1, type: "take", wrap: { ...good, sig: "11".repeat(64) }, tries: 0, sent_at: null }] },
      outbox_out_of_order: { ...base, outbox: [{ seq: 2, type: "a", wrap: good, tries: 0, sent_at: null }, { seq: 1, type: "b", wrap: good, tries: 0, sent_at: null }] },
      outbox_too_long: { ...base, outbox: Array.from({ length: S.MAX_OUTBOX + 1 }, (_, i) => ({ seq: i + 1, type: "x", wrap: good, tries: 0, sent_at: null })) },
      version: { ...base, v: 2 },
    };
    for (const [name, rec] of Object.entries(cases)) assert.throws(() => S.validateRecord(rec), (e) => e.code === "BAD_RECORD", name);
    // the full outbox of small wraps is fine
    assert.doesNotThrow(() => S.validateRecord({ ...base, outbox: Array.from({ length: S.MAX_OUTBOX }, (_, i) => ({ seq: i + 1, type: "x", wrap: good, tries: 0, sent_at: null })) }));
    // and each bad shape, written sealed under the right name, makes the record unreadable (never loaded)
    fs.writeFileSync(fileOf(dir, base), sealer.seal(Buffer.from(JSON.stringify(cases.terms_changed)), `${base.take_id}.json`));
    assert.equal(store(dir, sealer).status().unreadable[0].why, "BAD_RECORD");
  } finally {
    rmrf(dir);
  }
});

test("ST9: no secret leaves the store: public views, status and every error text are free of the take key; the store refuses to work without a sealer or in a relative folder", () => {
  const dir = tmpDir();
  try {
    const st = store(dir, vaultSealer());
    const a = st.create(bound());
    const texts = [JSON.stringify(st.list()), JSON.stringify(st.status()), JSON.stringify(st.liveFor(makerPub, D1)), JSON.stringify(S.publicView(a))];
    const errs = [];
    for (const f of [() => st.save({ ...a }), () => st.save({ ...a, rev: 2, taker_sk: "00".repeat(32) }), () => st.create(bound()), () => S.validateRecord({ ...a, taker_pub: "ff".repeat(32) })]) {
      try {
        f();
      } catch (e) {
        errs.push(`${e.code} ${e.message}`);
      }
    }
    assert.equal(errs.length, 4);
    for (const t of [...texts, ...errs]) assert.equal(t.includes(a.taker_sk), false, t);
    assert.equal(Object.keys(S.publicView(a)).some((k) => /sk|secret|wrap|event/.test(k)), false);
    assert.throws(() => new S.TakerV2Store({ dir, sealer: null }), (e) => e.code === "NO_SEALER");
    assert.throws(() => new S.TakerV2Store({ dir, sealer: { seal() {} } }), (e) => e.code === "NO_SEALER");
    assert.throws(() => new S.TakerV2Store({ dir: "relative/dir", sealer: vaultSealer() }), (e) => e.code === "BAD_DIR");
    if (process.platform !== "win32") {
      const link = path.join(os.tmpdir(), `no1d-taker-link-${process.pid}`);
      fs.symlinkSync(dir, link);
      try {
        assert.throws(() => new S.TakerV2Store({ dir: link, sealer: vaultSealer() }), (e) => e.code === "BAD_DIR");
      } finally {
        fs.unlinkSync(link);
      }
    }
  } finally {
    rmrf(dir);
  }
});

test("ST10: the record keeps no coin key: with every take record gone, nothing of the swap's own wallet or run folder lived in it", () => {
  const dir = tmpDir();
  try {
    const st = store(dir, vaultSealer());
    const a = st.create(bound());
    assert.deepEqual(Object.keys(a).sort(), [...S.RECORD_KEYS].sort());
    for (const k of Object.keys(a)) assert.equal(/eth_?key|wallet|passphrase|seed|mnemonic|opening/.test(k), false, k);
    // the only secret is the one-time messaging key of this take (never a swap key: it is not the bound refund or payout address)
    assert.equal(N.getPublicKey(a.taker_sk), a.taker_pub);
  } finally {
    rmrf(dir);
  }
});
