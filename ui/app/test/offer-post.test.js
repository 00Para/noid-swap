"use strict";
// "Post to the offers board" (lib/offerpost.js, the routes of server.js, the card's block): the offer note must pass the public board's crawler, the person's click is the only send
// (and "taken" the only automatic one), the posting key is fresh per offer, and a failed send never touches the swap. No relay is opened: `publish` is a stub, the real relay client is never built.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const op = require("../lib/offerpost");
const note = require("../lib/board/note");
const inv = require("../lib/invitation");
const Practice = require("../lib/practice");
const { makeEnv, writeRealTick } = require("./program-harness");
const { makeSettings, BOB_ETH } = require("./steps-fixtures/settings");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const SEPOLIA = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const MAINNET = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const BOB = makeSettings({ role: "bob", contract: SEPOLIA, alice_noid: null, alice_eth: null, bob_eth: null });
const BOB_MAIN = (over = {}) => makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: MAINNET, amount_micronoid: "20000000000", amount_wei: "1000000000000000000", alice_noid: null, alice_eth: null, bob_eth: null, ...over });
const CODE = inv.encodeCode(BOB, BOB_ETH);
const NOW = 1_800_000_000;

// ------------------------------------------------------------------------------------------------ a port of the board's crawler checks (scripts/update-offers.mjs validateOfferEvent of the web copy)
// Everything in it is written from the crawler's rules, not from lib/offerpost.js: the pins and caps are the web copy's own table, kept here as literals.
const WEB = {
  mainnet: { pin: "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70", maxNoid: 20_000_000_000n, maxEth: 1_000_000_000_000_000_000n, versions: [1] },
  sepolia: { pin: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", maxNoid: 20_000_000n, maxEth: 10_000_000_000_000_000n, versions: [1, 2] },
};
const zeroBits = (hex) => {
  let n = 0;
  for (const ch of hex) {
    const v = parseInt(ch, 16);
    if (v === 0) n += 4;
    else return n + (Math.clz32(v) - 28);
  }
  return n;
};
const one = (ev, name) => {
  const t = ev.tags.filter((x) => x[0] === name);
  return t.length === 1 && t[0].length === 2 ? t[0][1] : null;
};
function crawler(ev, nowSec) {
  const bad = (reason) => ({ ok: false, reason });
  if (!note.verifyEvent(ev)) return bad("id or signature");
  if (Object.keys(ev).length !== 7 || ev.kind !== 32871 || ev.content !== "") return bad("shape");
  if (!ev.tags.some((t) => t.length === 2 && t[0] === "t" && t[1] === "no1d-swap-web-v1")) return bad("topic");
  const d = one(ev, "d");
  if (d === null || !/^[0-9a-f]{32}$/.test(d)) return bad("d");
  const sts = ev.tags.filter((t) => t[0] === "status");
  if (sts.length > 1) return bad("status twice");
  let status = "open";
  if (sts.length === 1) {
    if (sts[0].length !== 2 || !["open", "taken", "closed"].includes(sts[0][1])) return bad("status");
    status = sts[0][1];
  }
  if (ev.created_at > nowSec + 300) return bad("future");
  if (ev.created_at < nowSec - 86400) return bad("old");
  const e = one(ev, "expiration");
  if (e === null || !/^\d{1,12}$/.test(e)) return bad("expiration");
  const exp = Number(e);
  if (exp <= ev.created_at) return bad("expiration before");
  if (exp > ev.created_at + 86400 + 300) return bad("expiration too late");
  const expired = exp <= nowSec;
  if (status === "open" && expired) return bad("expired");
  const nt = ev.tags.filter((t) => t[0] === "nonce");
  if (nt.length !== 1 || nt[0].length !== 3 || !/^\d+$/.test(nt[0][1]) || !/^\d+$/.test(nt[0][2])) return bad("nonce tag");
  const target = Number(nt[0][2]);
  if (target < 16) return bad("target below 16");
  if (zeroBits(ev.id) < target) return bad("difficulty below target");
  if (status !== "open") return { ok: true, status, d, pubkey: ev.pubkey, created_at: ev.created_at };
  const inviteTags = ev.tags.filter((t) => t[0] === "invite");
  const noteTags = ev.tags.filter((t) => t[0] === "note");
  if (inviteTags.length !== 1 || inviteTags[0].length !== 2 || !inviteTags[0][1].trim().startsWith("no1dinv1:")) return bad("invite tag");
  if (noteTags.length > 1 || (noteTags.length === 1 && noteTags[0].length !== 2)) return bad("note tag");
  const rawNote = noteTags.length ? noteTags[0][1] : "";
  if (rawNote.includes("no1dinv1:")) return bad("invite code in note");
  const dec = inv.parseCode(inviteTags[0][1].trim());
  if (!dec.ok) return bad("invite code");
  const f = dec.fields;
  const spec = WEB[f.profile === "production" ? "mainnet" : f.profile];
  if (!spec) return bad("network");
  if (f.contract.toLowerCase() !== spec.pin.toLowerCase()) return bad("unpinned");
  if (f.bob_eth.toLowerCase() === f.contract.toLowerCase() || /^0x0{40}$/i.test(f.bob_eth)) return bad("bob_eth");
  const micro = BigInt(Math.round(Number(f.noid_amount) * 1e6));
  const wei = BigInt(Math.round(Number(f.eth_amount) * 1e18));
  if (micro <= 0n || micro > spec.maxNoid) return bad("noid cap");
  if (wei <= 0n || wei > spec.maxEth + 1_000_000_000_000n) return bad("eth cap");
  if (!spec.versions.includes(Number(f.contract_version))) return bad("version");
  // the crawler cleans the note with its sanitizeDisplayText to 140 characters; a note that is already clean must come out unchanged
  const shown = op.sanitizeDisplayText(rawNote, 140);
  if (shown !== rawNote) return bad("note changes when cleaned");
  return { ok: true, status: "open", d, pubkey: ev.pubkey, created_at: ev.created_at, note: shown, fields: f };
}
/** NIP-33: the newest note of each (pubkey, d) wins; the same second goes to the lower id. */
function latestPerKey(events) {
  const m = new Map();
  for (const ev of events) {
    const k = `${ev.pubkey}:${one(ev, "d")}`;
    const old = m.get(k);
    if (!old || ev.created_at > old.created_at || (ev.created_at === old.created_at && ev.id < old.id)) m.set(k, ev);
  }
  return [...m.values()];
}

// ------------------------------------------------------------------------------------------------ helpers
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-offer-"));
}
function stub(over = {}) {
  const sent = [];
  const fn = async (ev) => {
    sent.push(ev);
    if (over.fail) throw new Error(over.fail === true ? "the relays could not be reached" : over.fail);
    return { accepted: over.accepted === undefined ? 3 : over.accepted, total: 3 };
  };
  fn.sent = sent;
  return fn;
}
const poster = (publish, clock = { now: NOW }) => ({ p: op.createPoster({ publish, now: () => clock.now }), clock });
const confirmFor = (o) => op.previewOf(o).digest;

// ------------------------------------------------------------------------------------------------ the event against the board's crawler
test("an open offer passes the crawler's checks: id, signature, 16-bit work, expiry window, invite and note rules, on Sepolia and on mainnet", async () => {
  for (const [label, code] of [["sepolia", CODE], ["mainnet at the caps", inv.encodeCode(BOB_MAIN(), BOB_ETH)]]) {
    for (const text of ["", "Evenings, UTC", "5 NOID for 0.001 ETH, fast"]) {
      const pub = stub();
      const dir = tmpDir();
      const { p } = poster(pub);
      const o = { code, note: text, markTaken: true };
      await p.post({ dir, ...o, confirm: confirmFor(o) });
      assert.equal(pub.sent.length, 1);
      const r = crawler(pub.sent[0], NOW);
      assert.equal(r.ok, true, `${label} ${JSON.stringify(text)}: ${r.reason}`);
      assert.equal(r.note || "", text);
      assert.deepEqual(Object.keys(pub.sent[0]).sort(), ["content", "created_at", "id", "kind", "pubkey", "sig", "tags"]);
      assert.deepEqual(pub.sent[0].tags.map((t) => t[0]), text ? ["d", "t", "expiration", "status", "invite", "note", "nonce"] : ["d", "t", "expiration", "status", "invite", "nonce"]);
    }
  }
});

