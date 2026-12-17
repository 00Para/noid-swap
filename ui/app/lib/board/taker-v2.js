"use strict";
/*
 * TakerV2Manager (v0.8.0 in-app v2 taker): this program takes a maker engine's sell-noid offer as Bob, over the v2 hand-over.
 *
 * ONE PATH. A take is: bind the terms from the RAW signed offer (taker-terms; the review's terms hash must still hold), write the take's sealed record
 * (taker-v2-store) before anything else, have the program make its own Bob swap from the bound form (callback, idempotent per take id) and check that
 * swap's run.json against the terms, mine the take's proof of work in small slices (the event loop never blocks), then run the taker side of HandoverV2 over
 * the program's relays until Bob has signed "checked". From there the program's swap screen settles the swap; this manager only relays and watches the
 * swap's outcome to close the hand-over.
 *
 * PERSIST, THEN SEND. Every change of the hand-over is saved (next revision, sealed, flushed) before a message it produced is published. A message is kept as
 * the signed gift wrap in the record, and a retry or a restart publishes that very wrap again (same id): the maker sees one take, never two.
 *
 * RESTART. A record that has not ended is resumed: before the take is sent, the run folder is asked for by take id (the callback finds the one it already
 * made) and the proof of work is mined again (deterministic: the same nonce); after it, the unsent messages are published again and the local step the
 * hand-over waits for is run again (HandoverV2.pendingLocalActions). The join runs at most once: the run folder's own join is asked for first.
 *
 * STOP. A stop is saved together with its cancel message while the record is still live; the message is published (a few tries), unstarted spends are
 * revoked, and only then does the record end. A stop that may have money in it (nothing_funded not true) does not end the record: it stays live in
 * "settling" (the offer stays locked against a second take) until the swap's own outcome is final.
 *
 * INPUT. Only gift wraps addressed to a live take's key, sealed by the order's maker key, for that take's swap id and key reach the hand-over; anything else is
 * dropped before any disk write, and a message that changes nothing is not saved (relay replays do not churn the record).
 *
 * SECRETS. The take's messaging key stays in the sealed record and this object. status(), list(), errors and every callback argument carry none.
 *
 * Callbacks (each may be async; run ids are the program's 32-hex run ids):
 *   prepareRun({ take_id, terms, origin }) -> { run_id }   make (or find, for this take id) the Bob swap folder from terms.form; origin: the
 *                                                  folder's taker-v2.json (lib/board/taker-origin.js: take id, order, the public signing context)
 *   readRun(run_id) -> run.json settings          for TT.runMatchesTerms, before the take and again before the join
 *   walletSetup(run_id) -> { bob_counter_addr }    the swap wallet's address (idempotent)
 *   signMessage(run_id, purpose, text) -> sig      EIP-191 by the swap wallet's key
 *   readTip(run_id) -> integer                     the NOID chain tip
 *   joinedDigest(run_id) -> digest | null          the digest of a join already made in that folder
 *   writeBundle(run_id, text)                      write the maker's bundle into the folder (idempotent for the same text)
 *   join(run_id) -> { exit_code, digest }          the program's join (new-bob)
 *   readiness(run_id) -> { depositCovered, approvalInForce, nothingFunded }
 *   outcome(run_id) -> null | settled | refunded | recovered | aborted
 *   revokeUnstarted(run_id | null, { reason, nothingFunded })
 *   onChange(view)                                 optional, a public view after each saved change
 */

const N = require("./note");
const HV2 = require("./handover-v2");
const giftwrap = require("./giftwrap");
const TT = require("../taker-terms");
const { TakerStoreError, publicView, handoverCfgOf } = require("./taker-v2-store");

/** The run folder's origin for a take (lib/board/taker-origin.js): its id, the order, and the public context both signed texts are built from. */
function takeOriginOf(rec) {
  const hv = new HV2.HandoverV2(handoverCfgOf({ ...rec, pow_nonce: null }));
  const sign = hv._signingContextBase();
  return {
    v: 1,
    kind: "taker_v2",
    take_id: rec.take_id,
    order: { pubkey: rec.terms.order.pubkey, d: rec.terms.order.d, id: rec.terms.order.id },
    sign: { ...sign, fill_noid_micro: String(sign.fill_noid_micro), locked_quote_units: String(sign.locked_quote_units) },
  };
}

