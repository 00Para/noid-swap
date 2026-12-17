"use strict";
/*
 * Multi-Chain Mainnet-Safe Orderbook Handover Manager (Track 3B).
 *
 * Pure Node.js + existing `ui/app/lib/` modules (zero Electron imports, zero external deps).
 * Orchestrates NIP-59 giftwrapped Handover sessions for BOTH Maker (Bob) and Taker (Alice)
 * across BOTH EVM (`no1d-swap-v1`, 65B EIP-191) and Solana (`no1d-swap-sol-v1`, 64B Ed25519).
 *
 * Security invariants:
 *  - Zero SSRF: RelayPool dials ONLY fixed `orderbook.RELAYS`. Any relay URLs on untrusted
 *    order payloads are strictly ignored.
 *  - Zero plaintext secrets: Messaging keys (`hsec` / `takeKey`) live ONLY in vault-sealed
 *    `board-keys.json` via `KeyStore({ sealer })`. A sealer is REQUIRED (fail closed).
 *    Secret Buffers are zeroed in `finally` immediately after wrap/unwrap.
 *  - Atomic persistence + rollback: `handover-ROLE.json` is written atomically via
 *    `handoverfile.js`; if persistence throws, machine + session state roll back before
 *    any message is sent or side effect fires.
 *  - Bait-and-switch defense: Taker requires verified `expectedBob` (from `no1dinv1:` invite
 *    or explicit verified terms) enforced by `Handover` on `bob_addresses`.
 *  - Amendment E: Alice prepares & sends at most ONE bundle; Bob writes the received bundle
 *    ONCE using `{ flag: "wx", mode: 0o600 }` and refuses equivocating bundles.
 *  - Amendment F: Cancel / timeout / violation stops ONLY the handover and revokes ONLY
 *    unstarted spends (`fund_noid` / `lock_*`), returning `endsSwap: false, keepWatching: true,
 *    keepRecovery: true`. It NEVER stops watch, claim, refund, recovery, or sweeps.
 *  - Take-spam DoS defense: Maker enforces a bounded per-offer lease (`LEASE_MS = 10 min`),
 *    declines concurrent takes with `decline("busy")`, NEVER delists the public offer on a
 *    bare `take`, and auto-releases the lease if the taker cancels or times out before `checked`.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const { KINDS, isHex64, tagsNamed } = require("./note");
const { RelayPool } = require("./relay");
const giftwrap = require("./giftwrap");
const { Handover, parseMessage, signingText, DEFAULT_LIMITS, SIG_RE, SOL_SIG_RE, solAddressProblem, MAX_BUNDLE_CHARS } = require("./handover");
const { KeyStore } = require("./keys");
const { readHandover, writeHandover } = require("./handoverfile");
const orderbook = require("../orderbook");
const invitation = require("../invitation");
const solInv = require("../sol-invitation");
const btcInv = require("../btc-invitation");
const { ethAddressProblem, noidAddressProblem, toChecksum } = require("../walletrun");
const { keccak256Hex } = require("../keccak");
const { secp256k1 } = require("../../vendor");

const LEASE_MS = 10 * 60 * 1000;
const BACKDATE_S = 6 * 3600;
const OUTBOX_RETRY_S = 20;
const OUTBOX_MAX_TRIES = 30;
const MAX_SEEN_WRAPS = 5000;
const MAX_INBOX = 64;
const MAX_SESSIONS = 128;
const DEFAULT_HC_LEAD_MAX = 80;
const DEFAULT_HC_BEHIND = 5;
const CHECK_LINE_LEN = 16;
const BOARD_DIR = "board";

const HANDOVER_RELAYS = Object.freeze([...orderbook.RELAYS]);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
// RFC 8032 Ed25519 subgroup order L = 2^252 + 27742317777372353535851937790883648493.
const ED25519_L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;

function isCanonicalEd25519Sig64(sig64) {
  if (!(sig64 instanceof Uint8Array) || sig64.length !== 64) return false;
  let s = 0n;
  for (let i = 63; i >= 32; i--) {
    s = (s << 8n) | BigInt(sig64[i]);
  }
  return s < ED25519_L;
}

const sha256 = (x) => crypto.createHash("sha256").update(x).digest("hex");
const lc = (s) => String(s === null || s === undefined ? "" : s).toLowerCase();

function isValidXOnlyPubkey(hex) {
  if (!isHex64(hex)) return false;
  return btcInv.validateCompressedPubkey("02" + hex, { requireCanonicalLowerHex: true }).ok === true;
}

/** Normalize a chain identifier (`"eth"`, `"base"`, `"evm"`, `"sol"`, `"solana"`, etc.) to `"evm"` or `"sol"`. */
function resolveChainFamily(input) {
  if (input === "sol" || input === "solana") return "sol";
  if (input === "evm" || input === "eth" || input === "base" || input === "optimism" || input === "arbitrum" || input === "polygon" || input === "bsc") {
    return "evm";
  }
  throw new Error(`unsupported handover chain family: ${String(input)}`);
}

/** Offline EIP-191 personal_sign verifier using vendored `@noble/curves/secp256k1` + `./keccak.js` (strict low-s). */
function verifyEvmSignature(text, sigHex, expectedAddress) {
  if (typeof text !== "string" || typeof sigHex !== "string" || !SIG_RE.test(sigHex)) return false;
  if (ethAddressProblem(expectedAddress) || /^0x0{40}$/i.test(expectedAddress)) return false;
  try {
    const msgBuf = Buffer.from(text, "utf8");
    const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, "utf8");
    const digest = Buffer.from(keccak256Hex(Buffer.concat([prefix, msgBuf])).slice(2), "hex");
    const sigBuf = Buffer.from(sigHex.slice(2), "hex");
    const r = BigInt("0x" + sigBuf.subarray(0, 32).toString("hex"));
    const s = BigInt("0x" + sigBuf.subarray(32, 64).toString("hex"));
    let v = sigBuf[64];
    if (v === 27 || v === 28) v -= 27;
    if (v !== 0 && v !== 1) return false;
    const sigObj = new secp256k1.Signature(r, s);
    if (sigObj.hasHighS()) return false;
    const pubUncompressed = sigObj.addRecoveryBit(v).recoverPublicKey(digest).toRawBytes(false);
    const recovered = "0x" + keccak256Hex(Buffer.from(pubUncompressed.subarray(1))).slice(26);
    return recovered.toLowerCase() === expectedAddress.toLowerCase();
  } catch {
    return false;
  }
}

/** Offline Solana Ed25519 signature verifier using Node.js native `crypto.verify` (zero external deps, strict RFC 8032 S < L). */
function verifySolanaSignature(text, sigHex, expectedAddress) {
  if (typeof text !== "string" || typeof sigHex !== "string" || !SOL_SIG_RE.test(sigHex)) return false;
  if (solAddressProblem(expectedAddress)) return false;
  try {
    const sigBuf = Buffer.from(sigHex.slice(2), "hex");
    if (!isCanonicalEd25519Sig64(sigBuf)) return false;
    const rawPub = solInv.decodePubkey(expectedAddress);
    const keyObj = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(text, "utf8"), keyObj, sigBuf) === true;
  } catch {
    return false;
  }
}

/** Chain-family-dispatched offline signature verifier. */
function verifyHandoverSignature(chainFamily, text, sigHex, expectedAddress) {
  if (chainFamily === "sol") return verifySolanaSignature(text, sigHex, expectedAddress);
  if (chainFamily === "evm") return verifyEvmSignature(text, sigHex, expectedAddress);
  return false;
}

/** Maps machine stop reason text to a fixed enum code (never leaks free text). */
function stopReasonCode(text) {
  const t = String(text || "");
  if (/declined/.test(t)) return "declined";
  if (/cancelled here/.test(t)) return "cancelled_here";
  if (/other side cancelled/.test(t)) return "cancelled_by_peer";
  if (/time limit|lease/.test(t)) return "time_limit";
  if (/signature/.test(t)) return "bad_signature";
  if (/refused/.test(t)) return "refused";
  if (/h_create/.test(t)) return "h_create_range";
  if (/digest/.test(t)) return "digest_mismatch";
  if (/bundle/.test(t)) return "bad_bundle";
  if (/helper/.test(t)) return "helper_failed";
  if (/address|expectedBob/.test(t)) return "bad_addresses";
  if (/two different|not expected|wrong state|not valid|too many/.test(t)) return "bad_message";
  return "other";
}