test("the work is at least 16 leading zero bits and the nonce tag commits to the target; a note that commits lower or does not reach its target fails the port", async () => {
  const pub = stub();
  const { p } = poster(pub);
  const o = { code: CODE, note: "", markTaken: true };
  await p.post({ dir: tmpDir(), ...o, confirm: confirmFor(o) });
  const ev = pub.sent[0];
  assert.ok(zeroBits(ev.id) >= 16, ev.id);
  const nonce = ev.tags.find((t) => t[0] === "nonce");
  assert.equal(nonce.length, 3);
  assert.ok(Number(nonce[2]) >= 16);
  // a forged lower target (re-signed so the id and signature are right) fails the port: the port really checks the commitment
  const sk = note.generateSecretKey();
  const low = note.finalizeEvent({ kind: 32871, created_at: NOW, tags: ev.tags.filter((t) => t[0] !== "nonce").concat([["nonce", "0", "8"]]), content: "" }, sk);
  assert.equal(crawler(low, NOW).ok, false);
  assert.equal(op.MIN_POW_BITS, 16);
});

test("the expiry is 24 hours and inside the board's window; created_at is now", async () => {
  const pub = stub();
  const { p } = poster(pub);
  const o = { code: CODE, note: "", markTaken: false };
  await p.post({ dir: tmpDir(), ...o, confirm: confirmFor(o) });
  const ev = pub.sent[0];
  assert.equal(ev.created_at, NOW);
  assert.equal(Number(ev.tags.find((t) => t[0] === "expiration")[1]), NOW + 86400);
  assert.equal(crawler(ev, NOW + 86399).ok, true);
});

// ------------------------------------------------------------------------------------------------ the note
test("the note is cleaned with the board's own rules and capped at 140 characters", () => {
  assert.equal(op.cleanNote("  hello\n\tworld  "), "hello world");
  assert.equal(op.cleanNote("a​b‮c"), "abc");
  assert.equal(op.cleanNote(undefined), "");
  assert.equal(op.cleanNote(""), "");
  assert.equal(op.cleanNote("x".repeat(140)), "x".repeat(140));
  assert.throws(() => op.cleanNote("x".repeat(141)), /140 characters/);
  assert.throws(() => op.cleanNote("é".repeat(600) + "x"), /too long/);
  assert.throws(() => op.cleanNote(42), /plain text/);
  // marks pile up: the board keeps two, so does this
  assert.equal(op.cleanNote("á́́́"), "á́");
  // what comes out is what the crawler would show: cleaning it again changes nothing
  for (const t of ["  spaced   out ", "tab\there", "emoji \u{1F600} ok", "é"]) assert.equal(op.sanitizeDisplayText(op.cleanNote(t), 140), op.cleanNote(t));
});

test("a note with an invitation code in it is refused, in any letter case and with the board's hidden characters inside the prefix", () => {
  for (const t of ["see no1dinv1:AAAA", "NO1DINV1:x", "No1dInv1: x", "no1d​inv1:x", "no1dinv‮1:y", "x".repeat(10) + CODE]) assert.throws(() => op.cleanNote(t), /invitation code/, JSON.stringify(t));
  // the tag form: an event with the code in its note is dropped by the port
  const sk = note.generateSecretKey();
  const ev = op.buildEvent({ secret: sk, d: "cd".repeat(16), status: "open", code: CODE, note: "ok", now: NOW, expiresAt: NOW + 86400 });
  const tags = ev.tags.map((t) => (t[0] === "note" ? ["note", "no1dinv1:zzz"] : t)).filter((t) => t[0] !== "nonce");
  const forged = note.finalizeEvent(op.buildEvent.length ? { kind: 32871, created_at: NOW, tags, content: "" } : null, sk);
  assert.equal(crawler(forged, NOW).ok, false); // no work either: the port says so first; the note rule is covered by the cleanNote throws above
});

// ------------------------------------------------------------------------------------------------ caps and pins
test("the board's caps and pins are kept: the caps exactly, one unit over refused, an unpinned contract refused", () => {
  const atCap = inv.encodeCode(BOB_MAIN(), BOB_ETH);
  assert.equal(op.termsOf(atCap).spec.network, "mainnet");
  const overNoid = BOB_MAIN({ amount_micronoid: "20000000001" });
  assert.throws(() => inv.encodeCode(overNoid, BOB_ETH)); // the invitation itself refuses it, so no code can be offered
  assert.throws(() => op.termsOf(inv.encodeCode({ ...BOB, contract: "0x" + "ab".repeat(20) }, BOB_ETH)), /pinned contract/);
  assert.throws(() => op.termsOf(inv.encodeCode({ ...BOB_MAIN(), contract: SEPOLIA }, BOB_ETH)), /pinned contract/);
  assert.throws(() => op.termsOf(CODE.slice(0, -2) + "xx"), /./);
  assert.throws(() => op.termsOf("not a code"), /./);
  // Bob's ETH address cannot be the contract (refused at the invitation level too — F-32)
  assert.throws(() => inv.encodeCode(BOB, SEPOLIA), /bob_eth/);
  // the program's own caps and the board's are the same numbers
  assert.equal(op.SPECS.production.maxNoidMicro, WEB.mainnet.maxNoid);
  assert.equal(op.SPECS.production.maxEthWei, WEB.mainnet.maxEth);
  assert.equal(op.SPECS.sepolia.maxNoidMicro, WEB.sepolia.maxNoid);
  assert.equal(op.SPECS.sepolia.maxEthWei, WEB.sepolia.maxEth);
});

// ------------------------------------------------------------------------------------------------ the click, the key, the replacement
test("nothing is posted without the confirm: no digest, a wrong digest and a digest of another note all refuse before any send or any file", async () => {
  const pub = stub();
  const dir = tmpDir();
  const { p } = poster(pub);
  const good = { code: CODE, note: "hello", markTaken: true };
  for (const confirm of [undefined, "", "0".repeat(32), confirmFor({ ...good, note: "other" }), confirmFor({ ...good, markTaken: false }), 5]) {
    await assert.rejects(() => p.post({ dir, ...good, confirm }), (e) => e.status === 409 && /confirm/.test(e.message));
  }
  assert.equal(pub.sent.length, 0);
  assert.equal(fs.existsSync(path.join(dir, op.FILE)), false);
  await p.post({ dir, ...good, confirm: confirmFor(good) });
  assert.equal(pub.sent.length, 1);
});

test("the posting key is fresh per offer, is not any swap key, never leaves the module and is kept owner-only for later status notes", async () => {
  const swapKey = crypto.randomBytes(32).toString("hex"); // stands for the swap's own key and the vault's secrets
  const keys = new Set();
  const pubs = new Set();
  for (let i = 0; i < 3; i++) {
    const pub = stub();
    const dir = tmpDir();
    const { p } = poster(pub);
    const o = { code: CODE, note: "", markTaken: true };
    const view = await p.post({ dir, ...o, confirm: confirmFor(o) });
    const st = op.readState(dir);
    keys.add(st.secret);
    pubs.add(pub.sent[0].pubkey);
    assert.equal(pub.sent[0].pubkey, st.pub);
    assert.equal(note.getPublicKey(st.secret), st.pub);
    assert.notEqual(st.secret, swapKey);
    assert.ok(!JSON.stringify(view).includes(st.secret), "the page's view holds no key");
    assert.ok(!JSON.stringify(pub.sent[0]).includes(st.secret));
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, op.FILE)).mode & 0o077, 0, "owner-only");
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 0);
  }
  assert.equal(keys.size, 3);
  assert.equal(pubs.size, 3);
  // the sidecar read back holds no swap material: the keys of the file are fixed
  const st = op.readState(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("no1d-offer-")).map((n) => path.join(os.tmpdir(), n)).find((d) => fs.existsSync(path.join(d, op.FILE))));
  assert.deepEqual(Object.keys(st).sort(), ["accepted", "created_at", "d", "error", "expires_at", "last_created_at", "mark_taken", "note", "pub", "published_status", "secret", "status", "v"].concat(st.ids !== undefined ? ["ids"] : []).concat(st.attempted_at !== undefined ? ["attempted_at"] : []).sort());
});