const DEFAULTS = Object.freeze({
  powChunk: 4096, // hashes per slice of the take's proof of work
  outboxRetryS: 10,
  outboxMaxTries: 60,
  stopPublishTries: 3,
  readyPollS: 5,
  outcomePollS: 30,
  minSendLeftS: 60, // an offer that ends sooner than this is not taken (checked again just before the take is sent)
  wrapPowBits: 0, // the engine's own default for incoming wraps (maker-executor minWrapPowBits)
});
const CALLBACKS = Object.freeze(["prepareRun", "readRun", "walletSetup", "signMessage", "readTip", "joinedDigest", "writeBundle", "join", "recordCheck", "readiness", "outcome", "revokeUnstarted"]);
const MAX_SEEN_WRAPS = 1024;
/** The hand-over phases reached only after Bob's join digest equalled the maker's bundle message digest. */
const CHECK_RECORD_PHASES = new Set(["await_ready", "bob_signing_checked", "checked_sent", "watching"]);
const MAX_INBOX = 32;
// v0.8.0 audit P2-5: anyone can send a wrap tagged with a take's key, and each costs a signature check and two decryptions before its author
// is known. A take's wraps are checked for size and time first (cheap), then at most UNWRAPS_PER_MIN are opened a minute; one held back by
// that cap (or by MAX_INBOX) is not marked seen, the pool forgets it (pool.forget), and the subscription is renewed once the minute is over,
// so the relays send it again: held back, never lost, and nothing kept in memory.
const UNWRAPS_PER_MIN = 60;
const WRAP_FUTURE_SKEW_S = 600; // a wrap is backdated, never dated ahead (giftwrap.wrap): more than this ahead of our clock is not a maker's
const WRAP_PAST_SLACK_S = 3600; // the maker's backdate window (giftwrap.TWO_DAYS) before the take was made, plus this
const MAX_RELAYS = 8;
const RUN_ID_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const WSS_RE = /^wss:\/\/[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~\/-]{0,40})?$/;
const OUTCOMES = new Set(HV2.DONE_PHASES);
const MAX_RETRY_INBOX = 8;
const RUN_READ_TRIES = 3;
/** One join per run folder in this process, across manager restarts (a vault lock and unlock): a second caller waits for the first. */
const JOINS = new Map();

/** The record's phase for a live hand-over phase (the protocol's own phases stay in the snapshot). */
const LIVE_PHASE = Object.freeze({
  taking: "sent",
  bob_setup: "handing_over",
  bob_signing_addresses: "handing_over",
  addresses_sent: "handing_over",
  bundle_wait_tip: "handing_over",
  joining: "handing_over",
  await_ready: "funding",
  bob_signing_checked: "funding",
  checked_sent: "checked_sent",
  watching: "settling",
});

class TakerManagerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TakerManagerError";
    this.code = code;
  }
}

/** A fixed code for a hand-over stop (the record's end reason and the code the page turns into words). */
function stopCode(reason) {
  const r = String(reason || "");
  const m = /^the maker declined \(([a-z_]+)\)$/.exec(r);
  if (m) return HV2.DECLINE_REASONS.includes(m[1]) ? `declined_${m[1]}` : "declined";
  if (r.startsWith("the other side cancelled")) return "maker_cancelled";
  if (r.startsWith("cancelled here")) return "cancelled_here";
  if (r.startsWith("commitment window expired") || r.startsWith("time limit in") || r.includes("valid_until_ts is already expired")) return "timeout";
  if (r.startsWith("join")) return "join_refused";
  if (r.startsWith("helper failed") || r.startsWith("Bob's wallet") || r.startsWith("the signature from the helper")) return "local_step_failed";
  if (r.includes("bundle") || r.startsWith("h_create")) return "bundle_refused";
  if (r.startsWith("maker ") || r.startsWith("accept ") || r.startsWith("maker_counter_addr")) return "bad_accept";
  return "stopped";
}

function phaseOf(hv, current) {
  if (hv.s.stopped || hv.s.finished) return current === "preparing" || current === "mining" ? "sent" : current;
  return LIVE_PHASE[hv.s.phase] || current;
}

const errCode = (e) => {
  const raw = e && typeof e.code === "string" ? e.code.toUpperCase() : "";
  return /^[A-Z][A-Z0-9_]{0,40}$/.test(raw) ? raw : "INTERNAL";
};