function assertValidSealer(sealer) {
  if (!sealer || typeof sealer !== "object" || typeof sealer.seal !== "function" || typeof sealer.open !== "function") {
    throw new Error("OrderbookHandoverManager requires a vault sealer ({ seal, open }) for board-keys.json");
  }
}

function assertValidDir(dir) {
  if (typeof dir !== "string" || !dir || dir.includes("\0")) {
    throw new Error("a valid run directory path is required");
  }
}

/** Extract & verify `{ bob_noid, bob_sender }` from a `no1dinv1:` invite code for the given chainFamily. */
function expectedBobFromInvite(inviteCode, chainFamily, opts = {}) {
  if (typeof inviteCode !== "string" || !inviteCode.trim().startsWith("no1dinv1:")) {
    throw new Error("invite must be a canonical no1dinv1: invitation code");
  }
  if (chainFamily === "sol") {
    const dec = solInv.decodeSolInvite(inviteCode, opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : undefined);
    if (!dec.ok) throw new Error(`invalid Solana invitation: ${dec.why}`);
    return {
      bob_noid: dec.invite.bob_noid,
      bob_sender: dec.invite.bob_sol,
      terms: { program: dec.invite.program, ...(dec.invite.mint ? { mint: dec.invite.mint } : {}) },
    };
  }
  const dec = invitation.parseCode(inviteCode);
  if (!dec.ok) throw new Error(`invalid EVM invitation: ${dec.why}`);
  const f = dec.fields;
  if (noidAddressProblem(f.bob_noid) || ethAddressProblem(f.bob_eth)) {
    throw new Error("EVM invitation has invalid Bob addresses");
  }
  return {
    bob_noid: f.bob_noid,
    bob_sender: f.bob_eth,
    terms: { htlc: f.contract },
  };
}

function sameExpectedBob(a, b, chainFamily) {
  if (!a || !b) return false;
  if (a.bob_noid !== b.bob_noid) return false;
  if (chainFamily === "sol") return a.bob_sender === b.bob_sender;
  const ca = toChecksum(a.bob_sender);
  const cb = toChecksum(b.bob_sender);
  return ca !== null && cb !== null && ca === cb;
}

/** Default atomic write-once bundle writer (Amendment E / H: flag `wx`, mode `0600`). */
function defaultWriteBundleOnce(dir, takeKey, bundleJson) {
  if (typeof bundleJson !== "string" || bundleJson.length < 2 || bundleJson.length > MAX_BUNDLE_CHARS) {
    throw new Error("invalid bundle size");
  }
  const boardDir = path.join(dir, BOARD_DIR);
  fs.mkdirSync(boardDir, { recursive: true, mode: 0o700 });
  const dirSt = fs.lstatSync(boardDir);
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
    const err = new Error("refusing symbolic link or non-directory board folder");
    err.code = "ELOOP";
    throw err;
  }
  const suffix = isHex64(takeKey) ? takeKey.slice(0, 16) : "in";
  const filePath = path.join(boardDir, `bundle-${suffix}.json`);
  try {
    fs.writeFileSync(filePath, bundleJson, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (!e || e.code !== "EEXIST") throw e;
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      const err = new Error("refusing symbolic link or non-regular file at bundle path");
      err.code = "ELOOP";
      throw err;
    }
    if (st.size > MAX_BUNDLE_CHARS * 4) {
      const err = new Error("existing bundle file exceeds maximum allowed size");
      err.code = "EFBIG";
      throw err;
    }
    const existing = fs.readFileSync(filePath, "utf8");
    if (existing !== bundleJson) {
      const err = new Error("bundle file already exists with different content (Amendment E)");
      err.code = "EEXIST";
      throw err;
    }
  }
  return filePath;
}

class OrderbookHandoverManager {
  /**
   * @param {object} opts
   * @param {{ seal: Function, open: Function }} opts.sealer REQUIRED vault sealer for `board-keys.json`
   * @param {Function} [opts.WebSocket] WebSocket implementation (for real or fake relays)
   * @param {Function|null} [opts.fetchInfo] NIP-11 fetcher (default `null` for fast deterministic relay opens)
   * @param {() => number} [opts.now] clock in ms (default `Date.now`)
   * @param {(chainFamily:string, text:string, sig:string, bobSender:string) => boolean|Promise<boolean>} [opts.verifySignature]
   * @param {object} [opts.callbacks] default maker/taker callbacks
   * @param {Function} [opts.writeHandover] injectable atomic handover persistence (default `handoverfile.writeHandover`)
   * @param {Function} [opts.readHandover] injectable handover reader (default `handoverfile.readHandover`)
   * @param {number} [opts.leaseMs] maker lease duration in ms (default `LEASE_MS = 10 * 60 * 1000`)
   * @param {object} [opts.poolOpts] extra safe `RelayPool` timing options (backoff, publishTimeoutMs; NEVER overrides `urls`)
   */
  constructor(opts = {}) {
    if (!opts || typeof opts !== "object") throw new Error("options object is required");
    assertValidSealer(opts.sealer);
    this.sealer = opts.sealer;
    this.WS = opts.WebSocket;
    this.fetchInfo = opts.fetchInfo === undefined ? null : opts.fetchInfo;
    this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.verifySignature = typeof opts.verifySignature === "function" ? opts.verifySignature : verifyHandoverSignature;
    this.defaultCallbacks = opts.callbacks && typeof opts.callbacks === "object" ? opts.callbacks : {};
    this.writeHandoverFn = typeof opts.writeHandover === "function" ? opts.writeHandover : writeHandover;
    this.readHandoverFn = typeof opts.readHandover === "function" ? opts.readHandover : readHandover;
    const leaseMs = opts.leaseMs === undefined ? LEASE_MS : opts.leaseMs;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 60 * 60 * 1000) {
      throw new Error("leaseMs must be an integer between 1000 and 3600000");
    }
    this.leaseMs = leaseMs;
    this.poolOpts = opts.poolOpts && typeof opts.poolOpts === "object" ? opts.poolOpts : {};