test("taken and closed notes replace the open one by (pubkey, d): the newest wins, the status notes carry no invitation and still pass the port", async () => {
  const pub = stub();
  const dir = tmpDir();
  const clock = { now: NOW };
  const { p } = poster(pub, clock);
  const o = { code: CODE, note: "n", markTaken: true };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  clock.now = NOW + 600;
  const v1 = await p.setStatus({ dir, status: "taken" });
  assert.equal(v1.status, "taken");
  assert.equal(v1.published_status, "taken");
  clock.now = NOW + 900;
  const v2 = await p.setStatus({ dir, status: "closed" });
  assert.equal(v2.status, "closed");
  const [open, taken, closed] = pub.sent;
  assert.equal(open.pubkey, taken.pubkey);
  assert.equal(open.pubkey, closed.pubkey);
  assert.equal(open.tags.find((t) => t[0] === "d")[1], closed.tags.find((t) => t[0] === "d")[1]);
  for (const ev of [taken, closed]) {
    assert.equal(crawler(ev, ev.created_at).ok, true, crawler(ev, ev.created_at).reason);
    assert.ok(!ev.tags.some((t) => t[0] === "invite" || t[0] === "note"));
    assert.ok(zeroBits(ev.id) >= 16);
  }
  assert.equal(latestPerKey([open, taken, closed]).length, 1);
  assert.equal(one(latestPerKey([open, taken, closed])[0], "status"), "closed");
  assert.equal(one(latestPerKey([closed, open, taken])[0], "status"), "closed"); // the order the relays serve them in does not matter
  // a note in the same second as the one before is still newer: the board would otherwise keep the old one
  const clock2 = { now: NOW };
  const pub2 = stub();
  const dir2 = tmpDir();
  const q = poster(pub2, clock2).p;
  await q.post({ dir: dir2, ...o, confirm: confirmFor(o) });
  await q.setStatus({ dir: dir2, status: "closed" });
  assert.ok(pub2.sent[1].created_at > pub2.sent[0].created_at);
  // the status note's expiry covers the open note's, inside the board's 24 hours
  assert.ok(Number(closed.tags.find((t) => t[0] === "expiration")[1]) >= NOW + 86400);
  // a withdrawn offer is not taken again, and a swap with no offer has nothing to change
  await assert.rejects(() => p.setStatus({ dir, status: "taken" }), /withdrawn/);
  await assert.rejects(() => p.setStatus({ dir: tmpDir(), status: "closed" }), /no offer/);
  await assert.rejects(() => p.setStatus({ dir, status: "open" }), /taken or closed/);
});

test("a second post of an offer that is up is refused; a withdrawn one is not posted again before it has expired; an expired one can be", async () => {
  const pub = stub();
  const dir = tmpDir();
  const clock = { now: NOW };
  const { p } = poster(pub, clock);
  const o = { code: CODE, note: "", markTaken: true };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  await assert.rejects(() => p.post({ dir, ...o, confirm: confirmFor(o) }), /already up/);
  await p.setStatus({ dir, status: "closed" });
  await assert.rejects(() => p.post({ dir, ...o, confirm: confirmFor(o) }), /not posted again/);
  clock.now = NOW + 2 * 86400;
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  assert.equal(pub.sent.length, 3);
  assert.notEqual(pub.sent[2].pubkey, pub.sent[0].pubkey, "a new offer gets a new key");
});

// ------------------------------------------------------------------------------------------------ failures
test("a relay failure leaves the swap untouched, keeps the key, says what happened, and the retry sends the same offer again", async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "bob.swap.json"), "SWAP FILE BYTES");
  fs.writeFileSync(path.join(dir, "run.json"), "{}");
  const before = fs.readdirSync(dir).filter((n) => n !== op.FILE).map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]);
  const down = stub({ fail: "the relays could not be reached" });
  const clock = { now: NOW };
  const first = poster(down, clock).p;
  const o = { code: CODE, note: "hello", markTaken: true };
  const v = await first.post({ dir, ...o, confirm: confirmFor(o) }); // does not throw: the failure is the offer's state, not the swap's
  assert.equal(v.accepted, 0);
  assert.equal(v.published_status, null);
  assert.equal(v.pending, true);
  assert.match(v.error, /could not be reached/);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== op.FILE).map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]), before);
  const st = op.readState(dir);
  // no relay took it: every relay said no
  const none = stub({ accepted: 0 });
  const v0 = await poster(none, clock).p.republish({ dir, code: CODE });
  assert.equal(v0.accepted, 0);
  assert.match(v0.error, /No relay accepted/);
  // then the relays are back: the same key and d, a newer note
  const up = stub();
  clock.now = NOW + 30;
  const v2 = await poster(up, clock).p.republish({ dir, code: CODE });
  assert.equal(v2.pending, false);
  assert.equal(v2.published_status, "open");
  assert.equal(up.sent[0].pubkey, st.pub);
  assert.equal(up.sent[0].tags.find((t) => t[0] === "d")[1], st.d);
  assert.ok(up.sent[0].created_at > none.sent[0].created_at);
  assert.equal(crawler(up.sent[0], clock.now).ok, true);
  assert.equal(one(up.sent[0], "expiration"), String(NOW + 86400), "the retry keeps the original expiry");
  await assert.rejects(() => poster(up, clock).p.republish({ dir: tmpDir(), code: CODE }), /no open offer/);
});

test("a state file that cannot be written posts nothing", async () => {
  const pub = stub();
  const { p } = poster(pub);
  const o = { code: CODE, note: "", markTaken: true };
  await assert.rejects(() => p.post({ dir: path.join(tmpDir(), "missing"), ...o, confirm: confirmFor(o) }), /Nothing was posted/);
  assert.equal(pub.sent.length, 0);
});

// ------------------------------------------------------------------------------------------------ the automatic "taken"
async function waitUntil(pred, ms = 15000) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 15));
}

test("taken is sent by itself only when the choice was ticked and Alice's funding is seen; failures are retried at most every five minutes, six times", async () => {
  for (const [mark, seen, want] of [[true, true, 1], [true, false, 0], [false, true, 0], [false, false, 0]]) {
    const pub = stub();
    const dir = tmpDir();
    const { p } = poster(pub);
    const o = { code: CODE, note: "", markTaken: mark };
    await p.post({ dir, ...o, confirm: confirmFor(o) });
    pub.sent.length = 0;
    assert.equal(p.autoTaken({ dir, fundingSeen: seen }), want === 1, `mark ${mark} seen ${seen}`);
    if (want) await waitUntil(() => pub.sent.length >= want);
    else await new Promise((r) => setTimeout(r, 30));
    assert.equal(pub.sent.length, want);
    if (want) assert.equal(one(pub.sent[0], "status"), "taken");
  }
  // a swap that never had an offer: nothing
  const { p } = poster(stub());
  assert.equal(p.autoTaken({ dir: tmpDir(), fundingSeen: true }), false);
  // retries
  const down = stub({ fail: true });
  const clock = { now: NOW };
  const q = poster(stub(), clock).p;
  const dir = tmpDir();
  const o = { code: CODE, note: "", markTaken: true };
  await q.post({ dir, ...o, confirm: confirmFor(o) });
  const flaky = poster(down, clock).p;
  let sends = 0;
  for (let i = 0; i < 40; i++) {
    if (flaky.autoTaken({ dir, fundingSeen: true })) {
      sends++;
      await waitUntil(() => down.sent.length >= sends);
    }
    clock.now += 60;
  }
  assert.equal(sends, 6, "six tries, five minutes apart, then it waits for the person's button");
  assert.equal(down.sent.length, 6);
});

// ------------------------------------------------------------------------------------------------ the real publisher
test("the real publisher uses the three fixed wss relays only and closes its pool", async () => {
  assert.deepEqual([...op.RELAYS], ["wss://nos.lol", "wss://relay.primal.net", "wss://relay.snort.social"]);
  const opened = [];
  class FakeWS {
    constructor(url) {
      opened.push(url);
      this.url = url;
      this.readyState = 0;
      setTimeout(() => {
        this.readyState = 1;
        this.onopen && this.onopen({});
        this.addEventListener && 0;
      }, 0);
    }
    addEventListener(t, fn) {
      this["on" + t] = fn;
    }
    send(frame) {
      const m = JSON.parse(frame);
      setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(["OK", m[1].id, true, ""]) }), 0);
    }
    close() {
      this.readyState = 3;
    }
  }
  const sk = note.generateSecretKey();
  const ev = op.buildEvent({ secret: sk, d: "ef".repeat(16), status: "closed", now: NOW, expiresAt: NOW + 3600 });
  const r = await op.relayPublisher({ WebSocket: FakeWS })(ev);
  assert.deepEqual(opened.sort(), [...op.RELAYS].sort());
  assert.ok(opened.every((u) => u.startsWith("wss://")));
  assert.equal(r.total, 3);
});

