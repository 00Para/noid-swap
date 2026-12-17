"use strict";
/*
 * The taker's take records (v0.8.0 in-app v2 taker): one file per take, `<dir>/<take id>.json`, so that a crash or a restart at any point of a take resumes it or ends it
 * safely, never takes the same offer twice and never forgets a take that may have money in it.
 *
 * SEALED. The whole record is sealed by the vault's sealer (`{ seal(plain, fileName), open(blob, fileName) }`, desktop/lib/vault.js boardSealer) before it is written: the
 * record holds the take's one-time messaging key. The file name is bound into the seal (AES-GCM AAD), so a record copied under another take's name does not open, and the
 * take id inside must equal the name. A sealer is REQUIRED (fail closed); no plain record is ever read or written.
 *
 * WHAT IT IS NOT. It holds no coin key and no passphrase: the swap's own key is in the program's run folder (sealed by the vault), and SwapSet finds and runs that swap from
 * the run folder alone, with or without this record. The record only carries the hand-over with the maker (its state machine snapshot, the messages not yet delivered, the
 * proof of work and the terms the take was made with).
 *
 * DURABLE. A write goes to a new temporary file (exclusive, mode 0600), is flushed to disk, then renamed over the record and the folder is flushed (where the platform
 * allows it; Windows cannot flush a folder, and a rename there is retried while another process holds the file for a moment). A new record is linked into place, so
 * two creates of one take id cannot both succeed.
 *
 * ONE LIVE TAKE PER OFFER. An offer is the maker's key plus the order's `d` (the id a maker keeps for that offer across re-publishes). While a record that has not ended
 * names an offer, a new take of it is refused; while ANY record does not open (damaged, sealed elsewhere, wrong shape), every new take is refused: the store cannot prove
 * that the unreadable one is not a live take of the same offer. An unreadable record is never deleted or rewritten here.
 *
 * STRICT. On load every record is checked key by key (no unknown or missing field), its terms against their hash, its order event against its signature and the terms,
 * its key against its public key, and its hand-over snapshot by rebuilding the taker's HandoverV2 from the stored terms (handoverCfgOf) with that snapshot. A save must
 * carry the next revision number and may not change what the take was made with.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const N = require("./note");
const HV2 = require("./handover-v2");
const TT = require("../taker-terms");

const RECORD_VERSION = 1;
const MAX_PLAIN_BYTES = 768 * 1024; // under the vault envelope's own 1 MiB limit (desktop/lib/sealed.js MAX_CT)
const MAX_FILE_BYTES = 2 * MAX_PLAIN_BYTES + 8192; // the envelope holds the ciphertext as hex, plus its few fields
const MAX_RECORDS = 256;
const MAX_OUTBOX = 8;
const MAX_WRAP_BYTES = 32 * 1024;
const MAX_RELAYS = 8;
const MAX_RELAY_URL = 256;
const DEFAULT_HC_LEAD_MAX = 80;
const RENAME_TRIES = 10;

/** The manager's phases of a take (the protocol's own phases stay inside the hand-over snapshot). */
const PHASES = Object.freeze(["preparing", "mining", "sent", "handing_over", "funding", "checked_sent", "settling", "done", "ended"]);
const FINAL_PHASES = new Set(["done", "ended"]);
const RECORD_KEYS = Object.freeze([
  "v",
  "take_id",
  "rev",
  "created_at",
  "updated_at",
  "event",
  "terms",
  "terms_hash",
  "taker_sk",
  "taker_pub",
  "swap_id",
  "hc_lead_max",
  "pow_nonce",
  "run_id",
  "phase",
  "hv2",
  "outbox",
  "relays",
  "end",
]);
/** Fixed once the record exists. `run_id` and `pow_nonce` are fixed once set. */
const IMMUTABLE_KEYS = Object.freeze(["v", "take_id", "created_at", "event", "terms", "terms_hash", "taker_sk", "taker_pub", "swap_id", "hc_lead_max"]);
const OUTBOX_KEYS = Object.freeze(["seq", "type", "wrap", "tries", "sent_at"]);
const END_KEYS = Object.freeze(["reason", "at"]);