    this.pool = null;
    this.started = false;
    this.makers = new Map(); // offerId -> maker entry
    this.takers = new Map(); // takePub -> taker entry
    this.byPub = new Map(); // ourPub -> maker or taker entry
  }

  nowS() {
    return Math.floor(this.now() / 1000);
  }

  /** Always uses ONLY fixed `orderbook.RELAYS` — zero SSRF from untrusted offers. */
  ensurePool() {
    if (this.pool) return this.pool;
    const safeOpts = {};
    if (this.poolOpts.backoff) safeOpts.backoff = this.poolOpts.backoff;
    if (Number.isSafeInteger(this.poolOpts.publishTimeoutMs)) safeOpts.publishTimeoutMs = this.poolOpts.publishTimeoutMs;
    if (Number.isSafeInteger(this.poolOpts.connectTimeoutMs)) safeOpts.connectTimeoutMs = this.poolOpts.connectTimeoutMs;
    const pool = new RelayPool({
      ...safeOpts,
      urls: [...HANDOVER_RELAYS],
      WebSocket: this.WS,
      fetchInfo: this.fetchInfo,
    });
    pool.on("error", () => {});
    pool.on("event", (ev) => this.onWrap(ev));
    pool.start();
    this.pool = pool;
    this.started = true;
    return pool;
  }

  start() {
    this.ensurePool();
    return this;
  }

  ready(n = 1, timeoutMs = 5000) {
    return this.ensurePool().ready(n, timeoutMs);
  }

  stop() {
    this.started = false;
    for (const entry of [...this.makers.values(), ...this.takers.values()]) {
      if (entry.sub) {
        try {
          entry.sub.close();
        } catch {
          /* closing */
        }
        entry.sub = null;
      }
    }
    if (this.pool) {
      try {
        this.pool.stop();
      } catch {
        /* closing */
      }
      this.pool = null;
    }
  }

  isEntryTerminal(entry) {
    if (!entry) return true;
    return Boolean(
      entry.unregistered ||
      (entry.machine && entry.machine.stopped) ||
      (entry.state && entry.state.finished)
    );
  }

  closeEntrySub(entry) {
    if (!entry || !entry.sub) return;
    try {
      entry.sub.close();
    } catch {
      /* closing */
    }
    entry.sub = null;
  }

  evictTakerEntry(entry) {
    if (!entry) return;
    entry.unregistered = true;
    entry.inbox = [];
    this.closeEntrySub(entry);
    this.takers.delete(entry.takeId);
    this.byPub.delete(entry.ourPub);
  }

  pruneOldestTerminalTaker() {
    for (const t of this.takers.values()) {
      if (this.isEntryTerminal(t)) {
        this.evictTakerEntry(t);
        return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ Maker API

  /**
   * Register a maker's open offer for encrypted NIP-59 handover over fixed `orderbook.RELAYS`.
   * Creates (or reuses) a vault-sealed `hsec` in `board-keys.json` and returns `{ hpub, offerId, d }`.
   */
  registerOfferHandover(spec) {
    if (!spec || typeof spec !== "object") throw new Error("maker handover spec is required");
    while (this.makers.size + this.takers.size >= MAX_SESSIONS) {
      if (!this.pruneOldestTerminalTaker()) break;
    }
    if (this.makers.size + this.takers.size >= MAX_SESSIONS) throw new Error("handover session capacity reached");
    if (!isHex64(spec.offerId)) throw new Error("offerId must be 64 lower-case hex");
    if (typeof spec.d !== "string" || !/^[0-9a-f]{32}$/.test(spec.d)) throw new Error("d must be 32 lower-case hex");
    if (this.makers.has(spec.offerId)) throw new Error("offer handover is already registered");
    assertValidDir(spec.dir);

    const chainFamily = resolveChainFamily(spec.chainFamily || spec.chain);
    if (noidAddressProblem(spec.bobNoid)) throw new Error("invalid bobNoid");
    const senderProb = chainFamily === "sol" ? solAddressProblem(spec.bobSender) : ethAddressProblem(spec.bobSender);
    if (senderProb) throw new Error(`invalid bobSender: ${senderProb}`);

    const hcLeadMax = spec.hcLeadMax === undefined ? DEFAULT_HC_LEAD_MAX : spec.hcLeadMax;
    const hcBehind = spec.hcBehind === undefined ? DEFAULT_HC_BEHIND : spec.hcBehind;
    const leaseMs = spec.leaseMs === undefined ? this.leaseMs : spec.leaseMs;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 60 * 60 * 1000) {
      throw new Error("leaseMs must be an integer between 1000 and 3600000");
    }

    const keys = new KeyStore(spec.dir, { sealer: this.sealer });
    let hpub;
    if (spec.hpub !== undefined && spec.hpub !== null) {
      if (!isValidXOnlyPubkey(spec.hpub) || !keys.has(spec.hpub)) {
        throw new Error("specified hpub is invalid or not present in sealed board-keys.json");
      }
      hpub = spec.hpub;
    } else {
      const created = keys.newKey();
      hpub = created.pub;
      if (Buffer.isBuffer(created.secret)) created.secret.fill(0);
    }

    const terms = spec.terms && typeof spec.terms === "object" ? { ...spec.terms } : {};
    const termsKey = typeof spec.termsKey === "string" && spec.termsKey ? spec.termsKey : sha256(JSON.stringify({ offerId: spec.offerId, d: spec.d, chainFamily, bobNoid: spec.bobNoid, bobSender: spec.bobSender, terms }));
    const offerObj = { id: spec.offerId, pubkey: hpub, termsKey, terms };
    const callbacks = { ...this.defaultCallbacks, ...(spec.callbacks || {}) };

    const entry = {
      kind: "maker",
      role: "bob",
      offerId: spec.offerId,
      d: spec.d,
      dir: spec.dir,
      chainFamily,
      bobNoid: spec.bobNoid,
      bobSender: spec.bobSender,
      hcLeadMax,
      hcBehind,
      limits: spec.limits || undefined,
      leaseMs,
      keys,
      ourPub: hpub,
      offer: offerObj,
      offerCtx: Object.freeze({
        offerId: spec.offerId,
        d: spec.d,
        dir: spec.dir,
        chainFamily,
        hpub,
        bobNoid: spec.bobNoid,
        bobSender: spec.bobSender,
        terms,
      }),
      callbacks,
      machine: null,
      state: null,
      vcache: new Map(),
      inbox: [],
      inboxBusy: false,
      seenWraps: new Set(),
      attemptGen: 1,
      sub: null,
      unregistered: false,
      lastError: null,
    };

    this.initMakerAttempt(entry, { freshStart: true });
    this.persistEntry(entry);

    const pool = this.ensurePool();
    entry.sub = pool.subscribe([{ kinds: [KINDS.WRAP], "#p": [hpub], since: Math.max(0, this.nowS() - BACKDATE_S - 3600) }]);
    this.makers.set(spec.offerId, entry);
    this.byPub.set(hpub, entry);

    return { hpub, offerId: spec.offerId, d: spec.d, chainFamily };
  }

  initMakerAttempt(entry, { freshStart = false } = {}) {
    const machine = new Handover({
      role: "bob",
      maker: true,
      chainFamily: entry.chainFamily,
      offer: entry.offer,
      ourKey: entry.ourPub,
      verify: () => false,
      own: { bobNoid: entry.bobNoid },
      hcLeadMax: entry.hcLeadMax,
      hcBehind: entry.hcBehind,
      ...(entry.limits ? { limits: entry.limits } : {}),
    });
    const at = this.nowS();
    machine.fact("nothing_funded", true, at);
    machine.start(at);
    entry.machine = machine;
    entry.state = {
      v: 1,
      role: "bob",
      maker: true,
      chain_family: entry.chainFamily,
      offer_id: entry.offerId,
      d: entry.d,
      our_pub: entry.ourPub,
      peer_key: null,
      lease: null,
      last_release: entry.state ? entry.state.last_release || null : null,
      bundle_path: null,
      bundle_written_for: null,
      check: null,
      join_matched: null,
      outbox: freshStart || !entry.state ? [] : entry.state.outbox.filter((o) => !o.published),
      stopped: null,
      finished: false,
      nothing_funded: true,
      readiness: { depositCovered: false, approvalInForce: false },
      machine: machine.snapshot(),
      updated_at: at,
    };
  }

  /**
   * Unregister a maker's offer handover subscription.
   * Amendment F: NEVER stops watch, claim, refund, recovery, or sweeps; only unsubscribes
   * and revokes unstarted spends if an unstarted handover was in progress.
   */
  unregisterOfferHandover(offerId, { code = "user" } = {}) {
    const entry = this.makers.get(offerId);
    if (!entry) return false;
    entry.unregistered = true;
    entry.attemptGen++;
    if (entry.sub) {
      try {
        entry.sub.close();
      } catch {
        /* closing */
      }
      entry.sub = null;
    }
    if (
      entry.machine &&
      !entry.machine.stopped &&
      !entry.state.finished &&
      entry.machine.phase !== "open" &&
      !(entry.state.lease && entry.state.lease.committed === true)
    ) {
      this.guarded(entry, () => {
        const out = entry.machine.cancel(code, this.nowS());
        this.applyMachineOut(entry, out);
      });
    }
    this.makers.delete(offerId);
    this.byPub.delete(entry.ourPub);
    return true;
  }

  /** Update maker readiness facts (`depositCovered`, `approvalInForce`). Triggers `checked` signing only when both are true. */
  setMakerReadiness(offerId, { depositCovered, approvalInForce } = {}) {
    const entry = this.makers.get(offerId);
    if (!entry || entry.unregistered) throw new Error("unknown maker offerId");
    const at = this.nowS();
    this.guarded(entry, () => {
      if (typeof depositCovered === "boolean") {
        entry.state.readiness.depositCovered = depositCovered;
        this.applyMachineOut(entry, entry.machine.fact("bob_deposit_covered", depositCovered, at));
      }
      if (typeof approvalInForce === "boolean") {
        entry.state.readiness.approvalInForce = approvalInForce;
        this.applyMachineOut(entry, entry.machine.fact("bob_approval_in_force", approvalInForce, at));
      }
    });
    return this.getStatus(offerId);
  }

  /** Report whether maker funding/lock has started (`nothingFunded`: `false` or `"unknown"` — monotonic). */
  reportMakerFunding(offerId, nothingFunded = false) {
    const entry = this.makers.get(offerId);
    if (!entry) throw new Error("unknown maker offerId");
    this.guarded(entry, () => {
      this.applyMachineOut(entry, entry.machine.fact("nothing_funded", nothingFunded, this.nowS()));
      entry.state.nothing_funded = entry.machine.snapshot().facts.nothingFunded;
    });
    return this.getStatus(offerId);
  }

  /** Cancel the maker's current handover (Amendment F: never ends swap, keeps watch/recovery alive). */
  cancelMaker(offerId, code = "user") {
    const entry = this.makers.get(offerId);
    if (!entry) throw new Error("unknown maker offerId");
    let stopInfo = null;
    this.guarded(entry, () => {
      const out = entry.machine.cancel(code, this.nowS());
      stopInfo = out.stopped || null;
      this.applyMachineOut(entry, out);
    });
    return {
      stopped: true,
      endsSwap: false,
      keepWatching: true,
      keepRecovery: true,
      nothingFunded: entry.machine.snapshot().facts.nothingFunded,
      revokedSpends: [entry.chainFamily === "sol" ? "lock_sol" : "lock_eth"],
      detail: stopInfo,
    };
  }

  // ------------------------------------------------------------------ Taker API

  /**
   * Start an encrypted NIP-59 handover as Taker (Alice) against an order advertising `order.handover`.
   * Validates `order.handover`, enforces verified `expectedBob`, generates a vault-sealed `takeKey`
   * in `board-keys.json`, and sends `take(1, { offer: order.id })` over fixed `orderbook.RELAYS`.
   */
  startTake(spec) {
    if (!spec || typeof spec !== "object") throw new Error("taker spec is required");
    assertValidDir(spec.dir);

    const order = spec.order;
    if (!order || typeof order !== "object" || Array.isArray(order)) {
      throw new Error("order is required");
    }
    if (!isHex64(order.id)) throw new Error("order.id must be 64 lower-case hex");
    if (!order.handover || typeof order.handover !== "object" || order.handover.v !== 1 || !isValidXOnlyPubkey(order.handover.pub)) {
      throw new Error("order does not advertise a valid v1 handover capability pubkey");
    }

    // H-1: Refuse parallel active takes for the same offer; collect terminal prior entries for clean eviction.
    const priorTerminalForOffer = [];
    for (const t of this.takers.values()) {
      if (t.offerId !== order.id) continue;
      if (!this.isEntryTerminal(t)) {
        const err = new Error("an active handover take for this offer is already in progress");
        err.status = 409;
        err.code = "HANDOVER_ALREADY_ACTIVE";
        throw err;
      }
      priorTerminalForOffer.push(t);
    }

    // Ensure session capacity is available (counting terminal takers that can be pruned) BEFORE mutating keys.
    let activeTakers = 0;
    for (const t of this.takers.values()) {
      if (!this.isEntryTerminal(t)) activeTakers++;
    }
    if (this.makers.size + activeTakers >= MAX_SESSIONS) {
      throw new Error("handover session capacity reached");
    }

    const chainFamily = resolveChainFamily(spec.chainFamily || order.chain);
    const inviteCode = spec.invite !== undefined ? spec.invite : order.invite;
    let fromInvite = null;
    if (typeof inviteCode === "string" && inviteCode.length > 0) {
      fromInvite = expectedBobFromInvite(inviteCode, chainFamily, { pinnedPrograms: spec.pinnedPrograms });
    }

    let expectedBob = null;
    if (spec.expectedBob && typeof spec.expectedBob === "object") {
      if (noidAddressProblem(spec.expectedBob.bob_noid)) throw new Error("expectedBob.bob_noid is invalid");
      const sp = chainFamily === "sol" ? solAddressProblem(spec.expectedBob.bob_sender) : ethAddressProblem(spec.expectedBob.bob_sender);
      if (sp) throw new Error(`expectedBob.bob_sender is invalid: ${sp}`);
      expectedBob = { bob_noid: spec.expectedBob.bob_noid, bob_sender: spec.expectedBob.bob_sender };
      if (fromInvite && !sameExpectedBob(expectedBob, fromInvite, chainFamily)) {
        throw new Error("expectedBob does not match verified invitation");
      }
    } else if (fromInvite) {
      expectedBob = { bob_noid: fromInvite.bob_noid, bob_sender: fromInvite.bob_sender };
    } else {
      throw new Error("expectedBob or verified invite is required to prevent bait-and-switch");
    }

    // Cross-check against order's published maker addresses when present.
    if (typeof order.maker_noid === "string" && order.maker_noid && order.maker_noid !== expectedBob.bob_noid) {
      throw new Error("order.maker_noid disagrees with expectedBob.bob_noid");
    }
    if (typeof order.maker_quote_addr === "string" && order.maker_quote_addr) {
      const matchQuote =
        chainFamily === "sol"
          ? order.maker_quote_addr === expectedBob.bob_sender
          : toChecksum(order.maker_quote_addr) === toChecksum(expectedBob.bob_sender);
      if (!matchQuote) throw new Error("order.maker_quote_addr disagrees with expectedBob.bob_sender");
    }

    const callbacks = { ...this.defaultCallbacks, ...(spec.callbacks || {}) };
    const verifyFn = typeof callbacks.verifySignature === "function" ? callbacks.verifySignature : this.verifySignature;
    if (typeof verifyFn !== "function") throw new Error("a signature verifier is required");

    // Validate Alice's own payout addresses BEFORE mutating sealed board-keys.json.
    if (!spec.own || typeof spec.own !== "object" || noidAddressProblem(spec.own.noidPayout)) {
      throw new Error("Alice's own payout addresses are missing or invalid");
    }
    const ownQuote = chainFamily === "sol" ? (spec.own.solPayout !== undefined ? spec.own.solPayout : spec.own.quotePayout) : spec.own.ethPayout;
    if ((chainFamily === "sol" ? solAddressProblem(ownQuote) : ethAddressProblem(ownQuote)) !== null) {
      throw new Error("Alice's own payout addresses are missing or invalid");
    }

    // H-1: Cleanly close & evict terminal prior takes for this offer, and prune oldest terminal entries if at MAX_SESSIONS.
    for (const old of priorTerminalForOffer) {
      this.evictTakerEntry(old);
    }
    while (this.makers.size + this.takers.size >= MAX_SESSIONS) {
      if (!this.pruneOldestTerminalTaker()) break;
    }
    if (this.makers.size + this.takers.size >= MAX_SESSIONS) {
      throw new Error("handover session capacity reached");
    }

    const keys = new KeyStore(spec.dir, { sealer: this.sealer });
    const created = keys.newKey();
    const takePub = created.pub;
    if (Buffer.isBuffer(created.secret)) created.secret.fill(0);

    const terms = {
      ...(fromInvite ? fromInvite.terms : {}),
      ...(spec.terms && typeof spec.terms === "object" ? spec.terms : {}),
    };
    const termsKey = typeof spec.termsKey === "string" && spec.termsKey ? spec.termsKey : sha256(JSON.stringify({ offerId: order.id, chainFamily, expectedBob, terms }));

    const vcache = new Map();
    const machine = new Handover({
      role: "alice",
      maker: false,
      chainFamily,
      offer: { id: order.id, pubkey: order.handover.pub, termsKey, terms },
      ourKey: takePub,
      verify: (text, sig, address) => vcache.get(vcacheKey(chainFamily, text, sig, address)) === true,
      own: spec.own,
      expectedBob,
      ...(spec.limits ? { limits: spec.limits } : {}),
    });

    const at = this.nowS();
    const entry = {
      kind: "taker",
      role: "alice",
      takeId: takePub,
      offerId: order.id,
      dir: spec.dir,
      chainFamily,
      hpub: order.handover.pub,
      ourPub: takePub,
      expectedBob,
      aliceWallet: spec.aliceWallet || null,
      keys,
      verifySignature: verifyFn,
      callbacks,
      machine,
      vcache,
      inbox: [],
      inboxBusy: false,
      seenWraps: new Set(),
      preparedOnce: false,
      localDigest: null,
      attemptGen: 1,
      sub: null,
      unregistered: false,
      lastError: null,
      state: {
        v: 1,
        role: "alice",
        maker: false,
        chain_family: chainFamily,
        offer_id: order.id,
        our_pub: takePub,
        peer_key: order.handover.pub,
        expected_bob: expectedBob,
        prepared_once: false,
        local_digest: null,
        check: null,
        outbox: [],
        stopped: null,
        finished: false,
        nothing_funded: true,
        machine: machine.snapshot(),
        updated_at: at,
      },
    };

    const pool = this.ensurePool();
    entry.sub = pool.subscribe([{ kinds: [KINDS.WRAP], "#p": [takePub], since: Math.max(0, at - BACKDATE_S - 3600) }]);
    this.takers.set(takePub, entry);
    this.byPub.set(takePub, entry);

    const ok = this.guarded(entry, () => {
      entry.machine.fact("nothing_funded", true, at);
      const out = entry.machine.start(at);
      this.applyMachineOut(entry, out);
    });
    if (!ok) {
      if (entry.sub) {
        try {
          entry.sub.close();
        } catch {
          /* ignore */
        }
      }
      this.takers.delete(takePub);
      this.byPub.delete(takePub);
      throw new Error(`failed to start handover take (${entry.lastError || "persist_failed"})`);
    }

    return {
      takeId: takePub,
      takePub,
      offerId: order.id,
      chainFamily,
      hpub: order.handover.pub,
    };
  }

  /** Report that Alice has started funding NOID (`txid`: 64-hex). Monotonically sets `nothingFunded = false` and informs Bob. */
  reportTakerFunding(takeId, txid) {
    const entry = this.findTaker(takeId);
    if (!entry) throw new Error("unknown takeId");
    this.guarded(entry, () => {
      const out = entry.machine.fact("funding_sent", { txid }, this.nowS());
      entry.state.nothing_funded = entry.machine.snapshot().facts.nothingFunded;
      this.applyMachineOut(entry, out);
    });
    return this.getStatus(entry.takeId);
  }

  /**
   * Cancel a taker handover (Amendment F).
   * NEVER stops watch, claim, refund, recovery, or sweeps; ONLY stops handover and calls `revokeUnstarted()`.
   */
  cancelTake(takeId, code = "user") {
    const entry = this.findTaker(takeId);
    if (!entry) throw new Error("unknown takeId");
    let stopInfo = null;
    this.guarded(entry, () => {
      const out = entry.machine.cancel(code, this.nowS());
      stopInfo = out.stopped || null;
      this.applyMachineOut(entry, out);
    });
    const nf = entry.machine.snapshot().facts.nothingFunded;
    return {
      stopped: true,
      code: entry.state.stopped ? entry.state.stopped.code : "cancelled_here",
      reason: entry.machine.stopped ? entry.machine.stopped.reason : null,
      nothingFunded: nf,
      endsSwap: false,
      keepWatching: true,
      keepRecovery: true,
      revokedSpends: ["fund_noid"],
      detail: stopInfo,
    };
  }

  findTaker(id) {
    if (this.takers.has(id)) return this.takers.get(id);
    const entries = [...this.takers.values()];
    let newestTerminal = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const t = entries[i];
      if (t.offerId !== id) continue;
      if (!this.isEntryTerminal(t)) return t;
      if (!newestTerminal) newestTerminal = t;
    }
    return newestTerminal;
  }

  /** Secret-free, JSON-safe status snapshot for a taker (by `takeId`/`offerId`) or maker (by `offerId`). */
  getStatus(id) {
    const entry = this.takers.get(id) || this.makers.get(id) || this.findTaker(id);
    if (!entry) return null;
    const snap = entry.machine ? entry.machine.snapshot() : null;
    const st = entry.state;
    return {
      kind: entry.kind,
      role: entry.role,
      chainFamily: entry.chainFamily,
      offerId: entry.offerId,
      ...(entry.kind === "taker" ? { takeId: entry.takeId } : { d: entry.d }),
      ourPub: entry.ourPub,
      peerKey: snap ? snap.peerKey : st.peer_key,
      phase: snap ? snap.phase : "stopped",
      nothingFunded: snap ? snap.facts.nothingFunded : st.nothing_funded,
      check: st.check ? { ...st.check } : null,
      lease: st.lease ? { ...st.lease } : null,
      lastRelease: st.last_release ? { ...st.last_release } : null,
      stopped: st.stopped ? { ...st.stopped } : null,
      finished: st.finished === true,
      outboxPending: (st.outbox || []).filter((o) => !o.published).length,
      error: entry.lastError || null,
    };
  }

  // ------------------------------------------------------------------ Periodic Tick / Step

  /** Advances time limits, checks bounded maker leases for expiry/auto-release, polls readiness, and retries outbox. */
  step() {
    const at = this.nowS();
    const nowMs = this.now();

    for (const entry of this.makers.values()) {
      if (entry.unregistered) continue;
      // 1. Bounded per-offer maker lease expiration (defeats take-spam DoS!)
      if (entry.state.lease && entry.state.lease.active && !entry.state.lease.committed && nowMs >= entry.state.lease.expiresAtMs) {
        this.guarded(entry, () => {
          const out = entry.machine.cancel("time", at);
          this.applyMachineOut(entry, out);
        });
      }
      // 2. Handover machine time limits
      if (entry.machine && !entry.machine.stopped && !entry.state.finished) {
        this.guarded(entry, () => {
          this.applyMachineOut(entry, entry.machine.tick(at));
        });
      }
      // 3. Optional maker readiness poll when waiting in await_ready
      if (entry.machine && entry.machine.phase === "await_ready" && typeof entry.callbacks.isReady === "function" && !entry.readinessPolling) {
        const gen = entry.attemptGen;
        entry.readinessPolling = true;
        Promise.resolve()
          .then(() => entry.callbacks.isReady(entry.offerCtx))
          .then((r) => {
            entry.readinessPolling = false;
            if (entry.unregistered || entry.attemptGen !== gen || !r || typeof r !== "object") return;
            this.setMakerReadiness(entry.offerId, {
              ...(typeof r.depositCovered === "boolean" ? { depositCovered: r.depositCovered } : {}),
              ...(typeof r.approvalInForce === "boolean" ? { approvalInForce: r.approvalInForce } : {}),
            });
          })
          .catch(() => {
            entry.readinessPolling = false;
          });
      }
      this.flushOutbox(entry);
    }

    for (const entry of this.takers.values()) {
      if (entry.machine && !entry.machine.stopped && !entry.state.finished) {
        this.guarded(entry, () => {
          this.applyMachineOut(entry, entry.machine.tick(at));
        });
      }
      this.flushOutbox(entry);
    }
  }

  // ------------------------------------------------------------------ Persistence & Rollback

  persistEntry(entry) {
    entry.state.machine = entry.machine ? entry.machine.snapshot() : entry.state.machine;
    entry.state.nothing_funded = entry.machine ? entry.machine.snapshot().facts.nothingFunded : entry.state.nothing_funded;
    entry.state.updated_at = this.nowS();
    const clean = JSON.parse(JSON.stringify(entry.state, (k, v) => (k === "inflight" ? undefined : v)));
    this.writeHandoverFn(entry.dir, entry.role, clean);
  }

  /**
   * Executes `fn` transactionally with checkpoint + rollback on persistence/disk error.
   * Side effects (outbox flush, async callbacks, lease release) are queued during `fn` and run
   * ONLY AFTER `persistEntry(entry)` succeeds!
   */
  guarded(entry, fn) {
    const cpMachine = entry.machine ? entry.machine.snapshot() : null;
    const cpState = JSON.parse(JSON.stringify(entry.state, (k, v) => (k === "inflight" ? undefined : v)));
    const prevQueue = entry._deferred;
    const deferred = [];
    entry._deferred = deferred;
    try {
      fn();
      this.persistEntry(entry);
      entry._deferred = prevQueue;
    } catch (e) {
      entry._deferred = prevQueue;
      try {
        if (cpMachine && entry.machine) entry.machine.rollbackTo(cpMachine);
        entry.state = cpState;
      } catch {
        /* best effort rollback */
      }
      entry.lastError = e && typeof e.code === "string" ? e.code : "persist_error";
      return false;
    }
    this.flushOutbox(entry);
    for (const job of deferred) {
      try {
        job();
      } catch (e) {
        entry.lastError = e && typeof e.code === "string" ? e.code : "callback_error";
      }
    }
    return true;
  }

  defer(entry, fn) {
    if (Array.isArray(entry._deferred)) entry._deferred.push(fn);
    else fn();
  }

  // ------------------------------------------------------------------ Machine Output Application

  applyMachineOut(entry, out) {
    if (!out) return;
    const at = this.nowS();

    for (const s of out.send || []) {
      entry.state.outbox.push({
        seq: s.seq,
        type: s.type,
        to: s.to,
        content: s.content,
        published: false,
        inflight: false,
        tries: 0,
        last: 0,
        at,
      });
      if (entry.kind === "maker" && s.type === "checked") {
        if (entry.state.lease) entry.state.lease.committed = true;
        const snap = entry.machine.snapshot();
        const digest = snap.bundle ? snap.bundle.digest : null;
        const checkInfo = {
          offerId: entry.offerId,
          d: entry.d,
          takeKey: snap.takeKey,
          digest,
          checkLine: digest ? digest.slice(0, CHECK_LINE_LEN) : null,
        };
        entry.state.check = checkInfo;
        this.defer(entry, () => {
          if (typeof entry.callbacks.onChecked === "function") entry.callbacks.onChecked(entry.offerCtx, checkInfo);
        });
      }
    }

    if (out.stopped) {
      const code = stopReasonCode(out.stopped.reason);
      const nf = out.stopped.nothingFunded;
      entry.state.stopped = {
        code,
        reason: out.stopped.reason,
        at,
        nothingFunded: nf,
        endsSwap: false,
        keepWatching: true,
        keepRecovery: true,
        revoked: false,
      };
    }

    for (const a of out.actions || []) {
      this.handleAction(entry, a);
    }

    // Maker bounded lease auto-release: if stopped BEFORE `checked` AND nothing was funded,
    // flush any pending cancel/refused message and reset the offer back to `"open"` for the next taker —
    // UNLESS the swap folder was already consumed by `join` (bob/bob.swap.json exists / eth-key.json deleted),
    // in which case reopening would trap every later taker; close and unregister instead (P1-2).
    let willReleaseMakerLease = false;
    if (out.stopped && entry.kind === "maker" && !entry.unregistered) {
      const lease = entry.state.lease;
      const folderConsumed =
        (entry.chainFamily === "evm" && fs.existsSync(path.join(entry.dir, "bob", "bob.swap.json"))) ||
        (typeof entry.callbacks.isFolderConsumed === "function" && entry.callbacks.isFolderConsumed(entry.offerCtx) === true);
      const canRelease = Boolean(lease && !lease.committed && out.stopped.nothingFunded === true && !folderConsumed);
      if (canRelease) {
        willReleaseMakerLease = true;
        const releasedTaker = lease.taker;
        const releaseReason = out.stopped.reason;
        this.defer(entry, () => {
          if (entry.unregistered) return;
          this.releaseMakerLease(entry, releasedTaker, releaseReason);
        });
      } else if (folderConsumed && lease && !lease.committed) {
        const stopReason = out.stopped.reason;
        this.defer(entry, () => {
          if (entry.unregistered) return;
          entry.unregistered = true;
          entry.attemptGen++;
          this.closeEntrySub(entry);
          this.makers.delete(entry.offerId);
          this.byPub.delete(entry.ourPub);
          if (typeof entry.callbacks.onOfferConsumed === "function") {
            try {
              entry.callbacks.onOfferConsumed(entry.offerCtx, { reason: stopReason });
            } catch {
              /* observer error must not break handover */
            }
          }
        });
      }
    }

    // L-4 post-stop/post-finish hygiene: close relay subscription and drop pending inbox once terminal
    // (deferred so persist failure rollbacks never prematurely close an active subscription).
    if (!willReleaseMakerLease && ((entry.machine && entry.machine.stopped) || entry.state.finished)) {
      this.defer(entry, () => {
        if ((entry.machine && entry.machine.stopped) || (entry.state && entry.state.finished)) {
          this.closeEntrySub(entry);
          entry.inbox = [];
        }
      });
    }
  }

  releaseMakerLease(entry, previousTaker, reason) {
    entry.attemptGen++;
    entry.vcache.clear();
    entry.inbox = [];
    const releaseRecord = { taker: previousTaker, reason, code: stopReasonCode(reason), at: this.nowS() };
    this.initMakerAttempt(entry, { freshStart: false });
    entry.state.last_release = releaseRecord;
    try {
      this.persistEntry(entry);
    } catch (e) {
      entry.lastError = e && typeof e.code === "string" ? e.code : "persist_error";
    }
    this.flushOutbox(entry);
    if (typeof entry.callbacks.onLeaseReleased === "function") {
      try {
        entry.callbacks.onLeaseReleased(entry.offerCtx, releaseRecord);
      } catch {
        /* observer error must not break handover */
      }
    }
  }

  handleAction(entry, a) {
    const g = a.args || {};
    const gen = entry.attemptGen;
    switch (a.action) {
      case "start_run_folder": {
        const snap = entry.machine.snapshot();
        entry.state.peer_key = snap.peerKey;
        if (entry.kind === "maker") {
          const startedAtMs = this.now();
          entry.state.lease = {
            active: true,
            taker: snap.takeKey,
            startedAtMs,
            expiresAtMs: startedAtMs + entry.leaseMs,
            committed: false,
          };
        }
        break;
      }
      case "republish_offer_taken":
        // INTENTIONALLY NO-OP on bare `take`! Public offer MUST NOT be delisted on bare `take`
        // (defeats take-spam delisting DoS). Maker signals `onChecked` / `onFunded` instead.
        break;
      case "wallet_setup":
        this.defer(entry, () => this.runWalletSetup(entry, g.role, gen));
        break;
      case "sign_message":
        this.defer(entry, () => this.runSignMessage(entry, g.purpose, g.text, gen));
        break;
      case "read_tip":
        this.defer(entry, () => this.runReadTip(entry, gen));
        break;
      case "write_bundle_file":
        this.runWriteBundleOnce(entry, g.text);
        break;
      case "join_bob":
        this.defer(entry, () => this.runJoinBob(entry, gen));
        break;
      case "prepare_alice":
        this.defer(entry, () => this.runPrepareAlice(entry, g, gen));
        break;
      case "record_handover_check": {
        if (entry.localDigest && g.digest !== entry.localDigest) {
          this.applyMachineOut(entry, entry.machine.cancel("digest", this.nowS()));
          break;
        }
        const check = {
          digest: g.digest,
          checkLine: String(g.digest).slice(0, CHECK_LINE_LEN),
          peerKey: g.peer_key,
          bobSender: g.bob_sender,
          sigVerified: true,
          sig_verified: true,
          verifiedAt: this.nowS(),
        };
        entry.state.check = check;
        this.defer(entry, () => {
          if (typeof entry.callbacks.onChecked === "function") entry.callbacks.onChecked(this.getStatus(entry.takeId), check);
        });
        break;
      }
      case "board_stop":
        break;
      case "revoke_unstarted_spends": {
        if (entry.state.stopped) entry.state.stopped.revoked = true;
        const stopInfo = entry.state.stopped ? { ...entry.state.stopped } : { endsSwap: false, keepWatching: true, keepRecovery: true };
        const ctx = entry.kind === "maker" ? entry.offerCtx : this.getStatus(entry.takeId);
        this.defer(entry, () => {
          if (typeof entry.callbacks.revokeUnstarted === "function") entry.callbacks.revokeUnstarted(ctx, stopInfo);
        });
        break;
      }
      case "release_board":
        entry.state.finished = true;
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ Async Helper Runners

  runWalletSetup(entry, role, gen) {
    if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
    if (role === "bob") {
      const payload = entry.chainFamily === "sol" ? { bob_sol: entry.bobSender } : { bob_eth: entry.bobSender };
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.helperResult("wallet_setup_bob", payload, this.nowS()));
      });
      return;
    }
    const doSetup = async () => {
      if (entry.aliceWallet) return entry.aliceWallet;
      if (typeof entry.callbacks.walletSetup === "function") return entry.callbacks.walletSetup(this.getStatus(entry.takeId));
      throw new Error("missing walletSetup callback or aliceWallet");
    };
    Promise.resolve()
      .then(doSetup)
      .then(
        (res) => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("wallet_setup_alice", res || { failed: true }, this.nowS()));
          });
        },
        () => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("wallet_setup_alice", { failed: true }, this.nowS()));
          });
        },
      );
  }

  runSignMessage(entry, purpose, text, gen) {
    if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
    const fn = purpose === "addresses" ? entry.callbacks.signAddresses : entry.callbacks.signChecked;
    if (typeof fn !== "function") {
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.helperResult("sign_message", { failed: true }, this.nowS()));
      });
      return;
    }
    Promise.resolve()
      .then(() => fn(entry.offerCtx, text))
      .then(
        (sig) => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          const signature = typeof sig === "string" ? sig : sig && typeof sig.signature === "string" ? sig.signature : null;
          this.guarded(entry, () => {
            this.applyMachineOut(
              entry,
              entry.machine.helperResult("sign_message", signature ? { purpose, signature } : { failed: true }, this.nowS()),
            );
          });
        },
        () => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("sign_message", { failed: true }, this.nowS()));
          });
        },
      );
  }

  runReadTip(entry, gen) {
    if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
    if (typeof entry.callbacks.readTip !== "function") {
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.cancel("helper", this.nowS()));
      });
      return;
    }
    Promise.resolve()
      .then(() => entry.callbacks.readTip(entry.offerCtx))
      .then(
        (tip) => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          if (!Number.isSafeInteger(tip) || tip < 0) {
            this.guarded(entry, () => {
              this.applyMachineOut(entry, entry.machine.cancel("helper", this.nowS()));
            });
            return;
          }
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.fact("tip", tip, this.nowS()));
          });
        },
        () => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.cancel("helper", this.nowS()));
          });
        },
      );
  }

  /** Amendment E / H: write the bundle ONCE (`wx`, mode `0600`) per attempt. */
  runWriteBundleOnce(entry, bundleJson) {
    const snap = entry.machine.snapshot();
    const takeKey = snap.takeKey;
    if (entry.state.bundle_written_for === takeKey && entry.state.bundle_path) {
      return;
    }
    try {
      let bundlePath;
      if (typeof entry.callbacks.writeBundleOnce === "function") {
        bundlePath = entry.callbacks.writeBundleOnce(entry.offerCtx, bundleJson);
      } else {
        bundlePath = defaultWriteBundleOnce(entry.dir, takeKey, bundleJson);
      }
      entry.state.bundle_path = typeof bundlePath === "string" ? bundlePath : null;
      entry.state.bundle_written_for = takeKey;
    } catch {
      this.applyMachineOut(entry, entry.machine.cancel("bad_message", this.nowS()));
    }
  }

  runJoinBob(entry, gen) {
    if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
    if (typeof entry.callbacks.joinSwap !== "function") {
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.helperResult("join_bob", { failed: true }, this.nowS()));
      });
      return;
    }
    const snap = entry.machine.snapshot();
    const bundleText = snap.bundle ? snap.bundle.text : null;
    const bundlePath = entry.state.bundle_path;
    Promise.resolve()
      .then(() => entry.callbacks.joinSwap(entry.offerCtx, bundlePath, bundleText))
      .then(
        (res) => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("join_bob", res || { failed: true }, this.nowS()));
            // Only after Handover verifies Bob's join digest matches Alice's bundle digest and enters `await_ready`:
            // (P1-1) extend maker lease to the full depositWindowS so Bob can approve + deposit on mainnet without timing out at 10m;
            // (P2-2) record join_matched and notify host to write Bob's line-match.json.
            if (entry.machine.phase === "await_ready" && !entry.machine.stopped) {
              const matchedSnap = entry.machine.snapshot();
              const matchedDigest = matchedSnap.bundle ? matchedSnap.bundle.digest : null;
              if (entry.state.lease && entry.state.lease.active && !entry.state.lease.committed) {
                const depositWindowS = (entry.limits && entry.limits.depositWindowS) || DEFAULT_LIMITS.depositWindowS;
                entry.state.lease.expiresAtMs = Math.max(entry.state.lease.expiresAtMs, this.now() + depositWindowS * 1000);
              }
              if (typeof matchedDigest === "string" && isHex64(matchedDigest)) {
                const joinMatch = {
                  offerId: entry.offerId,
                  d: entry.d,
                  takeKey: matchedSnap.takeKey,
                  digest: matchedDigest,
                  checkLine: matchedDigest.slice(0, CHECK_LINE_LEN),
                  at: this.nowS(),
                };
                entry.state.join_matched = joinMatch;
                this.defer(entry, () => {
                  if (typeof entry.callbacks.onJoinMatched === "function") {
                    entry.callbacks.onJoinMatched(entry.offerCtx, joinMatch);
                  }
                });
              }
            }
          });
          // Trigger immediate readiness check if `isReady` callback was supplied
          if (entry.machine.phase === "await_ready" && typeof entry.callbacks.isReady === "function") {
            this.step();
          }
        },
        () => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("join_bob", { failed: true }, this.nowS()));
          });
        },
      );
  }

  /** Amendment E: Alice runs `prepareAlice` AT MOST ONCE per swap. */
  runPrepareAlice(entry, actionArgs, gen) {
    if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
    if (entry.preparedOnce || entry.state.prepared_once) {
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.cancel("other", this.nowS()));
      });
      return;
    }
    if (typeof entry.callbacks.prepareAlice !== "function") {
      this.guarded(entry, () => {
        this.applyMachineOut(entry, entry.machine.helperResult("prepare_alice", { failed: true }, this.nowS()));
      });
      return;
    }
    entry.preparedOnce = true;
    const snap = entry.machine.snapshot();
    const sessionCtx = {
      ...this.getStatus(entry.takeId),
      bobNoid: actionArgs.bob_noid,
      bobSender: entry.chainFamily === "sol" ? actionArgs.bob_sol : actionArgs.bob_eth,
      aliceWallet: snap.aliceWallet,
      dir: entry.dir,
    };
    Promise.resolve()
      .then(() => entry.callbacks.prepareAlice(sessionCtx, actionArgs))
      .then(
        (res) => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          const bundleText = res && (res.bundle_text !== undefined ? res.bundle_text : res.bundle);
          const digest = res && res.digest;
          this.guarded(entry, () => {
            entry.state.prepared_once = true;
            if (typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) {
              entry.localDigest = digest;
              entry.state.local_digest = digest;
            }
            this.applyMachineOut(
              entry,
              entry.machine.helperResult(
                "prepare_alice",
                typeof bundleText === "string" && typeof digest === "string"
                  ? { bundle_text: bundleText, digest }
                  : { failed: true },
                this.nowS(),
              ),
            );
          });
        },
        () => {
          if (entry.unregistered || entry.attemptGen !== gen || entry.machine.stopped) return;
          this.guarded(entry, () => {
            this.applyMachineOut(entry, entry.machine.helperResult("prepare_alice", { failed: true }, this.nowS()));
          });
        },
      );
  }

  // ------------------------------------------------------------------ Encrypted NIP-59 Transport

  flushOutbox(entry) {
    if (!this.pool || !entry || !entry.state) return;
    const secret = entry.keys.secretFor(entry.ourPub);
    if (!secret) return;
    try {
      for (const item of entry.state.outbox) {
        if (item.published || item.inflight || item.tries >= OUTBOX_MAX_TRIES) continue;
        if (item.last && this.nowS() - item.last < OUTBOX_RETRY_S) continue;
        item.inflight = true;
        item.tries++;
        item.last = this.nowS();
        let wrapEv;
        try {
          wrapEv = giftwrap.wrap(
            { kind: KINDS.HANDOVER, content: item.content },
            secret,
            item.to,
            { now: this.nowS(), backdateS: BACKDATE_S },
          ).wrap;
        } catch {
          item.inflight = false;
          continue;
        }
        this.pool
          .publish(wrapEv)
          .then(
            (r) => {
              item.inflight = false;
              if (r && r.accepted > 0) {
                item.published = true;
                try {
                  this.persistEntry(entry);
                } catch {
                  /* next state change will persist */
                }
              }
            },
            () => {
              item.inflight = false;
            },
          )
          .catch(() => {
            item.inflight = false;
          });
      }
    } finally {
      secret.fill(0);
    }
  }

  onWrap(ev) {
    try {
      if (!ev || ev.kind !== KINDS.WRAP) return;
      const ps = tagsNamed(ev, "p");
      if (ps.length !== 1 || !isHex64(ps[0][0])) return;
      const recipient = ps[0][0];
      const entry = this.byPub.get(recipient);
      if (
        !entry ||
        entry.unregistered ||
        (entry.machine && entry.machine.stopped) ||
        (entry.state && entry.state.finished) ||
        entry.seenWraps.has(ev.id)
      ) {
        return;
      }

      entry.seenWraps.add(ev.id);
      if (entry.seenWraps.size > MAX_SEEN_WRAPS) {
        entry.seenWraps.delete(entry.seenWraps.values().next().value);
      }

      const secret = entry.keys.secretFor(entry.ourPub);
      if (!secret) return;
      let unwrapped;
      try {
        unwrapped = giftwrap.unwrap(ev, secret);
      } catch {
        return; // invalid wrap/seal/rumor or not for us
      } finally {
        secret.fill(0);
      }
      if (unwrapped.rumor.kind !== KINDS.HANDOVER || unwrapped.author === entry.ourPub) return;
      if (entry.inbox.length >= MAX_INBOX) return;
      entry.inbox.push({ from: unwrapped.author, content: unwrapped.rumor.content, at: this.nowS() });
      this.drainInbox(entry);
    } catch {
      /* never throw out of relay listener */
    }
  }

  /** Serialized async inbox drain: runs offline signature verification BEFORE delivering to `Handover`. */
  drainInbox(entry) {
    if (
      entry.inboxBusy ||
      entry.unregistered ||
      !entry.machine ||
      entry.machine.stopped ||
      (entry.state && entry.state.finished)
    ) {
      return;
    }
    if (entry.inbox.length === 0) return;

    const gen = entry.attemptGen;
    let idx = -1;
    let verifyReq = null;
    for (let i = 0; i < entry.inbox.length; i++) {
      const need = this.needsVerify(entry, entry.inbox[i]);
      if (need === "blocked") continue;
      idx = i;
      verifyReq = need;
      break;
    }
    if (idx === -1) return;

    const msg = entry.inbox.splice(idx, 1)[0];
    if (verifyReq === null) {
      this.deliverToMachine(entry, msg);
      if (entry.inbox.length > 0 && !entry.unregistered && !entry.machine.stopped && !(entry.state && entry.state.finished)) {
        setImmediate(() => this.drainInbox(entry));
      }
      return;
    }

    entry.inboxBusy = true;
    Promise.resolve()
      .then(() => entry.verifySignature(entry.chainFamily, verifyReq.text, verifyReq.sig, verifyReq.signer))
      .then(
        (ok) => {
          entry.inboxBusy = false;
          if (entry.unregistered || entry.attemptGen !== gen || !entry.machine || entry.machine.stopped || (entry.state && entry.state.finished)) return;
          if (ok === true) {
            entry.vcache.set(vcacheKey(entry.chainFamily, verifyReq.text, verifyReq.sig, verifyReq.signer), true);
          }
          this.deliverToMachine(entry, msg);
          if (entry.inbox.length > 0) this.drainInbox(entry);
        },
        () => {
          entry.inboxBusy = false;
          if (entry.unregistered || entry.attemptGen !== gen || !entry.machine || entry.machine.stopped || (entry.state && entry.state.finished)) return;
          this.deliverToMachine(entry, msg);
          if (entry.inbox.length > 0) this.drainInbox(entry);
        },
      );
  }

  needsVerify(entry, msg) {
    if (entry.role !== "alice") return null;
    const p = parseMessage(msg.content, entry.chainFamily);
    if (!p.ok) return null;
    const s = entry.machine.snapshot();
    if (!s.peerKey || msg.from !== s.peerKey || !s.swapId || p.msg.swap !== s.swapId || p.msg.taker !== s.takeKey) {
      return null;
    }
    const b = p.msg.body;
    if (p.msg.type === "bob_addresses") {
      const text = signingText("addresses", { offer: s.swapId, take: s.takeKey, bob_noid: b.bob_noid, bob_sender: b.bob_sender }, entry.chainFamily);
      const k = vcacheKey(entry.chainFamily, text, b.sig, b.bob_sender);
      return entry.vcache.has(k) ? null : { purpose: "addresses", text, sig: b.sig, signer: b.bob_sender };
    }
    if (p.msg.type === "checked") {
      if (!s.bob) return "blocked";
      const bobSender = entry.chainFamily === "sol" ? s.bob.sol : s.bob.eth;
      const text = signingText("checked", { offer: s.swapId, take: s.takeKey, digest: b.digest }, entry.chainFamily);
      const k = vcacheKey(entry.chainFamily, text, b.sig, bobSender);
      return entry.vcache.has(k) ? null : { purpose: "checked", text, sig: b.sig, signer: bobSender };
    }
    return null;
  }

  deliverToMachine(entry, msg) {
    if (entry.unregistered || !entry.machine || entry.machine.stopped || (entry.state && entry.state.finished)) return;
    let parsedFunded = null;
    if (entry.kind === "maker") {
      const p = parseMessage(msg.content, entry.chainFamily);
      if (p.ok && p.msg.type === "funded") parsedFunded = p.msg.body.txid;
    }
    const phaseBefore = entry.machine.phase;
    const ok = this.guarded(entry, () => {
      const out = entry.machine.receive({ from: msg.from, content: msg.content, at: this.nowS() });
      this.applyMachineOut(entry, out);
    });
    if (ok && parsedFunded && entry.kind === "maker" && entry.machine.phase === "watching" && phaseBefore !== "watching") {
      if (typeof entry.callbacks.onFunded === "function") {
        try {
          entry.callbacks.onFunded(entry.offerCtx, { offerId: entry.offerId, takeKey: entry.machine.snapshot().takeKey, txid: parsedFunded });
        } catch {
          /* observer error must not break handover */
        }
      }
    }
  }
}

function vcacheKey(chainFamily, text, sig, signer) {
  const normSigner = chainFamily === "sol" ? String(signer) : lc(signer);
  return sha256(`${chainFamily}\0${text}\0${sig}\0${normSigner}`);
}

module.exports = {
  OrderbookHandoverManager,
  LEASE_MS,
  MAX_SESSIONS,
  BACKDATE_S,
  OUTBOX_RETRY_S,
  OUTBOX_MAX_TRIES,
  CHECK_LINE_LEN,
  HANDOVER_RELAYS,
  resolveChainFamily,
  verifyEvmSignature,
  verifySolanaSignature,
  verifyHandoverSignature,
  expectedBobFromInvite,
  defaultWriteBundleOnce,
};