// ------------------------------------------------------------------------------------------------ the practice swap
test("practice: the offer move is simulated: no key, no file, no publisher, and the step does not advance", () => {
  const host = Practice.createHost();
  const s = Practice.start(host, { scenario: "settled", role: "bob" }, NOW); // Bob's practice begins at the invitation step
  assert.equal(s.action.kind, "invitation");
  assert.equal(s.action.offer.done, false);
  assert.match(s.action.offer.note, /nothing is posted/i);
  const out = Practice.act(host, { id: s.id, act: "post_offer" }, NOW);
  assert.equal(out.action.kind, "invitation", "the step stays");
  assert.equal(out.action.offer.done, true);
  assert.ok(!/wss:|nos.lol|pubkey|nsec|offer-post/.test(JSON.stringify(out)), "no relay, no key, no file name");
});

// ------------------------------------------------------------------------------------------------ the routes
const bobWithKey = (env, settings) => {
  const b = env.addSwap({ role: "bob", settings: { contract: SEPOLIA, ...(settings || {}) } });
  fs.writeFileSync(path.join(b.dir, "wallet-addresses.txt"), `ROLE=bob\nBOB_ETH=${BOB_ETH}\n`);
  return b;
};

test("routes: the preview sends nothing, the post needs its digest, the payload shows the offer without the key, withdraw posts closed, the audit has the notes", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const b = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: pub });
    let r = await api("POST", "/api/offerpost/preview", { swap: b.id, note: "  hello  ", mark_taken: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const pv = r.body.preview;
    assert.equal(pv.note, "hello");
    assert.deepEqual(pv.relays, [...op.RELAYS]);
    assert.ok(pv.lines.some((l) => l.k === "Your ETH address" && l.v === BOB_ETH));
    assert.ok(pv.lines.some((l) => l.k === "Stays up" && /24 hours/.test(l.v)));
    assert.equal(pub.sent.length, 0, "a preview is not a send");
    assert.equal(fs.existsSync(path.join(b.dir, op.FILE)), false);

    r = await api("POST", "/api/offerpost/post", { swap: b.id, note: "hello", mark_taken: true });
    assert.equal(r.status, 409);
    r = await api("POST", "/api/offerpost/post", { swap: b.id, note: "other", mark_taken: true, digest: pv.digest });
    assert.equal(r.status, 409);
    assert.equal(pub.sent.length, 0);

    r = await api("POST", "/api/offerpost/post", { swap: b.id, note: "hello", mark_taken: true, digest: pv.digest });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(pub.sent.length, 1);
    assert.equal(crawler(pub.sent[0], Math.floor(Date.now() / 1000)).ok, true);
    assert.equal(r.body.offer.accepted, 3);

    const st = op.readState(b.dir);
    const run = await api("GET", `/api/run?swap=${b.id}`);
    assert.equal(run.status, 200);
    assert.equal(run.body.program.offer_post.posted.status, "open");
    assert.equal(run.body.program.offer_post.can_post, false);
    assert.ok(!run.text.includes(st.secret), "the key is never in the page's payload");
    assert.ok(!/no1dinv1:/.test(JSON.stringify(run.body.program.offer_post)), "nor the code");

    r = await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", withdraw: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.offer.status, "closed");
    assert.equal(pub.sent.length, 3, "the closed note, then the deletion request");
    assert.equal(one(pub.sent[1], "status"), "closed");
    assert.equal(pub.sent[2].kind, 5);
    r = await api("POST", "/api/offerpost/status", { swap: b.id, status: "bogus" });
    assert.equal(r.status, 400);
    const notes = srv.swapSet.get(b.id).audit.all().filter((x) => /^offer-/.test(x.action));
    assert.deepEqual(notes.map((x) => x.action), ["offer-post", "offer-status"]);
    assert.ok(notes.every((x) => !/secret|no1dinv1/.test(JSON.stringify(x))));
  } finally {
    await env.cleanup();
  }
});

test("routes: a relay failure answers the offer's own state (200 with the error), never an error that touches the swap; Alice's swap and a swap whose funding is seen are refused", async () => {
  const env = makeEnv();
  try {
    const down = stub({ fail: "the relays could not be reached" });
    const b = bobWithKey(env);
    const a = env.addSwap({ role: "alice" });
    const b2 = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: down });
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    let r = await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.offer.pending, true);
    assert.match(r.body.offer.error, /could not be reached/);
    // Alice has no offer to post
    r = await api("POST", "/api/offerpost/preview", { swap: a.id, note: "", mark_taken: false });
    assert.equal(r.status, 409);
    // once Alice's funding is seen the person cannot post a new offer
    writeRealTick(b2, "bob", { now: 1, phase_after: "funded", events_applied_to_file: false, intent: { status: "none", intent: null }, action: { action: "wait", reason: "x" }, notes: [] }, Math.floor(Date.now() / 1000));
    srv.swapSet.get(b2.id).snapshot = null; // the set keeps a reading of the folder for 2.5 s
    r = await api("POST", "/api/offerpost/preview", { swap: b2.id, note: "", mark_taken: false });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /funding is already seen/);
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------------------------------------ the card
test("the card: the button only previews; the publish button posts with the preview's digest; the plain sentence and the network use are on screen", async () => {
  const calls = [];
  const offer = { can_post: true, why: null, network: "sepolia", relays: [...op.RELAYS], expiry_hours: 24, note_max: 140, posted: null };
  const preview = { lines: [{ k: "Network", v: "Sepolia (a test network)" }, { k: "Note", v: "hi" }], note: "hi", network: "sepolia", label: "Sepolia (a test network)", relays: [...op.RELAYS], expiry_hours: 24, mark_taken: true, digest: "d".repeat(32) };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({
        status: 200,
        body: F.runPayload("bob", {
          jobs: [F.job("setup"), F.job("wallet-setup-bob")],
          wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } },
          program: { swap: null, own_noid: null, offer_post: offer },
        }),
      }),
      "POST /api/offerpost/preview": (u, b) => {
        calls.push(["preview", b]);
        return { status: 200, body: { ok: true, preview } };
      },
      "POST /api/offerpost/post": (u, b) => {
        calls.push(["post", b]);
        return { status: 200, body: { ok: true, offer: { status: "open" } } };
      },
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const text = () => textOf(page.byId("pg-card"));
  assert.match(text(), /This uses the network/);
  const open = page.byId("pg-card").all((n) => n.tag === "button" && textOf(n).includes("Post to the offers board"))[0];
  assert.ok(open, "the button is on Bob's card");
  await open.click();
  await page.flush();
  assert.deepEqual(calls.map((c) => c[0]), ["preview"], "the first click is a preview only");
  assert.match(text(), /Your offer and a new posting key go to three public relays\. The relays see your IP address\. Anyone can read it\. Nothing secret is sent\./);
  assert.match(text(), /nos\.lol/);
  const pub = page.byId("pg-card").all((n) => n.tag === "button" && textOf(n).includes("Publish offer"))[0];
  assert.ok(pub);
  await pub.click();
  await page.flush();
  assert.deepEqual(calls.map((c) => c[0]), ["preview", "post"]);
  assert.equal(calls[1][1].digest, preview.digest);
  assert.equal(calls[1][1].note, "hi");
  assert.equal(calls[1][1].mark_taken, true);
});

