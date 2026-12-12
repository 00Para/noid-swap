"use strict";
/*
 * The program's side of the in-app v2 taker: the callbacks TakerV2Manager (taker-v2.js) runs, over the program's own SwapSet and its step executor. Every step a
 * take needs is an existing step of a Bob wallet run (wallet setup, join, wallet status, the digest of Bob's swap file) or the taker's own signing step
 * (steps/takersign.js), run through the swap's executor: the passphrase stays in the vault and the steps (D2), never here, never in an argument.
 *
 * A callback acts only on a run folder a take made (its taker-v2.json origin): any other run id is refused. The folder of a take is found by its take id before a
 * new one is made (one folder per take, across crashes), and a join runs at most once per folder in this process: a second caller waits for the first and then asks
 * the folder for its join (steps/join.js refuses a second new-bob anyway).
 *
 * nothing_funded (readiness, and the end of a stopped take that never joined) is true only on a clean reading: no swap key yet (no address anything can have
 * been sent to), or a wallet status of the swap key no older than STATUS_FRESH_MS with nothing on it and no lock record and no send this program may have made.
 * A balance, a lock record or a possible send is false; anything else is "unknown" (the hand-over then keeps the swap watched, never ends it).
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const TT = require("../taker-terms");
const invitation = require("../invitation");
const { parseWalletStatus } = require("../walletrun");
const takerOrigin = require("./taker-origin");
const firststeps = require("../firststeps");

const RUN_ID_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^0x[0-9a-fA-F]{130}$/;
const BUNDLE_FILE = path.join("board", "taker-bundle.json");
const BUNDLE_MAX = 1048576;
const STATUS_FRESH_MS = 120 * 1000;
const STATUS_MIN_GAP_MS = 20 * 1000;
const WALLET_TRIES = 3;
const WALLET_RETRY_MS = 2000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const hasFile = (dir, name) => {
  try {
    const st = fs.lstatSync(path.join(dir, name));
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
};
/** Bob's ended phases (lib/gate.js ENDED_PHASES.bob) -> the hand-over's outcome. */
const OUTCOME_OF_PHASE = Object.freeze({ done: "settled", refunded: "refunded", aborted: "aborted" });

class TakerProgramError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, msg) => {
  throw new TakerProgramError(code, msg);
};

/**
 * The digest a step printed: the join's own `bundle digest: <64 hex>` line or the digest step's `board-digest: digest <64 hex>`, at the start of a line (a tool
 * line the join passes on is indented after "  | " and never counts); exactly one distinct digest, else null.
 */
function digestOf(text) {
  const ds = new Set();
  for (const l of String(text || "").split(/\r?\n/)) {
    const m = /^(?:bundle digest|board-digest: digest):? ([0-9a-f]{64})$/.exec(l.replace(/\s+$/, ""));
    if (m) ds.add(m[1]);
  }
  return ds.size === 1 ? [...ds][0] : null;
}

/** A `taker-sign: KEY VALUE` line of the signing step's output, or null. */
function signLine(text, key) {
  for (const l of String(text || "").split(/\r?\n/)) {
    const m = new RegExp(`^taker-sign: ${key} (\\S+)$`).exec(l.trim());
    if (m) return m[1];
  }
  return null;
}

/**
 * @param {{ swapSet: object, readTip: () => Promise<number>|number, now?: () => number }} o now: milliseconds
 * @returns {object} the callbacks of TakerV2Manager, plus `swapOf(runId)` and `takeRunIds()`
 */