const HEX64_RE = /^[0-9a-f]{64}$/;
const RUN_ID_RE = /^[0-9a-f]{32}$/;
const POW_NONCE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const RELAY_RE = /^wss:\/\/[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~\/-]{0,40})?$/;
const FILE_RE = /^([0-9a-f]{64})\.json$/;

class TakerStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TakerStoreError";
    this.code = code;
  }
}
const fail = (code, msg) => {
  throw new TakerStoreError(code, msg);
};

const isInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const clone = (v) => JSON.parse(JSON.stringify(v));
const offerKey = (pubkey, d) => `${pubkey}:${d}`;

function exactKeys(obj, keys, what) {
  if (!isPlain(obj)) fail("BAD_RECORD", `${what} is not an object`);
  const got = Object.keys(obj);
  for (const k of got) if (!keys.includes(k)) fail("BAD_RECORD", `${what} has an unknown field`);
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(obj, k)) fail("BAD_RECORD", `${what} misses a field`);
}

function assertValidSealer(sealer) {
  if (!sealer || typeof sealer !== "object" || typeof sealer.seal !== "function" || typeof sealer.open !== "function") {
    fail("NO_SEALER", "the take store needs the vault's sealer");
  }
}

/** The taker HandoverV2 config of a record: rebuilt from the stored terms alone (the same function the manager uses). */
function handoverCfgOf(rec) {
  return {
    maker: false,
    role: rec.terms.role,
    order: TT.handoverOrderOf(rec.terms),
    ourKey: rec.taker_pub,
    swapId: rec.swap_id,
    fillNoidMicro: rec.terms.fill_noid_micro,
    own: { bobNoid: rec.terms.bob_noid },
    hcLeadMax: rec.hc_lead_max,
    allowProduction: true,
    acceptValidS: rec.terms.accept_valid_s,
    ...(rec.pow_nonce !== null ? { powNonce: rec.pow_nonce } : {}), // a restart sends the very same take (same proof of work)
  };
}