test("routes: the program's timer marks the offer taken once Alice's funding is seen, only for an offer posted with the choice ticked, and writes one audit note", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const yes = bobWithKey(env);
    const no = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: pub, timerMs: 40 });
    for (const [b, mark] of [[yes, true], [no, false]]) {
      const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: mark })).body.preview;
      const r = await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: mark, digest: pv.digest });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    assert.equal(pub.sent.length, 2);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(pub.sent.length, 2, "nothing is sent while Alice's funding is not seen");
    const seen = { now: 1, phase_after: "funded", events_applied_to_file: false, intent: { status: "none", intent: null }, action: { action: "wait", reason: "x" }, notes: [] };
    for (const b of [yes, no]) {
      writeRealTick(b, "bob", seen, Math.floor(Date.now() / 1000));
      srv.swapSet.get(b.id).snapshot = null;
    }
    const t0 = Date.now();
    while (pub.sent.length < 3 && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pub.sent.length, 3, "one taken note: for the swap whose choice was ticked");
    assert.equal(one(pub.sent[2], "status"), "taken");
    assert.equal(pub.sent[2].pubkey, op.readState(yes.dir).pub);
    assert.equal(op.readState(no.dir).status, "open");
    assert.equal(srv.swapSet.get(yes.id).audit.all().filter((x) => x.action === "offer-status").length, 1);
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------------------------------------ the first three low findings of the offer-post read
test("low 1: Try again on an open offer is refused once Alice's funding is seen or the swap has ended, and nothing is sent", async () => {
  const env = makeEnv();
  try {
    const pub = stub({ accepted: 0 });
    const b = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: pub });
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    assert.equal(pub.sent.length, 1);
    for (const phase of ["funded", "aborted"]) {
      writeRealTick(b, "bob", { now: 1, phase_after: phase, events_applied_to_file: false, intent: { status: "none", intent: null }, action: { action: "wait", reason: "x" }, notes: [] }, Math.floor(Date.now() / 1000));
      srv.swapSet.get(b.id).snapshot = null;
      const r = await api("POST", "/api/offerpost/status", { swap: b.id, status: "open" });
      assert.equal(r.status, 409, phase);
      assert.match(r.body.error, /funding is already seen/);
    }
    assert.equal(pub.sent.length, 1, "no open note went out again");
  } finally {
    await env.cleanup();
  }
});

test("low 2: an offer listed as open is closed by itself when the swap has aborted; one that was never accepted, or a swap with no offer, sends nothing", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const b = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: pub, timerMs: 40 });
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(pub.sent.length, 1, "nothing while the swap goes on");
    writeRealTick(b, "bob", { now: 1, phase_after: "aborted", events_applied_to_file: false, intent: { status: "none", intent: null }, action: { action: "wait", reason: "x" }, notes: [] }, Math.floor(Date.now() / 1000));
    srv.swapSet.get(b.id).snapshot = null;
    const t0 = Date.now();
    while (pub.sent.length < 2 && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pub.sent.length, 2);
    assert.equal(one(pub.sent[1], "status"), "closed");
    assert.equal(op.readState(b.dir).status, "closed");
  } finally {
    await env.cleanup();
  }
  // a poster that never got the offer accepted has nothing on the board to close
  const down = stub({ accepted: 0 });
  const dir = tmpDir();
  const { p } = poster(down);
  const o = { code: CODE, note: "", markTaken: false };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  assert.equal(p.autoClose({ dir }), false);
  assert.equal(p.autoClose({ dir: tmpDir() }), false);
});

test("low 3: a status note sent after the offer has expired does not extend its shown life", async () => {
  const pub = stub();
  const dir = tmpDir();
  const clock = { now: NOW };
  const { p } = poster(pub, clock);
  const o = { code: CODE, note: "", markTaken: false };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  const expires = op.readState(dir).expires_at;
  clock.now = expires + 3600;
  const v = await p.setStatus({ dir, status: "closed" });
  assert.equal(v.expires_at, expires);
  assert.equal(v.expired, true);
  assert.ok(Number(pub.sent[1].tags.find((t) => t[0] === "expiration")[1]) > pub.sent[1].created_at, "the note itself still carries a valid expiry");
});

// ------------------------------------------------------------------------------------------------ the deletion request on Withdraw (NIP-09)
const tagsOf = (ev, k) => ev.tags.filter((x) => x[0] === k);

test("withdraw: after the closed note a kind 5 deletion is sent, signed with the posting key, naming every recorded note id and the offer's address", async () => {
  const pub = stub();
  const dir = tmpDir();
  const clock = { now: NOW };
  const { p } = poster(pub, clock);
  const o = { code: CODE, note: "n", markTaken: true };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  clock.now = NOW + 5;
  await p.setStatus({ dir, status: "taken" });
  clock.now = NOW + 10;
  const v = await p.setStatus({ dir, status: "closed", withdraw: true });
  assert.equal(pub.sent.length, 4);
  const [open, taken, closed, del] = pub.sent;
  assert.equal(one(closed, "status"), "closed", "the closed note goes first");
  assert.equal(del.kind, 5);
  assert.equal(del.content, "withdrawn");
  assert.equal(del.pubkey, open.pubkey, "the same posting key");
  assert.ok(note.verifyEvent(del), "the signature verifies");
  // L-01: NIP-09 deletion names prior open/taken IDs (NEVER the closed tombstone itself) plus `a` and `k` tags
  assert.deepEqual(tagsOf(del, "e").map((x) => x[1]).sort(), [open.id, taken.id].sort());
  assert.ok(!tagsOf(del, "e").some((x) => x[1] === closed.id), "closed tombstone must never be in e tags");
  assert.deepEqual(tagsOf(del, "a"), [["a", "32871:" + open.pubkey + ":" + one(open, "d")]]);
  assert.deepEqual(tagsOf(del, "k"), [["k", "32871"]]);
  assert.equal(del.tags.length, 4);
  assert.match(v.delete_line, /asked to delete the offer \(3 of 3 took the request\)\. They may keep copies\./);
  const st = op.readState(dir);
  assert.equal(st.ids.length, 2);
  assert.equal(fs.statSync(path.join(dir, op.FILE)).size < 8192, true);
});

test("withdraw: the deletion is sent only on an explicit withdrawal, never with taken, never by the automatic close, and the id list has a cap", async () => {
  const pub = stub();
  const dir = tmpDir();
  const clock = { now: NOW };
  const { p } = poster(pub, clock);
  const o = { code: CODE, note: "", markTaken: true };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  await p.setStatus({ dir, status: "taken" });
  assert.equal(pub.sent.filter((e) => e.kind === 5).length, 0, "taken sends no deletion");
  // the automatic close (an offer open on the board while the swap ended) is not a withdrawal by the person
  const dir2 = tmpDir();
  await p.post({ dir: dir2, ...o, confirm: confirmFor(o) });
  assert.equal(p.autoClose({ dir: dir2 }), true);
  await waitUntil(() => pub.sent.filter((e) => e.kind === 32871 && one(e, "status") === "closed").length >= 1);
  assert.equal(pub.sent.filter((e) => e.kind === 5).length, 0, "the automatic close sends no deletion");
  assert.equal(pub.sent.filter((e) => e.kind === 32871 && one(e, "status") === "closed").length, 1);
  // the list of ids is capped
  const dir3 = tmpDir();
  await p.post({ dir: dir3, ...o, confirm: confirmFor(o) });
  for (let i = 0; i < 30; i++) {
    clock.now = NOW + 1 + i;
    await p.setStatus({ dir: dir3, status: "taken" });
  }
  assert.equal(op.readState(dir3).ids.length, 20);
});

test("withdraw: a failed deletion never blocks or undoes the closed note and shows one short line; a throwing publisher is the same", async () => {
  for (const mode of ["none", "throw"]) {
    const sent = [];
    const publish = async (ev) => {
      sent.push(ev);
      if (ev.kind === 5) {
        if (mode === "throw") throw new Error("the relays could not be reached");
        return { accepted: 0, total: 3 };
      }
      return { accepted: 3, total: 3 };
    };
    const clock = { now: NOW };
    const p = op.createPoster({ publish, now: () => clock.now });
    const dir = tmpDir();
    const o = { code: CODE, note: "", markTaken: true };
    await p.post({ dir, ...o, confirm: confirmFor(o) });
    clock.now = NOW + 5;
    const v = await p.setStatus({ dir, status: "closed", withdraw: true });
    assert.equal(v.status, "closed");
    assert.equal(v.published_status, "closed", "the closed note stands");
    assert.equal(sent.at(-1).kind, 5);
    assert.match(v.delete_line, /request to delete the offer was not accepted by any relay\. The offer is still marked withdrawn\./);
  }
});

