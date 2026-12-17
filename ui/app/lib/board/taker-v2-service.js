"use strict";
/*
 * The in-app v2 taker inside the program server: the take manager's life (made when the vault is open, dropped when it is not), its routes, and its part of the
 * at-stake list (quit guard, tray, keep-awake).
 *
 * WHAT THE PAGE MAY SAY. A review or a take names an offer by (maker key, d, event id) and, optionally, a fill; nothing else. The signed offer is the order book's
 * own copy of that slot's current open event (orderbook getOrderEvent), never one the page sends. Every other input comes from the program's settings, read
 * again at each request: the person's NOID and refund addresses, the Parano1d mode, the second Ethereum node (single-node only on a test network without one),
 * the relays (board.relays, else the board's own three: the rule the liquidity engine uses), and this program's own maker key (the self-take check; a key that
 * cannot be read refuses the review).
 *
 * RELAYS. Nothing connects at start: the relay pool and the manager start when the page reviews or takes an offer, or when the program finds a live take
 * in its records (a restart resumes it); `eligible: false` (the self-test, tests without a fake relay) never connects.
 *
 * AT STAKE. A take's swap folder counts from the moment it exists, before Bob's swap file does (SwapSet counts a Bob swap as active only from the join): each
 * live take with a folder adds one entry, `<run id>:take`, active until the swap's own entry is active (never counted twice), and always keep_awake (the
 * hand-over has a 10-minute window, and a funded stop is settled by this program).
 */

const crypto = require("crypto");
const path = require("path");
const TT = require("../taker-terms");
const N = require("./note");
const { RelayPool } = require("./relay");
const { TakerV2Manager } = require("./taker-v2");
const { TakerV2Store } = require("./taker-v2-store");
const { createTakerV2Program } = require("./taker-v2-program");
const offerpost = require("../offerpost");
const newSwapNotice = require("../newswapnotice");

const TAKER_RUN_ID = crypto.createHash("sha256").update("no1d-taker-v2-store").digest("hex").slice(0, 32);
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const DEC_RE = /^[1-9][0-9]{0,19}$/;
const POST_PATHS = Object.freeze({ "/api/orderbook/v2/review": 1024, "/api/orderbook/v2/take": 1024, "/api/orderbook/v2/cancel": 512 });
const OFFER_KEYS = ["maker", "d", "event_id", "fill_noid_micro"];
const TAKE_KEYS = [...OFFER_KEYS, "terms_hash"];
const CANCEL_KEYS = ["take_id"];

const reply = (status, body) => ({ status, body });
const refuse = (status, code, error) => reply(status, { ok: false, code, error });

/** The body's keys are a subset of `allowed` with `required` present; plain values only. */
function strictBody(body, allowed, required) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) return "the request is not a JSON object";
  for (const k of Object.keys(body)) if (!allowed.includes(k)) return `unknown field: ${k.slice(0, 40)}`;
  for (const k of required) if (!Object.prototype.hasOwnProperty.call(body, k)) return `missing field: ${k}`;
  return null;
}

/**
 * @param {{ program: object, swapSet: object, book: object|null, readTip: () => Promise<number>, isReadOnly?: () => boolean, eligible?: boolean, deps?: object }} o
 *   deps (tests): takerWebSocket, takerFetchInfo, takerCallbacks (replaces the program's own), takerSealer, takerLimits, now (ms)
 */