function createTakerV2Program(o = {}) {
  const swapSet = o.swapSet;
  if (!swapSet || typeof swapSet.create !== "function" || typeof swapSet.get !== "function") throw new TakerProgramError("NO_SWAPSET", "a SwapSet is needed");
  if (typeof o.readTip !== "function") throw new TakerProgramError("NO_TIP", "readTip is needed");
  const nowMs = typeof o.now === "function" ? o.now : () => Date.now();
  const walletRetryMs = Number.isInteger(o.walletRetryMs) && o.walletRetryMs >= 0 ? o.walletRetryMs : WALLET_RETRY_MS;
  const preparing = new Map(); // take id -> promise of { run_id }
  const joins = new Map(); // run id -> promise of the join's result
  const walletRuns = new Map(); // run id -> promise of the wallet setup
  const statusOf = new Map(); // run id -> { at_ms, ok, eth, token } (this module's own wallet-status readings)
  const statusRuns = new Map(); // run id -> promise of a wallet-status reading

  /** The swap of a run folder a take made, or throws. */
  function own(runId) {
    if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) fail("BAD_RUN", "not a run id");
    const swap = swapSet.get(runId);
    if (!swap || !swap.executor) fail("NO_RUN", "the take's swap folder is not open");
    if (!swapSet.originOf(swap)) fail("NOT_A_TAKE", "this swap folder was not made by a take");
    return swap;
  }
  const settingsOf = (swap) => {
    const l = swap.settingsSource ? swap.settingsSource.load() : null;
    return l && l.ok ? l.settings : null;
  };
  const bobSwapFile = (swap) => {
    try {
      return fs.lstatSync(path.join(swap.dir, "bob", "bob.swap.json")).isFile();
    } catch {
      return false;
    }
  };
  const once = (map, key, fn) => {
    if (map.has(key)) return map.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (map.get(key) === p) map.delete(key);
      });
    map.set(key, p);
    return p;
  };

  async function prepareRun(arg) {
    const takeId = arg && arg.take_id;
    if (typeof takeId !== "string" || !HEX64_RE.test(takeId)) fail("BAD_TAKE", "not a take id");
    return once(preparing, takeId, () => {
      const found = swapSet.findByTakeId(takeId);
      if (found) return { run_id: found.id };
      const origin = takerOrigin.normalizeOrigin(arg.origin);
      if (origin.take_id !== takeId) fail("BAD_ORIGIN", "the origin is another take's");
      const id = swapSet.create(TT.formOf(arg.terms), { origin });
      try {
        swapSet.emitStake();
      } catch {
        /* the timer emits it */
      }
      return { run_id: id };
    });
  }

  async function readRun(runId) {
    const s = settingsOf(own(runId));
    if (!s) fail("NO_SETTINGS", "run.json cannot be read");
    return s;
  }

  /**
   * The swap key's address: Set up (the Ethereum log start) when it is not done, then the wallet setup. A take's folder has no first-steps chain
   * (lib/firststeps.js `take`), so these steps are run here only: one writer of the swap key. An address already on file is the answer (a restart).
   * A step refused while the folder's runner holds another action is tried again, WALLET_TRIES times in all (counted, not timed: the clock may be a test's).
   */
  async function walletSetup(runId) {
    const swap = own(runId);
    return once(walletRuns, runId, async () => {
      let last = "none";
      let setUp = hasFile(swap.dir, "eth-deploy-block.txt");
      // at most: Set up, the wallet setup, and WALLET_TRIES - 1 more tries of a refused step
      for (let pass = 0; pass <= WALLET_TRIES; pass += 1) {
        const addr = invitation.readBobKeyAddress(swap.dir);
        if (addr) return { bob_counter_addr: addr };
        const id = setUp ? "wallet-setup-bob" : "setup";
        const r = await swap.executor.run({ id, group: "setup", role: "bob" });
        const ok = !!(r && r.code === 0);
        last = `${setUp ? "wallet setup" : "setup"} exit ${r && Number.isInteger(r.code) ? r.code : "none"}`;
        if (ok && id === "setup") setUp = true;
        if (!ok && pass < WALLET_TRIES) await sleepMs(walletRetryMs);
      }
      const addr = invitation.readBobKeyAddress(swap.dir);
      if (addr) return { bob_counter_addr: addr };
      fail("WALLET_SETUP", `the swap wallet could not be made (${last})`);
    });
  }

  async function signMessage(runId, purpose, text) {
    const swap = own(runId);
    if (purpose !== "addresses" && purpose !== "checked") fail("BAD_PURPOSE", "addresses or checked");
    if (typeof text !== "string" || !text.startsWith(`no1d-swap-v2 ${purpose}\n`)) fail("BAD_TEXT", "not a v2 text of that purpose");
    const r = await swap.executor.run({ id: `taker-sign-${purpose}`, group: "sign", role: "bob" });
    if (!r || r.code !== 0) fail("SIGN_FAILED", "nothing was signed");
    const sha = signLine(r.stdout, "text-sha256");
    const sig = signLine(r.stdout, "signature");
    // the folder's own text must be the one the hand-over asks for, byte for byte: else the signature is never given out
    if (sha !== crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")) fail("TEXT_MISMATCH", "the folder's text is not the hand-over's");
    if (!sig || !SIG_RE.test(sig)) fail("SIGN_FAILED", "no signature");
    return sig;
  }

  /**
   * A v2 take has no person on the other side to read digits to. The manager calls this once the hand-over has matched the digest Bob's own join
   * printed (the join checked the bundle against his own terms) with the digest in the maker's bundle message (sealed to this take's key and
   * checked against the offer he took). That match is the check the check line stands for, so the program records it itself: line-match.json for
   * the current check line, which must be the first 16 digits of that digest, and an audit line naming the digest. The person's own confirmation
   * before money moves (the approval, the typed amount) is unchanged. Without a record the approval and the lock wait (both require it).
   * @returns {Promise<boolean>} whether the record is there now
   */
  async function recordCheck(runId, digest) {
    const swap = own(runId);
    if (typeof digest !== "string" || !HEX64_RE.test(digest)) return false;
    firststeps.writeCheckLine(swap.dir, "bob", nowMs());
    const cl = firststeps.readCheckLine(swap.dir);
    if (!cl || cl.hex !== digest.slice(0, 16)) return false;
    if (firststeps.lineMatchFor(swap.dir, "bob")) return true;
    if (swap.audit && typeof swap.audit.append === "function") {
      swap.audit.append({ action: "check-line", role: "bob", phase: "note", result: "checked by the program: Bob's join and the maker's bundle message give the same digest", detail: `${cl.hex}; bundle digest ${digest}` });
    }
    if (firststeps.readLineMatch(swap.dir)) fs.unlinkSync(path.join(swap.dir, firststeps.MATCH_FILE)); // a record of another line counts as none
    firststeps.confirmLineMatch(swap.dir, "bob", cl.hex, nowMs());
    return true;
  }

  async function readTip() {
    const tip = await o.readTip();
    if (!Number.isSafeInteger(tip) || tip < 0) fail("NO_TIP", "the Parano1d tip is not known");
    return tip;
  }

  async function joinedDigest(runId) {
    const swap = own(runId);
    if (!bobSwapFile(swap)) return null;
    const r = await swap.executor.run({ id: "board-digest-bob", group: "readonly", role: "bob" });
    const d = r && r.code === 0 ? digestOf(r.stdout) : null;
    if (!d) fail("DIGEST", "Bob's swap file exists but its digest cannot be read");
    return d;
  }

  async function writeBundle(runId, text) {
    const swap = own(runId);
    if (typeof text !== "string" || !text || Buffer.byteLength(text, "utf8") > BUNDLE_MAX) fail("BAD_BUNDLE", "no usable bundle text");
    const file = path.join(swap.dir, BUNDLE_FILE);
    let have = null;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) fail("BAD_BUNDLE", "the bundle path is not a plain file");
      have = fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e instanceof TakerProgramError) throw e;
      have = null;
    }
    if (have === text) return;
    if (have !== null && bobSwapFile(swap)) fail("BUNDLE_CHANGED", "the joined swap's bundle is never replaced");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  async function join(runId) {
    const swap = own(runId);
    return once(joins, runId, async () => {
      const r = await swap.executor.run({ id: "join", group: "setup", role: "bob" }, { bundlePath: path.join(swap.dir, BUNDLE_FILE) });
      const code = r && Number.isInteger(r.code) ? r.code : null;
      if (code === 0) {
        const d = digestOf(r.stdout);
        return d ? { exit_code: 0, digest: d } : { exit_code: 9 };
      }
      if (code === 3) {
        // Bob's swap file already exists: a join made before (a crash between the join and its answer) is reported, never made again
        const d = await joinedDigest(runId);
        return d ? { exit_code: 0, digest: d } : { exit_code: 3 };
      }
      return code === null ? { failed: true } : { exit_code: code };
    });
  }

  /** A wallet status of the swap key no older than STATUS_FRESH_MS (the runner's, else this module's own reading, at most one per STATUS_MIN_GAP_MS), or null. */
  async function freshStatus(swap) {
    const t = nowMs();
    const mine = statusOf.get(swap.id);
    const runner = swap.runner && swap.runner.walletStatus ? swap.runner.walletStatus.bob : null;
    const best = [runner, mine].filter((s) => s && s.ok === true && typeof s.at_ms === "number").sort((a, b) => b.at_ms - a.at_ms)[0] || null;
    if (best && t - best.at_ms <= STATUS_FRESH_MS) return best;
    if (mine && t - mine.at_ms < STATUS_MIN_GAP_MS) return null;
    await once(statusRuns, swap.id, async () => {
      let rec = { at_ms: nowMs(), ok: false, eth: null, token: null };
      try {
        const r = await swap.executor.run({ id: "wallet-status-bob", group: "setup", role: "bob" });
        const p = r && r.code === 0 ? parseWalletStatus(String(r.stdout || ""), "bob") : null;
        if (p && p.ok) rec = { at_ms: nowMs(), ok: true, eth: p.eth, token: p.token || null };
      } catch {
        /* not read */
      }
      statusOf.set(swap.id, rec);
    });
    const got = statusOf.get(swap.id);
    return got && got.ok ? got : null;
  }

  /** true / false / "unknown" (see the header). */
  async function nothingFundedOf(swap) {
    let markers = false;
    try {
      const f = swapSet.facts(swap);
      markers =
        f.in_contract === true ||
        fs.existsSync(path.join(swap.dir, "bob", "bob.swap.json.lock-sent")) ||
        (swap.runner && typeof swap.runner.mayHaveSentIds === "function" && swap.runner.mayHaveSentIds().length > 0);
    } catch {
      return "unknown";
    }
    if (markers) return false;
    const addr = invitation.readBobKeyAddress(swap.dir);
    if (!addr) return true; // no swap key yet: no address anything can have been sent to
    const st = await freshStatus(swap);
    if (!st || !st.eth || typeof st.eth.address !== "string" || st.eth.address.toLowerCase() !== addr.toLowerCase()) return "unknown";
    const pos = (v) => typeof v === "string" && /^[0-9]+$/.test(v) && BigInt(v) > 0n;
    if (pos(st.eth.balance_wei) || (st.token && pos(st.token.balance))) return false;
    return true;
  }

  async function readiness(runId) {
    const swap = own(runId);
    const s = settingsOf(swap);
    const nothingFunded = await nothingFundedOf(swap);
    let depositCovered = false;
    let approvalInForce = false;
    const addr = invitation.readBobKeyAddress(swap.dir);
    const st = addr ? await freshStatus(swap) : null;
    if (st && st.eth && typeof st.eth.address === "string" && st.eth.address.toLowerCase() === addr.toLowerCase() && st.eth.key_checked === true) {
      const erc20 = !!(s && s.eth_token_amount !== undefined && s.eth_token_amount !== null);
      depositCovered = st.eth.covered === true && (!erc20 || !!(st.token && st.token.covered === true));
    }
    try {
      const run = swap.runner && typeof swap.runner.readRunFn === "function" ? swap.runner.readRunFn(swap.runner.cfg.runDirs, Math.floor(nowMs() / 1000)) : null;
      approvalInForce = !!(swap.autopilot && run && swap.autopilot.approvalState("bob", run).in_force);
    } catch {
      approvalInForce = false;
    }
    return { depositCovered, approvalInForce, nothingFunded };
  }

  /**
   * outcome(runId, { originLost: true }): a read only, for a take whose folder lost its taker-v2.json after Bob checked (v0.8.0 audit P2-4): the run id is the
   * take's own sealed record's, the folder is read as it is (open, no origin needed), so the take still ends when the person settles the swap on the swap screen.
   * Every other callback keeps refusing that folder.
   */
  async function outcome(runId, opts = {}) {
    let swap;
    if (opts && opts.originLost === true) {
      if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) fail("BAD_RUN", "not a run id");
      swap = swapSet.get(runId);
      if (!swap || !swap.executor) fail("NO_RUN", "the take's swap folder is not open");
    } else swap = own(runId);
    const f = swapSet.facts(swap);
    if (f.role === "bob" && typeof f.phase === "string" && Object.prototype.hasOwnProperty.call(OUTCOME_OF_PHASE, f.phase)) return OUTCOME_OF_PHASE[f.phase];
    if (bobSwapFile(swap)) return f.unstarted === true ? "aborted" : null;
    // never joined: over once a clean reading shows nothing was ever sent to the swap key
    return (await nothingFundedOf(swap)) === true ? "aborted" : null;
  }

  async function revokeUnstarted(runId, info = {}) {
    if (runId === null || runId === undefined) return { ok: true, revoked: false };
    const swap = own(runId);
    if (info && info.nothingFunded !== true) return { ok: true, revoked: false };
    if ((await nothingFundedOf(swap)) !== true) return { ok: true, revoked: false };
    try {
      const ap = swap.autopilot && typeof swap.autopilot.readFile === "function" ? swap.autopilot.readFile("bob") : null;
      if (ap && ap.exists && typeof swap.autopilot.turnOff === "function") {
        swap.autopilot.turnOff("bob");
        return { ok: true, revoked: true };
      }
    } catch {
      /* the swap screen still shows the approval */
    }
    return { ok: true, revoked: false };
  }

  return {
    prepareRun,
    readRun,
    walletSetup,
    signMessage,
    readTip,
    joinedDigest,
    writeBundle,
    join,
    recordCheck,
    readiness,
    outcome,
    revokeUnstarted,
    /** Is this run folder one a take made? */
    isTakeRun: (runId) => {
      try {
        own(runId);
        return true;
      } catch {
        return false;
      }
    },
  };
}

module.exports = { createTakerV2Program, TakerProgramError, digestOf, BUNDLE_FILE, STATUS_FRESH_MS, OUTCOME_OF_PHASE };