test("withdraw: the route asks for the deletion on a closed status only, and the card asks first and says that relays may keep copies", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const b = bobWithKey(env);
    const { api } = await env.start({ offerPublisher: pub });
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    await api("POST", "/api/offerpost/status", { swap: b.id, status: "taken" });
    assert.equal(pub.sent.filter((e) => e.kind === 5).length, 0);
    await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", withdraw: true });
    assert.equal(pub.sent.filter((e) => e.kind === 5).length, 1);
  } finally {
    await env.cleanup();
  }
  const posted = { status: "open", pending: false, expired: false, accepted: 3, total: 3, expires_at: 2_000_000_000, mark_taken: false, delete_line: null };
  const calls = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: F.runPayload("bob", { jobs: [F.job("setup"), F.job("wallet-setup-bob")], wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } }, program: { swap: null, own_noid: null, offer_post: { can_post: false, why: null, network: "sepolia", relays: [...op.RELAYS], expiry_hours: 24, note_max: 140, posted } } }) }),
      "POST /api/offerpost/status": (u, b) => (calls.push(b), { status: 200, body: { ok: true, offer: { status: "closed" } } }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const btn = (id) => page.byId("pg-card").all((n) => n.attrs.id === id)[0];
  await btn("offer-withdraw").click();
  await page.flush();
  assert.deepEqual(calls, [], "the first click only asks");
  assert.match(textOf(page.byId("pg-card")), /asks the three public relays to delete it\. Relays may keep copies\./);
  await btn("offer-withdraw-confirm").click();
  await page.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, "closed");
});

// ------------------------------------------------------------------------------------------------ the withdraw flag and the confirm line (review points)
test("withdraw: the deletion needs the explicit flag the confirm click sends; a retry of a pending closed note and a bare closed status send none", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const b = bobWithKey(env);
    const { api } = await env.start({ offerPublisher: pub });
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed" });
    assert.equal(pub.sent.filter((e) => e.kind === 5).length, 0, "closed without the flag: no deletion");
    await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", withdraw: "yes" });
    assert.equal(pub.sent.filter((e) => e.kind === 5).length, 0, "only the boolean true counts");
    await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", withdraw: true });
    assert.equal(pub.sent.filter((e) => e.kind === 5).length, 1);
  } finally {
    await env.cleanup();
  }
});

async function offerCardPage(getPosted, calls) {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: F.runPayload("bob", { jobs: [F.job("setup"), F.job("wallet-setup-bob")], wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } }, program: { swap: null, own_noid: null, offer_post: { can_post: false, why: null, network: "sepolia", relays: [...op.RELAYS], expiry_hours: 24, note_max: 140, posted: getPosted() } } }) }),
      "POST /api/offerpost/status": (u, b) => (calls.push(b), { status: 200, body: { ok: true, offer: { status: "closed" } } }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  return page;
}

test("the card: Try again on a pending closed note sends no withdraw flag; the confirm click sends it", async () => {
  const calls = [];
  let posted = { status: "closed", published_status: "open", pending: true, expired: false, accepted: 0, total: 3, expires_at: 2_000_000_000, mark_taken: false, delete_line: null, error: "x" };
  const page = await offerCardPage(() => posted, calls);
  const btn = (id) => page.byId("pg-card").all((n) => n.attrs.id === id)[0];
  await btn("offer-again").click();
  await page.flush();
  assert.deepEqual(calls, [{ swap: F.SWAP_B, status: "closed" }], "a retry carries no flag");
  posted = { ...posted, status: "open", published_status: "open", pending: false, accepted: 3, error: null };
  await page.intervals[0].f();
  await page.flush();
  await btn("offer-withdraw").click();
  await page.flush();
  await btn("offer-withdraw-confirm").click();
  await page.flush();
  assert.deepEqual(calls[1], { swap: F.SWAP_B, status: "closed", withdraw: true });
});

test("the card: the confirm line goes with its buttons when the offer stops being open (marked taken while it shows)", async () => {
  const calls = [];
  let posted = { status: "open", published_status: "open", pending: false, expired: false, accepted: 3, total: 3, expires_at: 2_000_000_000, mark_taken: true, delete_line: null };
  const page = await offerCardPage(() => posted, calls);
  const text = () => textOf(page.byId("pg-card"));
  await page.byId("pg-card").all((n) => n.attrs.id === "offer-withdraw")[0].click();
  await page.flush();
  assert.match(text(), /asks the three public relays to delete it/);
  posted = { ...posted, status: "taken", published_status: "taken" };
  await page.intervals[0].f();
  await page.flush();
  assert.doesNotMatch(text(), /asks the three public relays to delete it/);
  // and it does not come back when the state is open again later
  posted = { ...posted, status: "open", published_status: "open" };
  await page.intervals[0].f();
  await page.flush();
  assert.doesNotMatch(text(), /asks the three public relays to delete it/);
  assert.ok(page.byId("pg-card").all((n) => n.attrs.id === "offer-withdraw")[0], "the plain button is back");
});

// ------------------------------------------------------------------------------------------------ Audit regressions (L-01, M-02, M-04, L-LOW-8)
test("L-01 + M-02: withdraw persists withdraw_requested, excludes closed tombstone even on retry, exposes delete_error, and card retries withdrawal & deletion", async () => {
  // 1. Failed withdraw (closed fails and deletion fails): withdraw_requested persisted, delete_error exposed
  let failAll = true;
  const sent = [];
  const publish = async (ev) => {
    sent.push(ev);
    if (failAll) return { accepted: 0, total: 3 };
    return { accepted: 3, total: 3 };
  };
  const clock = { now: NOW };
  const p = op.createPoster({ publish, now: () => clock.now });
  const dir = tmpDir();
  const o = { code: CODE, note: "", markTaken: false };
  failAll = false;
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  const openId = sent[0].id;
  failAll = true;
  clock.now = NOW + 10;
  const vFail = await p.setStatus({ dir, status: "closed", withdraw: true });
  assert.equal(vFail.pending, true);
  assert.equal(vFail.withdraw_requested, true);
  assert.ok(vFail.delete_error);
  const firstClosedId = sent[1].id;
  assert.equal(op.readState(dir).withdraw_requested, true);

  // Retry withdrawal when relays come back: closed tombstone IDs are still excluded from kind 5 e tags
  failAll = false;
  clock.now = NOW + 20;
  const vOk = await p.setStatus({ dir, status: "closed", withdraw: true });
  assert.equal(vOk.pending, false);
  assert.equal(vOk.delete_error, null);
  const del = sent.at(-1);
  assert.equal(del.kind, 5);
  assert.deepEqual(tagsOf(del, "k"), [["k", "32871"]]);
  assert.deepEqual(tagsOf(del, "e"), [["e", openId]]);
  assert.ok(!tagsOf(del, "e").some((t) => t[1] === firstClosedId));

  // 2. Stagecard: pending withdrawal with withdraw_requested=true forwards withdraw:true; closed with delete_error shows retry deletion button
  const calls = [];
  let posted = { d: "a".repeat(32), status: "closed", published_status: "open", pending: true, withdraw_requested: true, delete_error: "No relay accepted the deletion.", expired: false, accepted: 0, total: 3, expires_at: 2_000_000_000, mark_taken: false, delete_line: null, error: "x" };
  const page = await offerCardPage(() => posted, calls);
  const btn = (id) => page.byId("pg-card").all((n) => n.attrs.id === id)[0];
  await btn("offer-again").click();
  await page.flush();
  assert.deepEqual(calls[0], { swap: F.SWAP_B, status: "closed", withdraw: true, d: "a".repeat(32) });

  posted = { ...posted, published_status: "closed", pending: false, accepted: 3, error: null, delete_error: "No relay accepted the deletion." };
  await page.intervals[0].f();
  await page.flush();
  const delBtn = btn("offer-delete-again");
  assert.ok(delBtn, "retry deletion button renders when closed succeeded but deletion failed");
  await delBtn.click();
  await page.flush();
  assert.deepEqual(calls[1], { swap: F.SWAP_B, status: "closed", withdraw: true, d: "a".repeat(32) });
});

test("M-02: autoClose retries failed closes up to AUTO_TRIES times like autoTaken", async () => {
  const clock = { now: NOW };
  const dir = tmpDir();
  const o = { code: CODE, note: "", markTaken: false };
  await poster(stub(), clock).p.post({ dir, ...o, confirm: confirmFor(o) });
  const down = stub({ accepted: 0 });
  const flaky = poster(down, clock).p;
  let sends = 0;
  for (let i = 0; i < 40; i++) {
    if (flaky.autoClose({ dir })) {
      sends++;
      await waitUntil(() => down.sent.length >= sends);
    }
    clock.now += 60;
  }
  assert.equal(sends, 6, "autoClose retries failed close six times");
  assert.equal(down.sent.length, 6);
  assert.ok(down.sent.every((e) => one(e, "status") === "closed"));
});