function createTakerV2Service(o) {
  const program = o.program;
  const swapSet = o.swapSet;
  const deps = o.deps || {};
  const nowMs = typeof deps.now === "function" ? deps.now : () => Date.now();
  const isReadOnly = typeof o.isReadOnly === "function" ? o.isReadOnly : () => false;
  const programCb = createTakerV2Program({ swapSet, readTip: o.readTip, now: nowMs });
  const eligible = o.eligible !== false;
  let live = null; // { mgr, pool, relaysKey }
  let storeBox = null; // { store } while the vault is open (no network)

  const settings = () => {
    try {
      return typeof swapSet.programSettings === "function" ? swapSet.programSettings() : null;
    } catch {
      return null;
    }
  };
  const relaysOf = (ps) => {
    const set = ps && ps.board && Array.isArray(ps.board.relays)
      ? [...new Set(ps.board.relays.filter((u) => typeof u === "string" && u.startsWith("wss://")))]
      : [];
    return set.length ? set : offerpost.RELAYS.slice();
  };
  const sealer = () => {
    if (deps.takerSealer) return deps.takerSealer;
    try {
      const r = program.vault.ready();
      if (!r || r.ok !== true || typeof program.vault.boardSealer !== "function") return null;
      return program.vault.boardSealer(TAKER_RUN_ID);
    } catch {
      return null;
    }
  };
  /** This program's own maker key(s): an offer of its own engine is never taken. Throws when the key cannot be read. The review and the take use this. */
  const ownMakerKeys = () => {
    if (!program.vault || typeof program.vault.makerSecrets !== "function") return [];
    const sec = program.vault.makerSecrets();
    try {
      return [N.getPublicKey(sec.nostr)];
    } finally {
      for (const v of Object.values(sec || {})) if (Buffer.isBuffer(v)) v.fill(0);
    }
  };
  /**
   * The same for the board's Take mark (verdict), which runs for every row on every refresh: the v0.8.0 audit's nit, each row derived all five
   * maker secrets. The public key (never a secret) is kept for the installation's key check while the key store stays open: a lock drops it and
   * the next open derives it again, another installation (a restore: a new key check) derives its own. The review still derives it fresh.
   */
  let ownKeyCache = null; // { check, keys }
  const boardOwnMakerKeys = () => {
    if (!program.vault || typeof program.vault.makerSecrets !== "function") return [];
    if (typeof program.vault.ready !== "function" || typeof program.vault.keyCheck !== "function") return ownMakerKeys();
    const r = program.vault.ready();
    if (!r || r.ok !== true) {
      ownKeyCache = null;
      throw new Error("the key store is not open");
    }
    const check = program.vault.keyCheck();
    if (typeof check !== "string" || !check) return ownMakerKeys();
    if (ownKeyCache && ownKeyCache.check === check) return ownKeyCache.keys.slice();
    const keys = ownMakerKeys();
    ownKeyCache = { check, keys: keys.slice() };
    return keys;
  };

  function stopLive() {
    if (!live) return;
    try {
      live.mgr.stop();
    } catch {
      /* stopping */
    }
    try {
      live.pool.stop();
    } catch {
      /* stopping */
    }
    live = null;
  }

  /** The take records (no network), while the vault is open; null otherwise. */
  function storeOf() {
    const s = sealer();
    if (!s) {
      stopLive();
      storeBox = null;
      return null;
    }
    if (!storeBox) storeBox = { store: new TakerV2Store({ dir: path.join(program.dataDir, "taker-v2"), sealer: s, now: () => Math.floor(nowMs() / 1000) }) };
    return storeBox.store;
  }
  const hasLiveTake = (store) => {
    try {
      return store.list().some((v) => v.end === null);
    } catch {
      return false;
    }
  };

  /**
   * The manager, or null. Running only while the vault is open; restarted when the relays change. Made when `create` (the page asks) or when a record
   * is live (a restart resumes it); never when not eligible.
   */
  function ensure({ create = false } = {}) {
    if (!eligible) return null;
    const store = storeOf();
    if (!store) return null;
    const ps = settings();
    // settings that cannot be read now never move a running take to other relays
    if (live && !ps) return live.mgr;
    const relays = relaysOf(ps);
    const key = JSON.stringify(relays);
    if (live && live.relaysKey === key) return live.mgr;
    if (!live && !create && !hasLiveTake(store)) return null;
    stopLive();
    const pool = new RelayPool({ urls: relays, ...(deps.takerWebSocket ? { WebSocket: deps.takerWebSocket, fetchInfo: deps.takerFetchInfo || null } : {}) });
    pool.on("error", () => {});
    // tests may replace some callbacks: an object, or a function of the program's own callbacks
    const over = typeof deps.takerCallbacks === "function" ? deps.takerCallbacks(programCb) : deps.takerCallbacks;
    const cb = { ...programCb, ...(over || {}) };
    const mgr = new TakerV2Manager({
      store,
      pool,
      callbacks: {
        ...cb,
        onChange: () => {
          try {
            swapSet.emitStake();
          } catch {
            /* the timer emits it */
          }
        },
      },
      now: () => Math.floor(nowMs() / 1000),
      ownMakerKeys,
      relays,
      ...(deps.takerLimits ? { limits: deps.takerLimits } : {}),
    });
    pool.start();
    mgr.start();
    live = { mgr, pool, relaysKey: key };
    return mgr;
  }

  /** The order book's own copy of the offer the page names, or a refusal. */
  function offerOf(body, { allowLatest = false } = {}) {
    if (typeof body.maker !== "string" || !HEX64_RE.test(body.maker)) return { r: refuse(400, "BAD_INPUT", "maker must be 64 lower-case hex") };
    if (typeof body.d !== "string" || !HEX32_RE.test(body.d)) return { r: refuse(400, "BAD_INPUT", "d must be 32 lower-case hex") };
    if (typeof body.event_id !== "string" || !HEX64_RE.test(body.event_id)) return { r: refuse(400, "BAD_INPUT", "event_id must be 64 lower-case hex") };
    if (body.fill_noid_micro !== undefined && body.fill_noid_micro !== null && !(typeof body.fill_noid_micro === "string" && DEC_RE.test(body.fill_noid_micro))) {
      return { r: refuse(400, "BAD_INPUT", "fill_noid_micro must be a whole number of micro-NOID, or null for the whole offer") };
    }
    let ev = o.book && typeof o.book.getOrderEvent === "function" ? o.book.getOrderEvent(body.maker, body.d, body.event_id) : null;
    if (!ev && allowLatest && o.book && typeof o.book.getOpenOrderEvent === "function") {
      ev = o.book.getOpenOrderEvent(body.maker, body.d);
    }
    if (!ev) return { r: refuse(404, "OFFER_GONE", "this offer is no longer open on the board: refresh the list") };
    return { ev };
  }

  /** The person's inputs and the bind options, from the program's settings only. */
  function inputsOf(ev, body) {
    const ps = settings();
    if (!ps) return { r: refuse(409, "NO_SETTINGS", "the program settings cannot be read: fix them first") };
    if (!ps.bob_noid || !ps.eth_payout) return { r: refuse(409, "NO_ADDRESSES", "set your NOID address and your Ethereum refund address in Settings first") };
    const read = TT.readOffer(ev, { now: Math.floor(nowMs() / 1000) });
    if (!read.ok) return { r: refuse(409, read.code, read.why) };
    const profile = read.spec && read.spec.netSpec ? read.spec.netSpec.profile : null;
    const ethCfg = profile && ps.eth && ps.eth[profile] ? ps.eth[profile] : null;
    const TESTNET_PROFILES = new Set(["sepolia", "base-sepolia", "optimism-sepolia", "arbitrum-sepolia", "polygon-amoy", "bsc-testnet"]);
    if (read.spec.netSpec.isMainnet === true && typeof ps.eth_payout_profile === "string" && TESTNET_PROFILES.has(ps.eth_payout_profile)) {
      return {
        r: refuse(
          409,
          "TESTNET_PAYOUT_ON_MAINNET",
          `Your saved Ethereum refund address was set for a test network (${ps.eth_payout_profile}). Update it in Settings to your mainnet wallet before taking a mainnet offer.`,
        ),
      };
    }
    // real money: two Ethereum nodes from two operators, checked here, before the take, never later as a bare prepare_failed
    if (read.spec.netSpec.isMainnet === true && !(ethCfg && ethCfg.rpc && ethCfg.rpc2)) {
      const where = read.spec.netSpec.label || "this network";
      return {
        r: refuse(
          409,
          "NEEDS_TWO_ETH_NODES",
          `A swap on ${where} checks every step against two RPC nodes run by two different operators. Add a second RPC node for ${where} in Settings, then review this offer again.`,
        ),
      };
    }
    const input = { fill_noid_micro: body.fill_noid_micro === undefined ? null : body.fill_noid_micro, bob_noid: ps.bob_noid, eth_payout: ps.eth_payout, noid_payout: ps.noid_payout || null };
    const opts = { noidMode: ps.noid_mode === "remote" ? "remote" : "local", singleNodeOk: !(ethCfg && ethCfg.rpc2) };
    return { input, opts };
  }

  /**
   * Whether the board shows Take on a row: the offer as the book holds it reads as a takeable engine offer (TT.readOffer: format, side, chain,
   * time left, the production gate) and is not this program's own. { ok, code }; null when this program does not take offers at all.
   */
  function verdict(maker, d, eventId) {
    if (!eligible) return null;
    const ev = o.book && typeof o.book.getOrderEvent === "function" ? o.book.getOrderEvent(maker, d, eventId) : null;
    if (!ev) return { ok: false, code: "OFFER_GONE" };
    const read = TT.readOffer(ev, { now: Math.floor(nowMs() / 1000) });
    if (!read.ok) return { ok: false, code: read.code };
    try {
      if (boardOwnMakerKeys().includes(ev.pubkey)) return { ok: false, code: "OWN_OFFER" };
    } catch {
      /* the key store is locked: the review checks it again */
    }
    return { ok: true, code: null };
  }

  function pauseRefusal() {
    if (isReadOnly()) return refuse(403, "READ_ONLY", "the actions mode is off (read-only)");
    const n = newSwapNotice.read(program);
    if (n && n.unsafe) return refuse(403, "NEW_SWAP_PAUSED", n.why || "New swaps are paused in this version by a signed security notice.");
    return null;
  }

  async function handlePost(p, body) {
    if (p === "/api/orderbook/v2/review" || p === "/api/orderbook/v2/take") {
      const take = p === "/api/orderbook/v2/take";
      const bad = strictBody(body, take ? TAKE_KEYS : OFFER_KEYS, take ? ["maker", "d", "event_id", "terms_hash"] : ["maker", "d", "event_id"]);
      if (bad) return refuse(400, "BAD_INPUT", bad);
      const paused = pauseRefusal();
      if (paused) return paused;
      const mgr = ensure({ create: true });
      if (!mgr) return refuse(409, "VAULT_LOCKED", "open the program's key store first");
      const of = offerOf(body, { allowLatest: !take });
      if (of.r) return of.r;
      const io = inputsOf(of.ev, body);
      if (io.r) return io.r;
      let out;
      try {
        out = take ? mgr.take(of.ev, io.input, { ...io.opts, termsHash: body.terms_hash }) : mgr.review(of.ev, io.input, io.opts);
      } catch {
        return refuse(503, "CHECK_FAILED", "this program cannot check now whether the offer is its own: try again");
      }
      if (!out.ok) return refuse(409, out.code, out.why);
      if (take) return reply(200, { ok: true, take: out.take });
      return reply(200, { ok: true, event_id: of.ev.id, terms_hash: out.hash, terms: out.terms, range: out.range });
    }
    if (p === "/api/orderbook/v2/cancel") {
      const bad = strictBody(body, CANCEL_KEYS, CANCEL_KEYS);
      if (bad) return refuse(400, "BAD_INPUT", bad);
      if (typeof body.take_id !== "string" || !HEX64_RE.test(body.take_id)) return refuse(400, "BAD_INPUT", "take_id must be 64 lower-case hex");
      if (isReadOnly()) return refuse(403, "READ_ONLY", "the actions mode is off (read-only)");
      const mgr = ensure({ create: false });
      if (!mgr) return refuse(409, "VAULT_LOCKED", "open the program's key store first");
      const r = await mgr.cancel(body.take_id);
      if (!r.ok) return refuse(404, r.code, "no such take in progress");
      return reply(200, { ok: true, take: r.take });
    }
    return refuse(404, "NOT_FOUND", "not found");
  }

  function handleGet(p) {
    if (p !== "/api/orderbook/v2/takes") return refuse(404, "NOT_FOUND", "not found");
    const mgr = ensure({ create: false });
    if (mgr) return reply(200, { ok: true, running: true, takes: mgr.list() });
    const store = eligible ? storeOf() : null;
    let takes = [];
    try {
      takes = store ? store.list() : [];
    } catch {
      takes = [];
    }
    return reply(200, { ok: true, running: false, takes });
  }

  /** The at-stake entries of the live takes that have a swap folder (see the header). Never throws. */
  function atStake() {
    const out = [];
    let views = [];
    try {
      // the records are read without the relays (a restart counts its take at once, before any tick)
      const store = live ? null : eligible ? storeOf() : null;
      views = live ? live.mgr.list() : store ? store.list() : [];
    } catch {
      return [];
    }
    for (const v of views) {
      if (!v || v.end !== null || typeof v.run_id !== "string") continue;
      const swap = swapSet.get(v.run_id);
      let swapActive = false;
      let s = null;
      let fAsset = null;
      let fDec = null;
      try {
        const f = swap ? swapSet.facts(swap) : null;
        swapActive = !!(f && f.active === true);
        s = f ? f.settings : null;
        fAsset = f ? f.asset : null;
        fDec = f && Number.isInteger(f.token_decimals) ? f.token_decimals : null;
      } catch {
        swapActive = false;
      }
      const asset = v.asset || fAsset;
      const erc20 = !!(s && s.eth_token_amount !== undefined && s.eth_token_amount !== null);
      out.push({
        swap_id: `${v.run_id}:take`,
        profile: v.profile || (s ? s.profile : null),
        role: "bob",
        asset: asset || null,
        phase: `take_${v.phase}`,
        active: !swapActive,
        in_contract: false,
        keep_awake: true,
        coins: erc20
          ? { noid_micronoid: null, eth_wei: null, asset, token_decimals: fDec, token_amount: s.eth_token_amount }
          : { noid_micronoid: null, eth_wei: s ? s.amount_wei : null, asset },
        until_unix: Number.isSafeInteger(v.valid_until_ts) ? v.valid_until_ts : null,
        until_text: null,
        needs_you: false,
      });
    }
    return out;
  }

  /** Is a take still running on this run folder (its own steps must not be started from the page meanwhile)? */
  function takeHolds(runId) {
    if (!programCb.isTakeRun(runId)) return false;
    const store = live ? null : storeOf();
    try {
      const views = live ? live.mgr.list() : store ? store.list() : null;
      // with the vault locked the records cannot be read: a take's folder stays held
      return views === null ? true : views.some((v) => v.end === null && v.run_id === runId);
    } catch {
      return true;
    }
  }

  return {
    POST_PATHS,
    ensure,
    step() {
      const mgr = ensure({ create: false });
      if (mgr) mgr.step();
    },
    stop() {
      stopLive();
      storeBox = null;
    },
    handlePost,
    handleGet,
    verdict,
    atStake,
    takeHolds,
    manager: () => (live ? live.mgr : null),
  };
}

module.exports = { createTakerV2Service, TAKER_RUN_ID, POST_PATHS };