class TakerV2Manager {
  /**
   * @param {{ store: object, pool: { subscribe: Function, publish: Function, on: Function, off?: Function }, callbacks: object, now?: () => number,
   *           ownMakerKeys?: () => string[], relays?: string[], limits?: object }} opts now: unix seconds
   */
  constructor(opts = {}) {
    if (!opts || !opts.store || typeof opts.store.create !== "function" || typeof opts.store.save !== "function") throw new TakerManagerError("NO_STORE", "a take store is required");
    const pool = opts.pool;
    if (!pool || typeof pool.subscribe !== "function" || typeof pool.publish !== "function" || typeof pool.on !== "function") throw new TakerManagerError("NO_POOL", "a relay pool is required");
    const cb = opts.callbacks || {};
    for (const k of CALLBACKS) if (typeof cb[k] !== "function") throw new TakerManagerError("NO_CALLBACK", `the ${k} callback is required`);
    this.store = opts.store;
    this.pool = pool;
    this.cb = cb;
    this.now = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
    this.ownMakerKeys = typeof opts.ownMakerKeys === "function" ? opts.ownMakerKeys : () => [];
    this.relays = [...new Set((Array.isArray(opts.relays) ? opts.relays : []).filter((u) => typeof u === "string" && WSS_RE.test(u)))].slice(0, MAX_RELAYS);
    this.o = { ...DEFAULTS };
    for (const [k, v] of Object.entries(opts.limits || {})) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULTS, k) || !Number.isSafeInteger(v) || v < 0) throw new TakerManagerError("BAD_LIMIT", `bad limit ${k}`);
      this.o[k] = v;
    }
    this.entries = new Map(); // take_id -> entry
    this.byPub = new Map(); // taker_pub -> entry
    this.started = false;
    this._onEvent = (ev) => this._onWrap(ev);
  }

  // ------------------------------------------------------------------ lifecycle

  /** Listens on the relays and resumes every take that has not ended. */
  start() {
    if (this.started) return this.list();
    this.started = true;
    this.pool.on("event", this._onEvent);
    for (const v of this.store.list()) if (v.end === null) this._resume(v.take_id);
    return this.list();
  }

  /** Stops listening; in-flight steps are dropped (a restart resumes from the records). */
  stop() {
    this.started = false;
    if (typeof this.pool.off === "function") this.pool.off("event", this._onEvent);
    else if (typeof this.pool.removeListener === "function") this.pool.removeListener("event", this._onEvent);
    for (const e of this.entries.values()) this._close(e);
    this.entries.clear();
    this.byPub.clear();
  }

  // ------------------------------------------------------------------ the page's entry points

  /** The review: the bound terms (public), their hash and the fill range, or a refusal { ok: false, code, why }. Writes nothing. */
  review(event, input, opts = {}) {
    return TT.bindTakerTerms(event, input, { noidMode: opts.noidMode, singleNodeOk: opts.singleNodeOk, now: this.now(), ownMakerKeys: this.ownMakerKeys() });
  }

  /**
   * Takes the offer with the reviewed terms. The terms are bound again from the raw event now; a different hash (the offer, the price or your figures changed,
   * or time ran out) refuses. Returns { ok, take } at once; the take then runs on its own.
   */
  take(event, input, opts = {}) {
    if (!this.started) return { ok: false, code: "NOT_STARTED", why: "the taker is not running" };
    const b = this.review(event, input, opts);
    if (!b.ok) return { ok: false, code: b.code, why: b.why };
    if (typeof opts.termsHash !== "string" || opts.termsHash !== b.hash) return { ok: false, code: "TERMS_CHANGED", why: "the offer or your figures changed since the review: review it again" };
    let rec;
    try {
      rec = this.store.create({ event, terms: b.terms, termsHash: b.hash });
    } catch (e) {
      if (e instanceof TakerStoreError) return { ok: false, code: e.code, why: e.code === "LIVE_TAKE_EXISTS" ? "this offer already has a take in progress" : "the take could not be recorded" };
      throw e;
    }
    const e = this._add(rec);
    this._advance(e);
    return { ok: true, take: this._view(e) };
  }

  /** Cancels a take: before it was sent it simply ends; after, the hand-over decides (a funded swap keeps being watched and settled by the swap screen). */
  async cancel(takeId, code = "user") {
    const e = this.entries.get(takeId);
    if (!e) return { ok: false, code: "NOT_FOUND" };
    e.cancelRequested = true;
    await this._enqueue(e, async () => {
      if (e.rec.end !== null) return;
      if (!e.hv) return this._endUnsent(e, "cancelled_here");
      this._apply(e, (hv) => hv.cancel(HV2.CANCEL_CODES.includes(code) ? code : "user", this.now()));
      return undefined;
    });
    return { ok: true, take: this._view(e) };
  }

  /** Time limits, message retries and polls. The program calls it every second or so. */
  step() {
    const at = this.now();
    for (const e of this.entries.values()) {
      if (e.closed || e.rec.end !== null) continue;
      if (!e.hv) {
        this._advance(e);
        continue;
      }
      const hv = e.hv;
      if (e.retryInbox.length) {
        const msgs = e.retryInbox.splice(0);
        this._enqueue(e, () => {
          for (const m of msgs) this._receive(e, m);
        });
      }
      // P2-5: wraps were left unopened by the cap: once its minute is over, ask the relays again (the seen ones are skipped unopened)
      if (e.unwrapDropped && at - e.unwraps.start >= 60 && e.sub) {
        e.unwrapDropped = false;
        try {
          e.sub.close();
        } catch {
          /* closing */
        }
        e.sub = null;
        this._subscribe(e);
      }
      if (hv.s.stopped || hv.s.finished) {
        if (!e.ending) this._enqueue(e, () => this._afterEnd(e));
      } else this._enqueue(e, () => this._apply(e, (h) => h.tick(this.now())));
      if (e.redoLocal) {
        e.redoLocal = false;
        this._enqueue(e, () => this._actions(e, e.hv.pendingLocalActions()));
      }
      for (const m of e.rec.outbox) {
        if (m.sent_at !== null) continue;
        const tries = e.tries.get(m.seq) || m.tries;
        if (tries >= this.o.outboxMaxTries) continue;
        if (at - (e.lastTry.get(m.seq) || 0) >= this.o.outboxRetryS) this._publish(e, m.seq);
      }
      // the program's own record of the bundle check: only once the hand-over matched Bob's join digest with the maker's (await_ready and on)
      if (!e.checkRecorded && !hv.s.stopped && CHECK_RECORD_PHASES.has(hv.s.phase) && hv.s.bundle && e.rec.run_id !== null) {
        const digest = hv.s.bundle.digest;
        const runId = e.rec.run_id;
        if (!e.inflight.has("record_check")) {
          e.inflight.add("record_check");
          Promise.resolve()
            .then(() => this.cb.recordCheck(runId, digest))
            .then(
              (done) => {
                if (done === true) e.checkRecorded = true;
              },
              () => {},
            )
            .then(() => e.inflight.delete("record_check"));
        }
      }
      if (!hv.s.stopped && hv.s.phase === "await_ready" && at - e.lastReady >= this.o.readyPollS) {
        e.lastReady = at;
        this._helper(e, "readiness", () => this.cb.readiness(e.rec.run_id), (h, r) => this._readinessFacts(h, r));
      }
      if (this._watchingOutcome(e) && at - e.lastOutcome >= this.o.outcomePollS) {
        e.lastOutcome = at;
        this._pollOutcome(e);
      }
    }
  }

  /** A take's public view (no key, no wrap, no event), or null. */
  status(takeId) {
    const e = this.entries.get(takeId);
    if (e) return this._view(e);
    const rec = this.store.get(takeId);
    return rec ? this._viewOf(rec, null, null) : null;
  }

  /** Every take's public view, newest first. */
  list() {
    return this.store.list().map((v) => {
      const e = this.entries.get(v.take_id);
      return e ? this._view(e) : this.status(v.take_id);
    });
  }

  // ------------------------------------------------------------------ entries and the per-take queue

  _add(rec) {
    const e = {
      id: rec.take_id,
      rec,
      hv: rec.hv2 ? new HV2.HandoverV2(handoverCfgOf(rec), rec.hv2) : null,
      sk: Buffer.from(rec.taker_sk, "hex"),
      sub: null,
      seen: new Set(),
      inbox: 0,
      unwraps: { start: 0, n: 0 }, // P2-5: decryptions in the current minute
      unwrapDropped: false, // P2-5: a wrap was left unopened (the cap): renew the subscription when the minute is over
      retryInbox: [],
      redoLocal: false,
      published: new Set(), // seqs a relay took (before the record says so)
      ending: false,
      flushed: false,
      queue: Promise.resolve(),
      inflight: new Set(),
      publishing: new Set(),
      tries: new Map(),
      lastTry: new Map(),
      lastReady: 0,
      lastOutcome: 0,
      advancing: false,
      stopHandled: false,
      cancelRequested: false,
      checkRecorded: false,
      closed: false,
      error: null,
    };
    this.entries.set(e.id, e);
    this.byPub.set(rec.taker_pub, e);
    return e;
  }

  _close(e) {
    e.closed = true;
    if (e.sub) {
      try {
        e.sub.close();
      } catch {
        /* closing */
      }
      e.sub = null;
    }
    e.sk.fill(0);
  }

  /** Runs `fn` after every earlier step of this take (one at a time per take). Never rejects. */
  _enqueue(e, fn) {
    e.queue = e.queue.then(() => (e.closed ? undefined : fn())).catch((err) => {
      e.error = errCode(err);
    });
    return e.queue;
  }

  _subscribe(e) {
    if (e.sub || e.closed) return;
    const since = Math.max(0, e.rec.created_at - giftwrap.TWO_DAYS - 3600);
    e.sub = this.pool.subscribe([{ kinds: [N.KINDS.WRAP], "#p": [e.rec.taker_pub], since }]);
  }

  _resume(takeId) {
    const rec = this.store.get(takeId);
    if (!rec || rec.end !== null) return;
    const e = this._add(rec);
    if (!e.hv) {
      this._advance(e);
      return;
    }
    this._subscribe(e);
    this._enqueue(e, async () => {
      const hv = e.hv;
      if (hv.s.stopped || hv.s.finished) return this._afterEnd(e);
      for (const m of e.rec.outbox) if (m.sent_at === null) this._publish(e, m.seq);
      this._actions(e, hv.pendingLocalActions());
      return undefined;
    });
  }

  // ------------------------------------------------------------------ saving

  /** Saves the record with `patch` (and the hand-over's snapshot and new messages when `out` is given), then publishes and runs what `out` asked for. */
  _commit(e, out, patch = {}) {
    const rec = e.rec;
    const items = [];
    if (out) {
      for (const s of out.send) {
        const { wrap } = HV2.wrapMessageV2(s.content, e.sk, s.to, { now: this.now(), ...(this.o.wrapPowBits > 0 ? { powBits: this.o.wrapPowBits } : {}) });
        items.push({ seq: s.seq, type: s.type, wrap, tries: 0, sent_at: null });
      }
    }
    const next = { ...rec, ...patch, rev: rec.rev + 1, outbox: [...rec.outbox, ...items] };
    if (e.hv) {
      next.hv2 = e.hv.snapshot();
      next.phase = phaseOf(e.hv, next.phase);
    }
    e.rec = this.store.save(next); // throws: the caller rolls back
    e.error = null;
    for (const it of items) this._publish(e, it.seq);
    if (out) this._actions(e, out.actions);
    if (e.hv && (e.hv.s.stopped || e.hv.s.finished) && !e.ending) this._enqueue(e, () => this._afterEnd(e));
    this._changed(e);
    return true;
  }

  /** Feeds the hand-over (`fn(hv) -> out`), saves when anything changed, rolls the hand-over back when the save fails. */
  _apply(e, fn) {
    const hv = e.hv;
    if (!hv || e.rec.end !== null) return false;
    const cp = hv.snapshot();
    const before = JSON.stringify(cp);
    let out;
    try {
      out = fn(hv);
    } catch (err) {
      hv.rollbackTo(cp);
      e.error = "MACHINE_ERROR";
      return false;
    }
    const changed = JSON.stringify(hv.snapshot()) !== before;
    if (!changed && out.send.length === 0 && out.actions.length === 0 && !out.stopped) return true;
    try {
      return this._commit(e, out);
    } catch (err) {
      hv.rollbackTo(cp);
      e.error = errCode(err);
      return false;
    }
  }

  _save(e, patch) {
    e.rec = this.store.save({ ...e.rec, ...patch, rev: e.rec.rev + 1 });
    e.error = null;
    this._changed(e);
  }

  _changed(e) {
    if (typeof this.cb.onChange !== "function") return;
    try {
      this.cb.onChange(this._view(e));
    } catch {
      /* an observer never breaks a take */
    }
  }

  // ------------------------------------------------------------------ before the take is sent

  /** The steps before the take is sent; safe to call again (each step looks at the record). */
  _advance(e) {
    if (e.advancing || e.hv || e.rec.end !== null || e.closed) return;
    e.advancing = true;
    this._enqueue(e, async () => {
      try {
        await this._advanceSteps(e);
      } finally {
        e.advancing = false;
      }
    });
  }

  async _advanceSteps(e) {
    if (e.hv || e.rec.end !== null) return;
    if (e.cancelRequested) return this._endUnsent(e, "cancelled_here");
    // 1. the program's Bob swap folder, found or made for this take id
    if (e.rec.run_id === null) {
      let r = null;
      try {
        r = await this.cb.prepareRun({ take_id: e.rec.take_id, terms: e.rec.terms, origin: takeOriginOf(e.rec) });
      } catch {
        r = null;
      }
      if (e.closed) return undefined;
      if (!r || typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id)) return this._endUnsent(e, "prepare_failed");
      this._save(e, { run_id: r.run_id, relays: this.relays });
    }
    if (e.cancelRequested) return this._endUnsent(e, "cancelled_here");
    // 2. its run.json is the terms (a read that fails is tried again later; a run.json that differs ends the take)
    const run = await this._runMatches(e);
    if (e.closed || run === "error") return undefined;
    if (run === "origin_lost") return this._endUnsent(e, "origin_lost");
    if (run !== "match") return this._endUnsent(e, "run_mismatch");
    // 3. time left on the offer
    if (Number(e.rec.terms.order.expiration) - this.now() < this.o.minSendLeftS) return this._endUnsent(e, "offer_expiring");
    // 4. the proof of work (the first nonce from 0: a restart finds the same one)
    if (e.rec.phase !== "mining") this._save(e, { phase: "mining" });
    const nonce = e.rec.pow_nonce !== null ? e.rec.pow_nonce : await this._mine(e);
    if (e.closed) return undefined;
    if (nonce === null) return this._endUnsent(e, "cancelled_here");
    if (Number(e.rec.terms.order.expiration) - this.now() < this.o.minSendLeftS) return this._endUnsent(e, "offer_expiring");
    // 5. the hand-over and the take: one save (nonce, snapshot, the take's wrap), then the publish
    const hv = new HV2.HandoverV2(handoverCfgOf({ ...e.rec, pow_nonce: nonce }));
    const at = this.now();
    hv.fact("nothing_funded", true, at);
    const out = hv.start(at);
    e.hv = hv;
    try {
      this._commit(e, out, { pow_nonce: nonce });
    } catch (err) {
      e.hv = null;
      e.error = errCode(err);
      return undefined;
    }
    this._subscribe(e);
    return undefined;
  }

  /** "match", "mismatch", "origin_lost" (the folder is open but its taker-v2.json is gone), or "error" (run.json could not be read, after a few tries). */
  async _runMatches(e) {
    for (let i = 0; i < RUN_READ_TRIES; i++) {
      if (e.closed) return "error";
      let settings;
      try {
        settings = await this.cb.readRun(e.rec.run_id);
      } catch (err) {
        if (errCode(err) === "NOT_A_TAKE") return "origin_lost";
        await new Promise((r) => setTimeout(r, 200 * (i + 1)));
        continue;
      }
      return TT.runMatchesTerms(e.rec.terms, settings).ok === true ? "match" : "mismatch";
    }
    return "error";
  }

  _powInput(rec) {
    const t = rec.terms;
    return {
      order_d: t.order.d,
      swap: rec.swap_id,
      taker: rec.taker_pub,
      chain: t.order.chain,
      network: t.order.network,
      asset: t.order.asset,
      side: t.order.side,
      fill_noid_micro: t.fill_noid_micro,
      quote_units: t.quote_units,
    };
  }

  /** Mines the take's proof of work a slice at a time, yielding to the event loop between slices. null when the take was cancelled or closed. */
  async _mine(e) {
    const input = this._powInput(e.rec);
    const chunk = Math.max(1, this.o.powChunk);
    for (let start = 0; start < 2 ** 32; start += chunk) {
      if (e.closed || e.cancelRequested) return null;
      try {
        return HV2.computeTakePow(input, HV2.MIN_TAKE_POW_BITS, { startNonce: start, maxIterations: chunk }).pow_nonce;
      } catch (err) {
        if (!/failed to mine/.test(String(err && err.message))) throw err;
      }
      await new Promise((r) => setImmediate(r));
    }
    return null;
  }

  /** Ends a take that never reached the maker (nothing was sent, nothing funded). */
  async _endUnsent(e, reason) {
    if (e.rec.end !== null) return;
    if (e.rec.run_id !== null) {
      try {
        await this.cb.revokeUnstarted(e.rec.run_id, { reason, nothingFunded: true });
      } catch {
        /* the swap screen still shows the folder */
      }
      if (e.closed || e.rec.end !== null) return;
    }
    e.rec = this.store.end(e.id, reason);
    this._changed(e);
    this._close(e);
  }

  // ------------------------------------------------------------------ the hand-over's local steps

  _actions(e, actions) {
    for (const a of actions || []) {
      const g = a.args || {};
      switch (a.action) {
        case "wallet_setup":
          this._helper(
            e,
            "wallet_setup",
            () => this.cb.walletSetup(e.rec.run_id),
            (hv, r) => hv.helperResult("wallet_setup_bob", r && typeof r.bob_counter_addr === "string" ? { bob_counter_addr: r.bob_counter_addr } : { failed: true }, this.now()),
          );
          break;
        case "sign_message": {
          const purpose = g.purpose === "checked" ? "checked" : "addresses";
          this._helper(
            e,
            `sign_${purpose}`,
            () => this.cb.signMessage(e.rec.run_id, purpose, g.text),
            (hv, sig) => hv.helperResult("sign_message", typeof sig === "string" ? { purpose, signature: sig } : { failed: true }, this.now()),
          );
          break;
        }
        case "read_tip":
          this._helper(
            e,
            "read_tip",
            () => this.cb.readTip(e.rec.run_id),
            (hv, tip) => (Number.isSafeInteger(tip) && tip >= 0 ? hv.fact("tip", tip, this.now()) : hv.cancel("helper", this.now())),
          );
          break;
        case "join_bob":
          this._helper(e, "join", () => this._join(e), (hv, r) => hv.helperResult("join_bob", r && typeof r === "object" ? r : { failed: true }, this.now()));
          break;
        default:
          // start_run_folder: the folder exists before the take; write_bundle_file: written by the join step; board_stop, revoke_unstarted_spends,
          // release_board: handled when the record ends (_afterEnd)
          break;
      }
    }
  }

  /** The join, at most once per folder: a join already made there is reported, never made again. */
  /** Returns null when this manager was stopped meanwhile (its result is never used). */
  async _join(e) {
    const runId = e.rec.run_id;
    for (;;) {
      const running = JOINS.get(runId);
      if (running) await Promise.race([running.catch(() => {}), new Promise((r) => setTimeout(r, 500))]); // a stuck join elsewhere: its folder says when it is made
      if (e.closed) return null;
      const done = await this.cb.joinedDigest(runId);
      if (e.closed) return null;
      if (typeof done === "string" && HEX64_RE.test(done)) return { exit_code: 0, digest: done };
      if (JOINS.has(runId)) continue;
      const run = await this._runMatches(e);
      if (e.closed) return null;
      if (run !== "match") return { failed: true };
      const bundle = e.hv && e.hv.s.bundle ? e.hv.s.bundle.text : null;
      if (typeof bundle !== "string") return { failed: true };
      await this.cb.writeBundle(runId, bundle);
      if (e.closed) return null;
      if (JOINS.has(runId)) continue;
      const p = Promise.resolve().then(() => this.cb.join(runId));
      JOINS.set(runId, p);
      let r;
      try {
        r = await p;
      } finally {
        if (JOINS.get(runId) === p) JOINS.delete(runId);
      }
      return r && Number.isInteger(r.exit_code) ? { exit_code: r.exit_code, ...(typeof r.digest === "string" ? { digest: r.digest } : {}) } : { failed: true };
    }
  }

  /** Runs a callback once at a time per name; its result is fed to the hand-over in the take's queue. A thrown callback is a failed step. */
  _helper(e, name, run, apply) {
    if (e.inflight.has(name) || e.closed) return;
    e.inflight.add(name);
    Promise.resolve()
      .then(run)
      .then(
        (r) => ({ ok: true, r }),
        (err) => ({ ok: false, r: null, code: errCode(err) }),
      )
      .then((res) =>
        this._enqueue(e, () => {
          e.inflight.delete(name);
          if (!e.hv || e.rec.end !== null) return;
          if (res.code === "NOT_A_TAKE") return this._originLost(e);
          // a result whose save failed is lost: the step is run again on the next step() (each one is safe to repeat)
          if (!this._apply(e, (hv) => apply(hv, res.ok ? res.r : null)) && e.error !== "MACHINE_ERROR") e.redoLocal = true;
        }),
      );
  }

  /**
   * v0.8.0 audit P2-4: the take's swap folder is open but its taker-v2.json is gone (a folder made by a build that did not flush it, then a
   * power loss), so every callback refuses it as not a take's. Never a silent wait: before the take is sent the take ends ("origin_lost"); sent
   * with nothing funded, the hand-over is cancelled; once Bob checked (or money may be in the swap) the record stays, keep-awake stays on, and
   * the take says it needs the person: the folder is an ordinary swap on the swap screen now, settled or refunded from there.
   */
  _originLost(e) {
    if (e.closed || e.rec.end !== null || e.originLost) return undefined;
    const hv = e.hv;
    if (!hv) return this._endUnsent(e, "origin_lost");
    const mayBeFunded = hv.s.checkedReached === true || hv.s.facts.nothingFunded !== true || (hv.s.stopped && hv.s.stopped.nothingFunded !== true);
    if (!mayBeFunded && !hv.s.stopped) {
      this._apply(e, (h) => h.cancel("helper", this.now()));
      return undefined;
    }
    e.originLost = true;
    this._changed(e);
    return undefined;
  }

  _readinessFacts(hv, r) {
    const at = this.now();
    const out = { send: [], actions: [], notes: [], stopped: null };
    if (!r || typeof r !== "object") return out;
    const merge = (o) => {
      out.send.push(...o.send);
      out.actions.push(...o.actions);
      out.notes.push(...o.notes);
      if (o.stopped) out.stopped = o.stopped;
    };
    if (r.nothingFunded === true || r.nothingFunded === false || r.nothingFunded === "unknown") merge(hv.fact("nothing_funded", r.nothingFunded, at));
    merge(hv.fact("bob_approval_in_force", r.approvalInForce === true, at));
    merge(hv.fact("bob_deposit_covered", r.depositCovered === true, at));
    return out;
  }

  // ------------------------------------------------------------------ messages

  async _publish(e, seq) {
    const item = e.rec.outbox.find((m) => m.seq === seq);
    if (!item || item.sent_at !== null || e.publishing.has(seq) || e.closed) return false;
    e.publishing.add(seq);
    e.lastTry.set(seq, this.now());
    e.tries.set(seq, (e.tries.get(seq) || item.tries) + 1);
    let res = null;
    try {
      res = await this.pool.publish(item.wrap);
    } catch {
      res = null;
    } finally {
      e.publishing.delete(seq);
    }
    if (!res || !(res.accepted > 0)) return false;
    e.published.add(seq);
    await this._enqueue(e, () => {
      if (e.rec.end !== null) return;
      const i = e.rec.outbox.findIndex((m) => m.seq === seq);
      if (i < 0 || e.rec.outbox[i].sent_at !== null) return;
      const outbox = e.rec.outbox.map((m, j) => (j === i ? { ...m, tries: e.tries.get(seq) || m.tries + 1, sent_at: this.now() } : m));
      this._save(e, { outbox });
    });
    return true;
  }

  _onWrap(ev) {
    try {
      if (!ev || ev.kind !== N.KINDS.WRAP || !Array.isArray(ev.tags) || typeof ev.id !== "string") return;
      const ps = ev.tags.filter((t) => Array.isArray(t) && t[0] === "p");
      if (ps.length !== 1) return;
      const e = this.byPub.get(ps[0][1]);
      if (!e || e.closed || !e.hv || e.rec.end !== null || e.seen.has(ev.id)) return;
      const seen = () => {
        e.seen.add(ev.id);
        if (e.seen.size > MAX_SEEN_WRAPS) e.seen.delete(e.seen.values().next().value);
      };
      // P2-5: the cheap checks first: no maker's wrap is this large, dated ahead, or older than the backdate window before the take
      const now = this.now();
      if (typeof ev.content !== "string" || ev.content.length > giftwrap.MAX_WRAP_CONTENT) return seen();
      if (!Number.isSafeInteger(ev.created_at) || ev.created_at > now + WRAP_FUTURE_SKEW_S || ev.created_at < e.rec.created_at - giftwrap.TWO_DAYS - WRAP_PAST_SLACK_S) return seen();
      // then the caps, before any signature check or decryption; a wrap they hold back is not marked seen
      if (now - e.unwraps.start >= 60) e.unwraps = { start: now, n: 0 };
      if (e.inbox >= MAX_INBOX || e.unwraps.n >= UNWRAPS_PER_MIN) {
        e.unwrapDropped = true;
        if (typeof this.pool.forget === "function") this.pool.forget(ev.id);
        return undefined;
      }
      e.unwraps.n++;
      seen();
      const u = HV2.unwrapMessageV2(ev, e.sk);
      if (!u.ok || u.author !== e.rec.terms.order.pubkey || u.msg.swap !== e.rec.swap_id || u.msg.taker !== e.rec.taker_pub) return;
      e.inbox++;
      this._enqueue(e, () => {
        e.inbox--;
        this._receive(e, { from: u.author, content: u.content });
      });
    } catch {
      /* never throw out of the relay listener */
    }
  }

  /** Feeds one maker message; when its save fails it is kept and fed again on the next step (the relays will not send it again). */
  _receive(e, m) {
    if (this._apply(e, (hv) => hv.receive({ from: m.from, content: m.content, at: this.now() }))) return;
    if (e.error !== "MACHINE_ERROR" && e.retryInbox.length < MAX_RETRY_INBOX) e.retryInbox.push(m);
  }

  // ------------------------------------------------------------------ the end of the hand-over

  _watchingOutcome(e) {
    const hv = e.hv;
    if (!hv || e.rec.end !== null) return false;
    if (hv.s.checkedReached) return true;
    return Boolean(hv.s.stopped && hv.s.stopped.nothingFunded !== true);
  }

  _pollOutcome(e) {
    this._helper(
      e,
      "outcome",
      () => (e.originLost ? this.cb.outcome(e.rec.run_id, { originLost: true }) : this.cb.outcome(e.rec.run_id)),
      (hv, r) => {
        const empty = { send: [], actions: [], notes: [], stopped: null };
        if (typeof r !== "string" || !OUTCOMES.has(r)) return empty;
        e.outcome = r;
        if (hv.s.stopped || hv.s.finished) {
          this._enqueue(e, () => this._afterEnd(e));
          return empty;
        }
        return hv.finish(r, this.now()); // tells the maker; _commit then ends the record
      },
    );
  }

  /** After a stop or a finish: the cancel goes out, unstarted spends are revoked, and the record ends unless money may be in the swap. */
  async _afterEnd(e) {
    if (e.rec.end !== null || !e.hv || e.ending) return;
    e.ending = true;
    try {
      await this._afterEndSteps(e);
    } finally {
      e.ending = false;
    }
  }

  async _afterEndSteps(e) {
    const hv = e.hv;
    if (!e.flushed) {
      // the cancel or done message: a few tries before the record ends (an ended record keeps no retries)
      for (let i = 0; i < this.o.stopPublishTries; i++) {
        for (let w = 0; e.publishing.size > 0 && w < 100; w++) await new Promise((r) => setTimeout(r, 50)); // a publish under way finishes first
        if (e.closed || e.rec.end !== null) return;
        const unsent = e.rec.outbox.filter((m) => m.sent_at === null && !e.published.has(m.seq));
        if (unsent.length === 0) break;
        for (const m of unsent) {
          try {
            const r = await this.pool.publish(m.wrap);
            if (e.closed || e.rec.end !== null) return;
            if (r && r.accepted > 0) {
              e.published.add(m.seq);
              const outbox = e.rec.outbox.map((x) => (x.seq === m.seq ? { ...x, tries: x.tries + 1, sent_at: this.now() } : x));
              this._save(e, { outbox });
            }
          } catch {
            /* the maker's own time limit ends its side */
          }
        }
      }
      e.flushed = true;
    }
    if (hv.s.stopped && !e.stopHandled) {
      try {
        await this.cb.revokeUnstarted(e.rec.run_id, { reason: stopCode(hv.s.stopped.reason), nothingFunded: hv.s.stopped.nothingFunded });
      } catch {
        /* the swap screen still offers the sweep */
      }
      if (e.closed || e.rec.end !== null) return;
      e.stopHandled = true;
    }
    if (hv.s.stopped && hv.s.stopped.nothingFunded === true) {
      e.rec = this.store.end(e.id, stopCode(hv.s.stopped.reason));
    } else if (e.outcome && OUTCOMES.has(e.outcome)) {
      e.rec = this.store.end(e.id, e.outcome, { phase: "done" });
    } else {
      if (e.rec.phase !== "settling") this._save(e, { phase: "settling" });
      return; // the swap's outcome closes it (step polls)
    }
    this._changed(e);
    this._close(e);
  }

  // ------------------------------------------------------------------ views

  _view(e) {
    return this._viewOf(e.rec, e.hv, e.originLost ? "ORIGIN_LOST" : e.error);
  }

  _viewOf(rec, hv, error) {
    const t = rec.terms;
    const s = hv ? hv.s : rec.hv2;
    return {
      ...publicView(rec),
      chain: t.order.chain,
      network: t.order.network,
      asset: t.order.asset,
      profile: t.profile,
      fill_noid_micro: t.fill_noid_micro,
      quote_units: t.quote_units,
      contract: t.contract,
      stop_code: s && s.stopped ? stopCode(s.stopped.reason) : null,
      nothing_funded: s ? s.facts.nothingFunded : true,
      deposit_covered: s ? s.facts.bobDepositCovered === true : false,
      approval_in_force: s ? s.facts.bobApprovalInForce === true : false,
      checked: s ? s.checkedReached === true : false,
      error: error || null,
    };
  }
}

module.exports = { TakerV2Manager, TakerManagerError, stopCode, DEFAULTS, LIVE_PHASE };