test("M-04: offerpost routes verify runner.assertLock() and /status binds body.d to active offer", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const b = bobWithKey(env);
    const { srv, api } = await env.start({ offerPublisher: pub });
    const swap = srv.swapSet.get(b.id);
    const pv = (await api("POST", "/api/offerpost/preview", { swap: b.id, note: "", mark_taken: false })).body.preview;
    // Lose the run lock before posting -> refused with 409, nothing sent
    fs.writeFileSync(path.join(b.dir, "ui-console.lock"), JSON.stringify({ pid: 999999, started: "2020-01-01T00:00:00Z", proc: "other" }) + "\n");
    const rLocked = await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    assert.equal(rLocked.status, 409);
    assert.equal(pub.sent.length, 0);

    // Restore lock, post offer, then check body.d mismatch and lock loss on /status
    swap.runner.runLock = { verify: () => ({ ok: true }) };
    const rPost = await api("POST", "/api/offerpost/post", { swap: b.id, note: "", mark_taken: false, digest: pv.digest });
    assert.equal(rPost.status, 200);
    const activeD = rPost.body.offer.d;
    assert.match(activeD, /^[0-9a-f]{32}$/);

    const rWrongD = await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", d: "0".repeat(32) });
    assert.equal(rWrongD.status, 409);
    assert.match(rWrongD.body.error, /no longer the active offer/);
    assert.equal(pub.sent.length, 1);

    // Lock lost on /status -> 409
    swap.runner.runLock = { file: "ui-console.lock", verify: () => ({ ok: false, why: "another pid" }) };
    const rStatusLocked = await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", d: activeD });
    assert.equal(rStatusLocked.status, 409);
    assert.equal(pub.sent.length, 1);

    // Lock restored + matching d -> 200
    swap.runner.runLock = { verify: () => ({ ok: true }) };
    const rOk = await api("POST", "/api/offerpost/status", { swap: b.id, status: "closed", d: activeD });
    assert.equal(rOk.status, 200);
    assert.equal(pub.sent.length, 2);
  } finally {
    await env.cleanup();
  }
});

test("L-LOW-8: republish near expiry (old.expires_at <= createdAt) returns 409 instead of 500", async () => {
  const clock = { now: NOW };
  const dir = tmpDir();
  const down = stub({ accepted: 0 });
  const { p } = poster(down, clock);
  const o = { code: CODE, note: "", markTaken: false };
  await p.post({ dir, ...o, confirm: confirmFor(o) });
  const st = op.readState(dir);
  // Set last_created_at = expires_at - 1 and clock.now = expires_at - 1 -> createdAt = expires_at === old.expires_at
  clock.now = st.expires_at - 1;
  fs.writeFileSync(path.join(dir, op.FILE), JSON.stringify({ ...st, last_created_at: st.expires_at - 1 }) + "\n", { mode: 0o600 });
  await assert.rejects(() => p.republish({ dir, code: CODE }), (e) => e.status === 409 && /expired/.test(e.message));
});