/** Every rule of a record's shape and bindings. Throws TakerStoreError("BAD_RECORD"). */
function validateRecord(rec) {
  exactKeys(rec, RECORD_KEYS, "the record");
  if (rec.v !== RECORD_VERSION) fail("BAD_RECORD", "not a record of this version");
  if (typeof rec.take_id !== "string" || !HEX64_RE.test(rec.take_id)) fail("BAD_RECORD", "bad take id");
  if (!isInt(rec.rev, 1)) fail("BAD_RECORD", "bad revision");
  if (!isInt(rec.created_at, 1) || !isInt(rec.updated_at, 1) || rec.updated_at < rec.created_at) fail("BAD_RECORD", "bad times");
  // terms and their hash
  if (!isPlain(rec.terms) || rec.terms.v !== TT.TERMS_VERSION || rec.terms.role !== "bob") fail("BAD_RECORD", "bad terms");
  if (typeof rec.terms_hash !== "string" || !HEX64_RE.test(rec.terms_hash) || TT.termsHash(rec.terms) !== rec.terms_hash) fail("BAD_RECORD", "the terms do not match their hash");
  // the signed order event the terms came from
  const ev = rec.event;
  if (!isPlain(ev) || !N.verifyEvent(ev)) fail("BAD_RECORD", "the order event is not signed");
  if (ev.id !== rec.terms.order.id || ev.pubkey !== rec.terms.order.pubkey) fail("BAD_RECORD", "the order event is not the terms' order");
  const dTag = Array.isArray(ev.tags) ? ev.tags.filter((t) => Array.isArray(t) && t[0] === "d") : [];
  if (dTag.length !== 1 || dTag[0][1] !== rec.terms.order.d) fail("BAD_RECORD", "the order event is not the terms' order");
  // the take's messaging key
  if (typeof rec.taker_sk !== "string" || !HEX64_RE.test(rec.taker_sk)) fail("BAD_RECORD", "bad messaging key");
  if (typeof rec.taker_pub !== "string" || !HEX64_RE.test(rec.taker_pub)) fail("BAD_RECORD", "bad messaging key");
  let pub;
  try {
    pub = N.getPublicKey(rec.taker_sk);
  } catch {
    fail("BAD_RECORD", "bad messaging key");
  }
  if (pub !== rec.taker_pub) fail("BAD_RECORD", "the messaging key does not match its public key");
  if (rec.taker_pub === rec.terms.order.pubkey) fail("BAD_RECORD", "the take key is the maker's");
  if (typeof rec.swap_id !== "string" || !HEX64_RE.test(rec.swap_id)) fail("BAD_RECORD", "bad swap id");
  if (!isInt(rec.hc_lead_max, 0) || rec.hc_lead_max > 10_000) fail("BAD_RECORD", "bad lead");
  if (rec.pow_nonce !== null && (typeof rec.pow_nonce !== "string" || !POW_NONCE_RE.test(rec.pow_nonce))) fail("BAD_RECORD", "bad proof-of-work nonce");
  if (rec.run_id !== null && (typeof rec.run_id !== "string" || !RUN_ID_RE.test(rec.run_id))) fail("BAD_RECORD", "bad run id");
  if (!PHASES.includes(rec.phase)) fail("BAD_RECORD", "bad phase");
  // the outbox: signed gift wraps to the maker, in order, small
  if (!Array.isArray(rec.outbox) || rec.outbox.length > MAX_OUTBOX) fail("BAD_RECORD", "bad outbox");
  let lastSeq = 0;
  for (const m of rec.outbox) {
    exactKeys(m, OUTBOX_KEYS, "an outbox message");
    if (!isInt(m.seq, 1) || m.seq <= lastSeq || m.seq > HV2.MAX_SEQ) fail("BAD_RECORD", "bad outbox order");
    lastSeq = m.seq;
    if (typeof m.type !== "string" || !CODE_RE.test(m.type)) fail("BAD_RECORD", "bad outbox type");
    if (!isInt(m.tries, 0) || m.tries > 10_000) fail("BAD_RECORD", "bad outbox tries");
    if (m.sent_at !== null && !isInt(m.sent_at, 1)) fail("BAD_RECORD", "bad outbox time");
    const w = m.wrap;
    if (!isPlain(w) || w.kind !== N.KINDS.WRAP || Buffer.byteLength(JSON.stringify(w), "utf8") > MAX_WRAP_BYTES || !N.verifyEvent(w)) fail("BAD_RECORD", "bad outbox wrap");
    const p = Array.isArray(w.tags) ? w.tags.filter((t) => Array.isArray(t) && t[0] === "p") : [];
    if (p.length !== 1 || p[0][1] !== rec.terms.order.pubkey) fail("BAD_RECORD", "an outbox wrap is not to the maker");
  }
  if (!Array.isArray(rec.relays) || rec.relays.length > MAX_RELAYS) fail("BAD_RECORD", "bad relays");
  for (const r of rec.relays) if (typeof r !== "string" || r.length > MAX_RELAY_URL || !RELAY_RE.test(r)) fail("BAD_RECORD", "bad relay");
  if (new Set(rec.relays).size !== rec.relays.length) fail("BAD_RECORD", "a relay twice");
  if (rec.end !== null) {
    exactKeys(rec.end, END_KEYS, "the end");
    if (typeof rec.end.reason !== "string" || !CODE_RE.test(rec.end.reason) || !isInt(rec.end.at, 1)) fail("BAD_RECORD", "bad end");
    if (rec.phase !== "ended" && rec.phase !== "done") fail("BAD_RECORD", "an ended take in a live phase");
  } else if (FINAL_PHASES.has(rec.phase)) fail("BAD_RECORD", "a final phase without an end");
  // the hand-over snapshot: the taker's HandoverV2 rebuilt from the stored terms must accept it
  if (rec.hv2 !== null) {
    if (!isPlain(rec.hv2)) fail("BAD_RECORD", "bad hand-over snapshot");
    let h;
    try {
      h = new HV2.HandoverV2(handoverCfgOf(rec), rec.hv2);
    } catch {
      fail("BAD_RECORD", "the hand-over snapshot does not fit the terms");
    }
    if (h.s.swapId !== rec.swap_id || h.s.takeKey !== rec.taker_pub || h.s.fillNoidMicro !== rec.terms.fill_noid_micro || h.s.lockedQuoteUnits !== rec.terms.quote_units) {
      fail("BAD_RECORD", "the hand-over snapshot does not fit the terms");
    }
  }
}