test("Track 3C: opt-in handoverPub leaves kind 32871 byte-for-byte unchanged, publishes companion kind 32872, closes it on withdraw, and NEVER stores hsec in offer-post.json", async () => {
  const orderbook = require("../lib/orderbook");
  const clock = { now: NOW };
  const dirBase = tmpDir();
  const dirHand = tmpDir();
  const pubBase = stub();
  const pubHand = stub();
  const pBase = op.createPoster({ publish: pubBase, now: () => clock.now });
  const pHand = op.createPoster({ publish: pubHand, now: () => clock.now });
  const o = { code: CODE, note: "fast fill", markTaken: true };
  const hpub = note.getPublicKey(note.generateSecretKey());

  await pBase.post({ dir: dirBase, ...o, confirm: confirmFor(o) });
  const res = await pHand.post({ dir: dirHand, ...o, confirm: confirmFor(o), handoverPub: hpub });

  // 1. kind 32871 event has identical shape/tags (byte-for-byte unchanged schema — zero handover tags on 32871!)
  assert.equal(pubBase.sent.length, 1);
  assert.equal(pubHand.sent.length, 2, "must publish kind 32871 + companion kind 32872");
  const baseEv = pubBase.sent[0];
  const mainEv = pubHand.sent[0];
  const capEv = pubHand.sent[1];
  assert.equal(mainEv.kind, 32871);
  assert.equal(crawler(mainEv, NOW).ok, true, "kind 32871 passes legacy crawler unchanged");
  assert.equal(mainEv.tags.some((t) => t[0] === "hpub" || t[0] === "handover" || t[0] === "handover_v"), false, "ZERO handover tags on kind 32871");
  // Compare every tag except ephemeral random `d` and PoW `nonce` (identical tag set & order)
  const stripVar = (tags) => tags.map((t) => (t[0] === "d" ? ["d", "<D>"] : t[0] === "nonce" ? ["nonce", "<N>", t[2]] : t));
  assert.deepEqual(stripVar(mainEv.tags), stripVar(baseEv.tags), "kind 32871 tags must be identical to non-handover post");

  // 2. Companion kind 32872 event verifies cleanly and attaches handover = { v: 1, pub: hpub } in Orderbook!
  assert.equal(capEv.kind, 32872);
  assert.equal(note.verifyEvent(capEv), true);
  assert.equal(capEv.pubkey, mainEv.pubkey, "companion kind 32872 must be signed by same posting pubkey");
  assert.equal(one(capEv, "t"), "no1d-swap-handover-v1");
  assert.equal(one(capEv, "d"), one(mainEv, "d"));
  assert.equal(one(capEv, "e"), mainEv.id);
  assert.equal(one(capEv, "hpub"), hpub);
  assert.equal(one(capEv, "status"), "open");
  assert.equal(res.handover_enabled, true);
  assert.equal(res.handover_pub, hpub);
  assert.equal(res.offer_id, mainEv.id);

  const book = orderbook.createOrderbook({ now: () => clock.now });
  assert.equal(book.ingest(mainEv, { now: NOW }).ok, true);
  assert.equal(book.ingest(capEv, { now: NOW }).ok, true);
  const snap = book.snapshot({ now: NOW });
  assert.equal(snap.bids.length + snap.asks.length, 1);
  const row = snap.bids[0] || snap.asks[0];
  assert.deepEqual(row.handover, { v: 1, pub: hpub });

  // 3. offer-post.json NEVER contains hsec or any handover secret
  const rawSidecar = fs.readFileSync(path.join(dirHand, op.FILE), "utf8");
  const st = JSON.parse(rawSidecar);
  assert.equal(st.handover_pub, hpub);
  assert.equal(st.handover_enabled, true);
  assert.equal("hsec" in st, false);
  assert.equal("takeKey" in st, false);
  assert.equal("handover_sec" in st, false);
  assert.doesNotMatch(rawSidecar, /\bhsec\b|\btakeKey\b|\btake_key\b|\bhandover_sec\b/i);

  // 4. withdraw() publishes closed kind 32871 + closed companion kind 32872 + kind 5 deletion
  clock.now += 5;
  const wRes = await pHand.withdraw({ dir: dirHand });
  assert.equal(wRes.status, "closed");
  const closed32871 = pubHand.sent.find((e) => e.kind === 32871 && one(e, "status") === "closed");
  const closed32872 = pubHand.sent.find((e) => e.kind === 32872 && one(e, "status") === "closed");
  const del5 = pubHand.sent.find((e) => e.kind === 5);
  assert.ok(closed32871, "must publish closed kind 32871");
  assert.ok(closed32872, "must publish closed companion kind 32872");
  assert.equal(note.verifyEvent(closed32872), true);
  assert.equal(one(closed32872, "d"), one(mainEv, "d"));
  assert.equal(one(closed32872, "hpub"), hpub);
  assert.ok(del5, "withdraw must also publish NIP-09 kind 5 deletion");

  // 5. Rejects invalid handoverPub and forbidden secret keys (`hsec`, `takeKey`)
  const dirBad = tmpDir();
  await assert.rejects(
    () => pHand.post({ dir: dirBad, ...o, confirm: confirmFor(o), handoverPub: "zz".repeat(32) }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => pHand.post({ dir: dirBad, ...o, confirm: confirmFor(o), handoverPub: hpub, hsec: "aa".repeat(32) }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => pHand.post({ dir: dirBad, ...o, confirm: confirmFor(o), handoverPub: hpub, takeKey: "bb".repeat(32) }),
    (e) => e.status === 400,
  );
});

test("H-3: Multi-EVM SPECS, preview & post work for Base, Optimism, Arbitrum One, Polygon PoS, and BNB Smart Chain (native + ERC-20 + 18-dec BSC), and reject Base USDT & over-cap amounts", async () => {
  const { PROGRAM_PROFILES, ASSET_SPECS, PINNED_CONTRACT, PINNED_ERC20_CONTRACT } = require("../lib/swapform");

  // 1. SPECS align with PROGRAM_PROFILES caps & versions: [1] for all 5 new mainnet profiles
  for (const [profile, expectedLabel] of [
    ["base", "Base mainnet"],
    ["optimism", "Optimism mainnet"],
    ["arbitrum", "Arbitrum One"],
    ["polygon", "Polygon PoS"],
    ["bsc", "BNB Smart Chain"],
  ]) {
    const spec = op.SPECS[profile];
    assert.ok(spec, `SPECS.${profile} must exist`);
    assert.equal(spec.network, profile);
    assert.equal(spec.label, expectedLabel);
    assert.equal(spec.maxNoidMicro, PROGRAM_PROFILES[profile].max_noid_micro);
    assert.equal(spec.maxEthWei, PROGRAM_PROFILES[profile].max_eth_wei);
    assert.deepEqual(spec.versions, [1]);
  }

  // 2. Native preview & post on all 5 Multi-EVM mainnets (at exact native caps: 1 ETH, 5000 POL, 5 BNB)
  const nativeCases = [
    ["base", "ETH", "1000000000000000000", "1 ETH"],
    ["optimism", "ETH", "1000000000000000000", "1 ETH"],
    ["arbitrum", "ETH", "1000000000000000000", "1 ETH"],
    ["polygon", "POL", "5000000000000000000000", "5000 POL"],
    ["bsc", "BNB", "5000000000000000000", "5 BNB"],
  ];
  for (const [profile, nativeAsset, maxWei, expectedGive] of nativeCases) {
    const settings = makeSettings({
      role: "bob",
      profile,
      chain_id: PROGRAM_PROFILES[profile].chain,
      contract: PINNED_CONTRACT[profile],
      contract_version: 1,
      amount_micronoid: "20000000000",
      amount_wei: maxWei,
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    });
    const code = inv.encodeCode(settings, BOB_ETH);
    const pv = op.previewOf({ code, note: `${profile} native`, markTaken: true });
    assert.equal(pv.network, profile);
    assert.equal(pv.label, op.SPECS[profile].label);
    assert.ok(pv.lines.some((l) => l.k === "You give" && l.v === expectedGive), `${profile} give line`);
    if (nativeAsset !== "ETH") assert.equal(pv.asset, nativeAsset);

    const pub = stub();
    const { p } = poster(pub);
    const posted = await p.post({ dir: tmpDir(), code, note: `${profile} native`, markTaken: true, confirm: pv.digest });
    assert.equal(posted.status, "open");
    assert.equal(pub.sent.length, 1);
    assert.equal(one(pub.sent[0], "invite"), code);
  }

  // 3. ERC-20 preview & post across Base (USDC), Optimism (USDT/USDC), Arbitrum (USDT/USDC), Polygon (USDT/USDC), and BSC (18-dec USDT/USDC)
  const erc20Cases = [
    ["base", "USDC", "2500000000", "2500 USDC"],
    ["optimism", "USDT", "2500000000", "2500 USDT"],
    ["optimism", "USDC", "100500000", "100.5 USDC"],
    ["arbitrum", "USDT", "2500000000", "2500 USDT"],
    ["polygon", "USDT", "2500000000", "2500 USDT"],
    ["bsc", "USDT", "2500000000000000000000", "2500 USDT"],
    ["bsc", "USDC", "100123456789012345678", "100.123456789012345678 USDC"],
  ];
  for (const [profile, asset, units, expectedGive] of erc20Cases) {
    const assetSpec = ASSET_SPECS[profile][asset];
    const settings = {
      ...makeSettings({
        role: "bob",
        profile,
        chain_id: PROGRAM_PROFILES[profile].chain,
        contract: PINNED_ERC20_CONTRACT[profile],
        contract_version: 1,
        amount_micronoid: "10000000",
        alice_noid: null,
        alice_eth: null,
        bob_eth: null,
      }),
      v: 2,
      eth_asset: asset,
      eth_token: assetSpec.token,
      eth_token_amount: units,
    };
    const code = inv.encodeCode(settings, BOB_ETH);
    const pv = op.previewOf({ code, note: `${profile} ${asset}`, markTaken: false });
    assert.equal(pv.network, profile);
    assert.equal(pv.asset, asset);
    assert.equal(pv.token, assetSpec.token);
    assert.ok(pv.lines.some((l) => l.k === "You give" && l.v === expectedGive), `${profile} ${asset} give line`);
    if (profile === "bsc") {
      assert.ok(
        pv.lines.some((l) => l.k === "Token custody" && /Binance-Peg/.test(l.v)),
        "BSC stablecoin preview includes Binance-Peg custody advisory",
      );
    } else {
      assert.equal(pv.lines.some((l) => l.k === "Token custody"), false);
    }

    const pub = stub();
    const { p } = poster(pub);
    const posted = await p.post({ dir: tmpDir(), code, note: `${profile} ${asset}`, markTaken: false, confirm: pv.digest });
    assert.equal(posted.status, "open");
    assert.equal(pub.sent.length, 1);
    assert.equal(one(pub.sent[0], "invite"), code);
  }

  // 4. Refuses Base USDT, over-cap amounts (including 18-dec BSC +1 wei over 2500), and unsupported testnet profiles
  const makeRawInviteCode = (obj) => {
    const json = JSON.stringify(obj);
    const data = Buffer.from(json, "utf8");
    const chk = crypto.createHash("sha256").update(data).digest().subarray(0, 4);
    return "no1dinv1:" + Buffer.concat([data, chk]).toString("base64url");
  };

  // Base USDT rejected (even as forged raw invite code)
  const forgedBaseUsdt = makeRawInviteCode({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "base",
    asset: "USDT",
    token: ASSET_SPECS.optimism.USDT.token,
    contract: PINNED_ERC20_CONTRACT.base,
    contract_version: 1,
    noid_micronoid: "10000000",
    token_amount: "1000000",
    bob_noid: BOB.bob_noid,
    bob_eth: BOB_ETH,
  });
  assert.throws(() => op.termsOf(forgedBaseUsdt), (e) => e.status === 409);

  // Over-cap native amounts rejected: >1 ETH on base, >5000 POL on polygon, >5 BNB on bsc
  for (const [profile, overWei] of [
    ["base", "1000000000000000001"],
    ["polygon", "5000000000000000000001"],
    ["bsc", "5000000000000000001"],
  ]) {
    const overNativeCode = makeRawInviteCode({
      kind: "no1d-swap-invitation",
      v: 1,
      network: profile,
      contract: PINNED_CONTRACT[profile],
      contract_version: 1,
      noid_micronoid: "10000000",
      eth_wei: overWei,
      bob_noid: BOB.bob_noid,
      bob_eth: BOB_ETH,
    });
    assert.throws(() => op.termsOf(overNativeCode), (e) => e.status === 409, `${profile} over native cap refused`);
  }

  // Over-cap 18-dec BSC USDT (2500 + 1 base unit) rejected
  const overBscUsdt = makeRawInviteCode({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "bsc",
    asset: "USDT",
    token: ASSET_SPECS.bsc.USDT.token,
    contract: PINNED_ERC20_CONTRACT.bsc,
    contract_version: 1,
    noid_micronoid: "10000000",
    token_amount: "2500000000000000000001",
    bob_noid: BOB.bob_noid,
    bob_eth: BOB_ETH,
  });
  assert.throws(() => op.termsOf(overBscUsdt), (e) => e.status === 409);

  // Unsupported L2 testnet profile (`base-sepolia`) refused by offerpost SPECS with updated message
  const baseSepoliaCode = inv.encodeCode(
    makeSettings({
      role: "bob",
      profile: "base-sepolia",
      chain_id: PROGRAM_PROFILES["base-sepolia"].chain,
      contract: "0x" + "22".repeat(20),
      contract_version: 1,
      amount_micronoid: "10000000",
      amount_wei: "1000000000000000",
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    }),
    BOB_ETH,
  );
  assert.throws(
    () => op.termsOf(baseSepoliaCode),
    (e) => e.status === 409 && /Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain/.test(e.message),
  );
});