/** What leaves the store for a status answer or a log: no key, no wrap, no event (the order id and terms are public). */
function publicView(rec) {
  return {
    take_id: rec.take_id,
    rev: rec.rev,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    order_id: rec.terms.order.id,
    order_d: rec.terms.order.d,
    maker: rec.terms.order.pubkey,
    terms_hash: rec.terms_hash,
    swap_id: rec.swap_id,
    run_id: rec.run_id,
    phase: rec.phase,
    hv2_phase: rec.hv2 && typeof rec.hv2.phase === "string" ? rec.hv2.phase : null,
    valid_until_ts: rec.hv2 && Number.isSafeInteger(rec.hv2.validUntilTs) ? rec.hv2.validUntilTs : null,
    outbox_pending: rec.outbox.filter((m) => m.sent_at === null).length,
    end: rec.end ? { reason: rec.end.reason, at: rec.end.at } : null,
  };
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fsyncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (e) {
    // Windows cannot open or flush a folder; the rename itself is durable on NTFS once the file was flushed
    if (!(process.platform === "win32" || (e && (e.code === "EISDIR" || e.code === "EINVAL" || e.code === "EPERM")))) throw e;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

class TakerV2Store {
  /**
   * @param {{ dir: string, sealer: { seal: Function, open: Function }, now?: () => number, maxRecords?: number }} opts now: unix seconds
   */
  constructor(opts = {}) {
    if (!opts || typeof opts.dir !== "string" || !path.isAbsolute(opts.dir)) fail("BAD_DIR", "the take store needs an absolute folder");
    assertValidSealer(opts.sealer);
    this.dir = opts.dir;
    this.sealer = opts.sealer;
    this.now = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
    this.maxRecords = isInt(opts.maxRecords, 1) ? opts.maxRecords : MAX_RECORDS;
    this.records = new Map();
    this.unreadable = [];
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink()) fail("BAD_DIR", "the take store's folder is not a folder");
    this.load();
  }

  /** (Re)reads every record. A record that does not open or fit is listed in `unreadable` (by file name and a fixed reason) and left as it is. */
  load() {
    this.records = new Map();
    this.unreadable = [];
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      fail("UNREADABLE_DIR", "the take store's folder cannot be read");
    }
    for (const name of names.sort()) {
      if (name.startsWith(".")) continue; // a temporary file of an interrupted write: never the record
      const m = FILE_RE.exec(name);
      if (!m) {
        this.unreadable.push({ file: name, why: "not a record name" });
        continue;
      }
      try {
        const rec = this._readFile(name);
        if (rec.take_id !== m[1]) fail("BAD_RECORD", "the record is not the take its name says");
        this.records.set(rec.take_id, rec);
      } catch (e) {
        this.unreadable.push({ file: name, why: e instanceof TakerStoreError ? e.code : "UNREADABLE" });
      }
    }
    // two live takes of one offer can only come from outside this store: both stay listed, and the store blocks
    const seen = new Map();
    for (const rec of this.records.values()) {
      if (rec.end !== null) continue;
      const k = offerKey(rec.terms.order.pubkey, rec.terms.order.d);
      if (seen.has(k)) this.unreadable.push({ file: `${rec.take_id}.json`, why: "DUPLICATE_LIVE_TAKE" });
      seen.set(k, rec.take_id);
    }
    return this.status();
  }

  _readFile(name) {
    const full = path.join(this.dir, name);
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) fail("NOT_A_FILE", "not a regular file");
    if (st.size > MAX_FILE_BYTES) fail("TOO_LARGE", "the record is too large");
    const blob = fs.readFileSync(full);
    let plain = null;
    try {
      try {
        plain = this.sealer.open(blob, name);
      } catch {
        fail("SEALED_ELSEWHERE", "the record does not open: sealed by another installation, renamed, or damaged");
      }
      if (!Buffer.isBuffer(plain) || plain.length > MAX_PLAIN_BYTES) fail("TOO_LARGE", "the record is too large");
      let rec;
      try {
        rec = JSON.parse(plain.toString("utf8"));
      } catch {
        fail("BAD_RECORD", "the record is not JSON");
      }
      validateRecord(rec);
      return rec;
    } finally {
      if (Buffer.isBuffer(plain)) plain.fill(0);
    }
  }

  _sealed(rec) {
    const plain = Buffer.from(JSON.stringify(rec), "utf8");
    try {
      if (plain.length > MAX_PLAIN_BYTES) fail("TOO_LARGE", "the record would be too large");
      const blob = this.sealer.seal(plain, `${rec.take_id}.json`);
      if (!Buffer.isBuffer(blob) || blob.length > MAX_FILE_BYTES) fail("TOO_LARGE", "the sealed record would be too large");
      return blob;
    } finally {
      plain.fill(0);
    }
  }

  _writeTmp(name, blob) {
    const tmp = path.join(this.dir, `.${name}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeSync(fd, blob, 0, blob.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return tmp;
  }

  _unlinkQuiet(p) {
    try {
      fs.unlinkSync(p);
    } catch {
      /* gone */
    }
  }

  /** Writes a brand-new record: refuses if the file exists (link, not rename: two creates cannot both win). */
  _writeNew(rec) {
    const name = `${rec.take_id}.json`;
    const tmp = this._writeTmp(name, this._sealed(rec));
    try {
      fs.linkSync(tmp, path.join(this.dir, name));
    } catch (e) {
      this._unlinkQuiet(tmp);
      if (e && e.code === "EEXIST") fail("EXISTS", "a record of this take already exists");
      fail("WRITE_FAILED", "the take record cannot be written");
    }
    this._unlinkQuiet(tmp);
    fsyncDir(this.dir);
  }

  /** Replaces a record atomically. */
  _writeOver(rec) {
    const name = `${rec.take_id}.json`;
    const final = path.join(this.dir, name);
    const tmp = this._writeTmp(name, this._sealed(rec));
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, final);
        break;
      } catch (e) {
        const transient = e && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES") && process.platform === "win32";
        if (!transient || i >= RENAME_TRIES - 1) {
          this._unlinkQuiet(tmp);
          const osCode = e && typeof e.code === "string" && /^[A-Z0-9_]{1,24}$/.test(e.code) ? ` (${e.code})` : "";
          fail("WRITE_FAILED", `the take record cannot be written${osCode}`);
        }
        sleepMs(25 * (i + 1));
      }
    }
    fsyncDir(this.dir);
  }

  /** `{ ok }` when a new take may start now, else `{ ok: false, code }`. */
  canTake(makerPub, orderD) {
    if (this.unreadable.length) return { ok: false, code: "STORE_BLOCKED" };
    for (const rec of this.records.values()) {
      if (rec.end === null && rec.terms.order.pubkey === makerPub && rec.terms.order.d === orderD) return { ok: false, code: "LIVE_TAKE_EXISTS", take_id: rec.take_id };
    }
    if (this.records.size >= this.maxRecords) return { ok: false, code: "STORE_FULL" };
    return { ok: true };
  }

  /**
   * Makes and writes the record of a new take, BEFORE anything else of the take happens (no run folder, no message yet). Returns a copy of the record.
   * @param {{ event: object, terms: object, termsHash: string, hcLeadMax?: number }} p terms from taker-terms.bindTakerTerms of that very event
   */
  create(p) {
    if (!p || !isPlain(p.event) || !isPlain(p.terms)) fail("BAD_RECORD", "create needs the event and the terms");
    const gate = this.canTake(p.terms.order && p.terms.order.pubkey, p.terms.order && p.terms.order.d);
    if (!gate.ok) fail(gate.code, gate.code === "LIVE_TAKE_EXISTS" ? "this offer already has a take in progress" : gate.code === "STORE_BLOCKED" ? "a take record does not open: no new take until it is looked at" : "too many take records");
    const sk = N.generateSecretKey();
    const now = this.now();
    const rec = {
      v: RECORD_VERSION,
      take_id: crypto.randomBytes(32).toString("hex"),
      rev: 1,
      created_at: now,
      updated_at: now,
      event: clone(p.event),
      terms: clone(p.terms),
      terms_hash: p.termsHash,
      taker_sk: Buffer.from(sk).toString("hex"),
      taker_pub: N.getPublicKey(sk),
      swap_id: HV2.newSwapId(),
      hc_lead_max: p.hcLeadMax === undefined ? DEFAULT_HC_LEAD_MAX : p.hcLeadMax,
      pow_nonce: null,
      run_id: null,
      phase: "preparing",
      hv2: null,
      outbox: [],
      relays: [],
      end: null,
    };
    if (Buffer.isBuffer(sk)) sk.fill(0);
    validateRecord(rec);
    this._writeNew(rec);
    this.records.set(rec.take_id, rec);
    return clone(rec);
  }

  /** A copy of a record (with its key: for the manager only), or null. */
  get(takeId) {
    const rec = this.records.get(takeId);
    return rec ? clone(rec) : null;
  }

  /**
   * Saves the next revision of a record. `next.rev` must be the stored revision + 1; the fields the take was made with never change, and run_id / pow_nonce never change once set.
   * The record is on disk before this returns: a caller sends a message only after its save.
   */
  save(next) {
    if (!isPlain(next) || typeof next.take_id !== "string") fail("BAD_RECORD", "save needs a record");
    const cur = this.records.get(next.take_id);
    if (!cur) fail("NOT_FOUND", "no such take");
    if (next.rev !== cur.rev + 1) fail("STALE", "the record changed since it was read");
    if (cur.end !== null) fail("ENDED", "an ended take is not changed");
    for (const k of IMMUTABLE_KEYS) if (JSON.stringify(next[k]) !== JSON.stringify(cur[k])) fail("IMMUTABLE", `${k} cannot change`);
    if (cur.run_id !== null && next.run_id !== cur.run_id) fail("IMMUTABLE", "run_id cannot change once set");
    if (cur.pow_nonce !== null && next.pow_nonce !== cur.pow_nonce) fail("IMMUTABLE", "pow_nonce cannot change once set");
    const rec = { ...clone(next), updated_at: Math.max(this.now(), cur.updated_at) };
    validateRecord(rec);
    this._writeOver(rec);
    this.records.set(rec.take_id, rec);
    return clone(rec);
  }

  /** Ends a take (a fixed reason code); a record is never deleted here. */
  end(takeId, reason, { phase = "ended" } = {}) {
    const cur = this.records.get(takeId);
    if (!cur) fail("NOT_FOUND", "no such take");
    if (typeof reason !== "string" || !CODE_RE.test(reason)) fail("BAD_RECORD", "an end needs a reason code");
    if (phase !== "ended" && phase !== "done") fail("BAD_RECORD", "an end is ended or done");
    return this.save({ ...clone(cur), rev: cur.rev + 1, phase, end: { reason, at: this.now() } });
  }

  /** Public views of every record, newest first. */
  list() {
    return [...this.records.values()].sort((a, b) => b.created_at - a.created_at || (a.take_id < b.take_id ? -1 : 1)).map(publicView);
  }

  /** The live (not ended) take of an offer, as a public view, or null. */
  liveFor(makerPub, orderD) {
    for (const rec of this.records.values()) if (rec.end === null && rec.terms.order.pubkey === makerPub && rec.terms.order.d === orderD) return publicView(rec);
    return null;
  }

  /** The take that made a run folder, as a public view, or null (a crash between create and the run id's save is found by the run's own origin record, step 5). */
  byRunId(runId) {
    for (const rec of this.records.values()) if (rec.run_id === runId) return publicView(rec);
    return null;
  }

  status() {
    return { records: this.records.size, live: [...this.records.values()].filter((r) => r.end === null).length, unreadable: this.unreadable.map((u) => ({ ...u })), blocked: this.unreadable.length > 0 };
  }
}

module.exports = {
  TakerV2Store,
  TakerStoreError,
  RECORD_VERSION,
  RECORD_KEYS,
  IMMUTABLE_KEYS,
  PHASES,
  MAX_OUTBOX,
  MAX_WRAP_BYTES,
  MAX_PLAIN_BYTES,
  MAX_FILE_BYTES,
  validateRecord,
  publicView,
  handoverCfgOf,
};
