"use strict";
/*
 * The set of swaps of program mode (spec 5.A.7): every folder `<runs>/<swap id>/` is one swap, with ITS OWN action runner, autopilot, audit log, run lock, step executor
 * (and, for a board slot, board host). A request names a swap id, never a path: the set looks the id up, and nothing here builds a path from a request value.
 *
 *   new SwapSet({ program, deps })      deps (tests): { steps, now, exec, spawnDetached, boardDeps, watchOpts }
 *   scan()          -> { opened: [id], refused: [{ folder, why }] }   reads program.runsDir; opens folders not yet open
 *   get(id) / list() / create(fields) / createBoardSlot(role) / atStake() / tick() / stopAll()
 *
 * A folder is opened only when (spec 5.A.7): it is a plain folder with a 32-hex name; its run.json loads and `run_id` equals the name; it is not production; written-by.json is
 * not from a newer program; vault-check.json equals this installation's key check; the folder guard passes; and its run lock can be taken (else it is read-only). A swap whose
 * run.json is production, cannot be read or fails the schema is opened READ-ONLY: its page shows, every action is refused.
 *
 * One 3 s timer (the server's) calls tick(): for each swap in turn the wallet poll, the board host's step (a board slot only) and the autopilot's step, each guarded by that
 * swap's own flag; an error in one swap is kept in that swap only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const runsettings = require("./runsettings");
const programsettings = require("./programsettings");
const NR = require("./noidremote");
const { AuditLog } = require("./audit");
const { RunLock } = require("./runlock");
const { ActionRunner } = require("./actions");
const { Autopilot } = require("./autopilot");
const { createStepExecutor } = require("./stepexec");
const { FirstSteps, wantedFor } = require("./firststeps");
const { createRunJsonSource, readSlot } = require("./settingsource");
const { createToolHasher } = require("./toolhash");
const { PROFILES, PROGRAM_PROFILES, MAINNET_PROFILES, PRODUCTION_FEE_DEFAULTS, feeDefaultsFor, PINNED_CONTRACT, PINNED_ERC20_CONTRACT, ERC20_MAINNET_UNDEPLOYED_MSG, NATIVE_MAINNET_UNDEPLOYED_MSG, ASSETS, decimalToInt, intToDecimal, pinFor, normalizeAsset, isErc20Asset, assetSpecFor, nativeAssetOf, erc20DecimalsOf } = require("./swapform");
const { ENDED_PHASES, ALL_SPENDS } = require("./gate");
const { chainCopyOf } = require("./phases");
const needtext = require("./needtext");
const launchfacts = require("./launchfacts");
const { readRun } = require("./runfolder");
const { BoardHost, microToDec, weiToDec } = require("./board/host");
const { noidAddressProblem, ethAddressProblem } = require("./walletrun");
const newSwapNotice = require("./newswapnotice");
const takerOrigin = require("./board/taker-origin");
const payoutHistory = require("./payouthistory");
const { createSettlement } = require("./settlement");
const { unstarted, candidate } = require("./unstarted");
const { createBackupManager } = require("./backupmgr");
const BS = require("./backupset");
const { createRestorer, readRestoredMarker, writeRestoredMarker } = require("./restore");
const { createDefaultReadChainTick } = require("./restorechain");

const ID_RE = /^[0-9a-f]{32}$/;
const PRACTICE_PREFIX = "practice-"; // the id of a practice swap (lib/practice.js): the real routes and this set never take one
const BLOCK_S = 30;
const UNSTARTED_GRACE_S = 600; // R23-3: how long a swap that ended before it started stays "active" after the program first saw it end (a deposit may still be in a mempool)
// 0.4.1: what the folder of a swap that has not started may hold, and nothing else: the new-swap form's files, the Set up step's log start and empty folders, the program's audit log
const REMOVABLE_FILES = new Set(["run.json", "written-by.json", "vault-check.json", "board-slot.json", "ui-console.lock", "eth-deploy-block.txt"]);
// the swap's own wallet, made by the first steps before any swap file: its addresses and its sealed key files. The program cannot read the balance of a wallet before a swap file exists, so a folder
// with these is removed only when the person says no coins were sent to it (REMOVE_WHY.ack); a funding marker is a swap that began
const REMOVABLE_WALLET_FILE = "wallet-addresses.txt";
const REMOVABLE_WALLET_DIR = "wallet-setup";
const REMOVABLE_EMPTY_DIRS = new Set(["bob", "rec"]);
const REMOVABLE_AUDIT_FILES = new Set(["ui-audit.jsonl"]);
// the words of a refusal to remove a swap, fixed: the card shows them as they are
const REMOVE_WHY = Object.freeze({
  not_open: "This swap's folder is not open here, so it cannot be removed.",
  readonly: "This swap is open for reading only here (another window may hold it), so it cannot be removed.",
  running: "A step of this swap is running. Wait until it has ended.",
  began: "This swap has already begun, so it cannot be removed.",
  wallet: "This swap has been funded, so it cannot be removed.",
  offer: "An offer from this swap is still on the offers board, so it cannot be removed. Withdraw the offer first.",
  ack: "Say first that you have sent no coins to this swap's own address.",
  handover: "This swap is open on the offers board, so it cannot be removed.",
  folder: "This swap's folder holds more than a swap that has not started, so it cannot be removed.",
  record: "This swap's record cannot be read in full, so it cannot be removed.",
  lock: "This program does not hold this swap's folder any more, so it cannot be removed.",
  moved: "The swap's folder could not be moved, so nothing was removed.",
});
const SNAPSHOT_MS = 5000;
const SCAN_STALE_MS = 5000;
const NOID_DEC = /^(0|[1-9]\d{0,4})(\.\d{1,6})?$/; // up to five whole digits: the mainnet cap is 20,000 NOID
const ETH_DEC = /^(0|[1-9]\d{0,5})(\.\d{1,18})?$/;
const TOKEN_DEC = /^(0|[1-9]\d{0,5})(\.\d{1,6})?$/; // 6-decimal USDT/USDC (mainnet cap 2,500)
const GWEI_DEC = /^(0|[1-9]\d{0,3})(\.\d{1,9})?$/;
const WHOLE = /^[1-9]\d{0,15}$/;
const MAINNET_TIP_MAX_GWEI = runsettings.MAINNET_TIP_MAX_GWEI;
// the form field a run.json key is asked under (the others share their names)
const FORM_NAME = { amount_micronoid: "noid_amount", amount_wei: "eth_amount", eth_token_amount: "token_amount" };
const FORM_FIELDS = ["role", "profile", "contract_version", "eth_asset", "eth_token", "noid_amount", "eth_amount", "token_amount", "contract", "bob_noid", "bob_eth", "noid_payout", "eth_payout", "single_node_ok", "deploy_block", "hc_lead", "gas_price_gwei", "priority_fee_gwei"];
// phases in which the coins of each role are in a contract (spec I3): Alice from `funding_submitted`, Bob from `lock_submitted`, until an ended phase
const IN_CONTRACT = {
  alice: new Set(["funding_submitted", "funded", "funding_final", "lock_seen", "lock_final", "reveal_submitted", "revealed", "refund_submitted", "refund_included"]),
  bob: new Set(["lock_submitted", "locked", "secret_seen", "claim_submitted", "claim_included", "refund_submitted", "refund_mined"]),
};
const ALICE_PRE_LOCK_PHASES = new Set(["init", "created", "funding_submitted", "funded", "funding_final"]);

/** The board's pinned contracts: the settings' own table, with the profile's chain set to `pinFor` (the override when set, else the program's pin) when there is one. */
function boardPins(b, ps) {
  const pin = pinFor(b.profile, ps);
  const prof = Object.prototype.hasOwnProperty.call(PROFILES, b.profile) ? PROFILES[b.profile] : null;
  return pin && prof ? { ...b.pinned_htlc, [String(prof.chain)]: pin } : b.pinned_htlc;
}

// R3: the words of a wrong mixed case (the checksum of an Ethereum address), for the fields that hold a wallet address of a person
const CHECKSUM_WORDS = "The capitals and small letters of this address do not match its checksum, so a character is probably wrong. Copy it again from the wallet.";
const checksumProblem = (addr) => {
  const why = ethAddressProblem(addr);
  return why && /^the capital letters are not this address's checksum/.test(why) ? CHECKSUM_WORDS : why;
};

const bad = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});

function readSmallJson(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeNew(file, text) {
  fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
}

/** writeNew, flushed to the disk before it returns (a new swap's files outlive a power loss). */
function writeNewDurable(file, text) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Flushes a folder's entries (its new names) to the disk. Windows cannot open a folder for this (and makes renames durable itself), and
 * some file systems refuse it: those are skipped; any other failure throws.
 */
function fsyncDir(dir) {
  if (process.platform === "win32") return;
  let fd = null;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (e) {
    if (!(e && ["EINVAL", "ENOTSUP", "EISDIR", "EPERM", "EBADF"].includes(e.code))) throw e;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** A new swap's folder while it is being made (".new-<id>"): the scan skips it (its name starts with "."), the startup scan removes it. */
const NEW_DIR_PREFIX = ".new-";
const NEW_DIR_RE = /^\.new-[0-9a-f]{32}$/;

/** [x, y, z] of "x.y.z", or null. */
function versionTuple(v) {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
/** 1 when a > b, -1 when a < b, 0 when equal (both tuples). */
function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

/** A run lock that is not ours: every `verify` says no. A folder another process holds is shown, never acted on. */
class DeniedLock {
  constructor(file, why) {
    this.file = file;
    this.why = why;
    this.isLazy = false;
  }
  verify() {
    return { ok: false, why: this.why };
  }
  release() {}
}

const fmtTime = (unix, nowMs) => {
  const d = new Date(unix * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const same = new Date(nowMs).toDateString() === d.toDateString();
  return same ? `about ${hm}` : `about ${hm} on ${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]}`;
};

class SwapSet {
  constructor({ program, deps = {} }) {
    if (!program || typeof program.runsDir !== "string" || !path.isAbsolute(program.runsDir)) throw new Error("SwapSet: program.runsDir must be an absolute path");
    this.program = program;
    this.deps = deps;
    this.steps = deps.steps || null; // null: lib/steps, loaded by the executor
    this.now = deps.now || Date.now;
    this.hasher = createToolHasher();
    this.swaps = new Map(); // id -> Swap
    this.refusedFolders = [];
    this.lastScan = 0;
    this.hasScanned = false;
    this.watchesStarted = false;
    this.lastStake = null;
    this.onAtStake = typeof program.atStakeChanged === "function" ? (l) => program.atStakeChanged(l) : null;
    this.extraAtStake = typeof deps.extraAtStake === "function" ? deps.extraAtStake : null;
    this.stopped = false;
    this.settlement = createSettlement({ now: this.now, readReceipt: deps.readReceipt });
    this.backupMgr = createBackupManager({ program, now: this.now, homeDir: deps.homeDir });
    this.restorer = createRestorer({ program, swapSet: this, verifySwap: deps.verifySwap, readChainTick: typeof deps.readChainTick === "function" ? deps.readChainTick : createDefaultReadChainTick(program, { now: this.now, ...(deps.chainTickOpts || {}) }) || undefined, homeDir: deps.homeDir, now: this.now });
  }

  // ------------------------------------------------------------------------------------------------ program facts
  programSettings() {
    try {
      return typeof this.program.settings === "function" ? this.program.settings() : programsettings.load(this.program.dataDir);
    } catch {
      return null;
    }
  }

  vaultCheck() {
    try {
      const c = this.program.vault.keyCheck();
      return typeof c === "string" && /^[0-9a-f]{16}$/.test(c) ? c : null;
    } catch {
      return null;
    }
  }

  nodeGate() {
    let s = null;
    try {
      s = typeof this.program.nodeStatus === "function" ? this.program.nodeStatus() : null;
    } catch {
      s = null;
    }
    return s && s.noid && s.noid.ok_since_start === true ? { ok: true, why: null } : { ok: false, why: "waiting until the Parano1d node has answered since the program started" };
  }

  // ------------------------------------------------------------------------------------------------ opening folders
  scan() {
    const isStartupScan = !this.hasScanned;
    const opened = [];
    const refused = [];
    let names = [];
    try {
      names = fs.readdirSync(this.program.runsDir);
    } catch {
      names = [];
    }
    for (const name of names.sort()) {
      // a folder a crash left half made (nothing in it was ever used: the swap key is made only once the folder has its name)
      if (isStartupScan && NEW_DIR_RE.test(name)) {
        this.removeNew(path.join(this.program.runsDir, name));
        continue;
      }
      if (name.startsWith(".")) continue; // .ended and the like: never a swap
      if (name.startsWith(PRACTICE_PREFIX)) continue; // a practice swap lives in memory only (lib/practice.js): a folder of that name is never opened, listed or refused
      let startupSeeded = isStartupScan;
      if (this.swaps.has(name)) {
        const s = this.swaps.get(name);
        if (s.refused && !s.runner) {
          // a refused folder is looked at again: the reason may be gone (the vault is open now, a newer program was installed)
          startupSeeded = s.startupSeeded !== false;
          this.swaps.delete(name);
        } else continue;
      }
      if (!ID_RE.test(name)) {
        refused.push({ folder: name.slice(0, 80), why: "not a swap folder of this program (its name is not a swap id)" });
        continue;
      }
      const r = this.open(name, { startupSeeded });
      if (r.ok) opened.push(name);
      else refused.push({ folder: name, why: r.why });
    }
    this.refusedFolders = refused;
    this.lastScan = this.now();
    this.hasScanned = true;
    return { opened, refused };
  }

  scanIfStale(ms = SCAN_STALE_MS) {
    if (this.now() - this.lastScan >= ms) this.scan();
  }

  refuseFolder(name, why, dir, { startupSeeded = true } = {}) {
    const swap = { id: name, dir, runner: null, refused: why, readOnly: true, createdAt: this.createdAt(dir), startupSeeded: startupSeeded !== false };
    this.swaps.set(name, swap);
    return { ok: false, why };
  }

  createdAt(dir) {
    try {
      const st = fs.statSync(dir);
      return Math.floor((st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) / 1000);
    } catch {
      return 0;
    }
  }

  /** Opens one run folder. Returns { ok:true, swap } or { ok:false, why } (the folder is then kept in the set as a refused entry, without a runner). */
  open(name, { startupSeeded = true } = {}) {
    if (typeof name === "string" && name.startsWith(PRACTICE_PREFIX)) return { ok: false, why: "a practice swap is not a swap" };
    const dir = path.join(this.program.runsDir, name);
    const seedOpt = { startupSeeded };
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch {
      return { ok: false, why: "the folder cannot be read" };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return this.refuseFolder(name, "not a plain folder", dir, seedOpt);
    const slot = readSlot(dir);
    const hasRunJson = fs.existsSync(path.join(dir, runsettings.FILE));
    if (!slot && !hasRunJson) return this.refuseFolder(name, "no run.json: this is not a swap folder of this program", dir, seedOpt);
    if (slot && slot.run_id !== name) return this.refuseFolder(name, "its board slot file names another run id: import it", dir, seedOpt);
    let loaded = null;
    let loadErr = null;
    if (hasRunJson) {
      try {
        loaded = runsettings.load(dir);
      } catch (e) {
        loadErr = e;
      }
    }
    let readOnly = null; // a reason when the folder is opened for reading only
    if (loaded) {
      if (loaded.run_id !== name) return this.refuseFolder(name, "named differently from its run id: import it", dir, seedOpt);
      if (slot && slot.role !== loaded.role) return this.refuseFolder(name, "its board slot and its run.json name different roles", dir, seedOpt);
    } else if (hasRunJson) {
      // production, unreadable or not passing its schema: shown, every action refused (the settings source says why for each)
      readOnly = runsettings.productionReason(dir) || "run.json cannot be used";
      void loadErr;
    }
    if (!readOnly) {
      // written-by.json: a newer program's folder is not touched
      const wb = readSmallJson(path.join(dir, "written-by.json"));
      const mine = versionTuple(this.program.version);
      const theirs = wb && wb.v === 1 ? versionTuple(wb.program_version) : null;
      if (!mine) return this.refuseFolder(name, "the program's own version is not readable", dir, seedOpt);
      if (!theirs) return this.refuseFolder(name, "no usable written-by.json: not made by this program, import it", dir, seedOpt);
      if (cmpVersion(theirs, mine) > 0) return this.refuseFolder(name, "made by a newer version of this program: update the program", dir, seedOpt);
      if (cmpVersion(theirs, mine) < 0) {
        try {
          fs.writeFileSync(path.join(dir, "written-by.json"), `${JSON.stringify({ v: 1, program_version: this.program.version })}\n`, { mode: 0o600 });
        } catch {
          /* the old version stays written; the folder still opens */
        }
      }
      // vault-check.json: made by this installation
      const key = this.vaultCheck();
      if (!key) return this.refuseFolder(name, "the program's key store is not open, so this folder cannot be checked yet", dir, seedOpt);
      const vc = readSmallJson(path.join(dir, "vault-check.json"));
      if (!vc || vc.v !== 1 || vc.check !== key) return this.refuseFolder(name, "made by another installation: restore its recovery code", dir, seedOpt);
    }
    const pub = path.join(dir, "pub");
    try {
      fs.mkdirSync(pub, { recursive: true, mode: 0o700 });
      // a link in its place would put the audit log outside the folder (mkdir follows it)
      if (!fs.lstatSync(pub).isDirectory()) throw new Error("pub is not a plain folder");
    } catch {
      return this.refuseFolder(name, "the folder's pub/ cannot be made, or it is a link or a file", dir, seedOpt);
    }
    // the folder guard (owner-only access): a folder that fails it is shown, every action is refused by the executor's check
    // the run lock: a folder another process holds is read-only
    let runLock;
    let lockWhy = null;
    const role = loaded ? loaded.role : slot ? slot.role : null;
    try {
      runLock = RunLock.acquire(dir, { role });
    } catch (e) {
      lockWhy = "another console holds this run folder (a terminal console?): it is read-only here";
      runLock = new DeniedLock(path.join(dir, "ui-console.lock"), lockWhy);
      void e;
    }
    const swap = { id: name, dir, pub, slot, runLock, refused: readOnly || lockWhy, readOnly: !!(readOnly || lockWhy), createdAt: this.createdAt(dir), stepping: false, lastError: null, lastKinds: null };
    const source = createRunJsonSource({ dir });
    swap.settingsSource = source;
    swap.audit = new AuditLog(pub, { role: role || "program", now: this.now });
    const guardCache = { at: 0, v: null };
    swap.folderGuard = () => {
      const at = this.now();
      if (guardCache.v && at - guardCache.at < 10 * 1000) return guardCache.v;
      let v;
      try {
        v = this.program.folderGuard(dir);
      } catch {
        v = { ok: false, why: "the folder check could not be made" };
      }
      guardCache.at = at;
      guardCache.v = v;
      return v;
    };
    swap.executor = createStepExecutor({ program: this.program, swap: { id: name, dir, settingsSource: source, audit: swap.audit, slotRole: () => source.slotRole(), producerAck: () => (swap.autopilot && typeof swap.autopilot.producerAckPermille === "function" ? swap.autopilot.producerAckPermille() : null) }, steps: this.steps, now: this.now, watchOpts: this.deps.watchOpts });
    try {
      swap.runner = new ActionRunner({ runDirs: [dir, pub] }, { audit: swap.audit, runLock, executor: swap.executor, settingsSource: source, program: this.program, toolHasher: this.hasher, nodeGate: () => this.nodeGate(), exec: this.deps.exec, spawnDetached: this.deps.spawnDetached, now: this.now, pollWatch: false });
    } catch (e) {
      try {
        runLock.release();
      } catch {
        /* nothing */
      }
      return this.refuseFolder(name, `the folder cannot be opened (${String((e && e.message) || "error").slice(0, 120)})`, dir, seedOpt);
    }
    swap.autopilot = new Autopilot(swap.runner);
    // the first steps that send nothing (the setup chain, the check line) and the watch under rule W: for every swap with a runner; a board slot's setup is the board host's own,
    // a v2 take's (taker-v2.json, written before this open) the take's own (lib/board/taker-v2-program.js): one writer of the swap key and the join
    swap.firstSteps = new FirstSteps({ runner: swap.runner, executor: swap.executor, dir, settingsSource: source, board: !!slot, take: !!takerOrigin.readOrigin(dir), now: this.now });
    swap.runner.firstSteps = swap.firstSteps;
    swap.board = null;
    swap.boardError = null;
    if (slot && !readOnly && !lockWhy) this.buildBoard(swap);
    // the folder guard is read now so that a failing guard shows at once
    const g = swap.folderGuard();
    if (g && g.ok !== true && !swap.refused) swap.refused = `this folder is not private to you: ${g.why || "its access rules are not owner-only"}`;
    swap.snapshot = null;
    this.seedKinds(swap, seedOpt);
    this.swaps.set(name, swap);
    return { ok: true, swap };
  }

  /** The board host of a board slot (settings from the program settings, keys sealed by the vault). A failure is kept as `boardError`; the swap stays. */
  buildBoard(swap) {
    const role = swap.slot.role;
    const ps = this.programSettings();
    if (!ps) {
      swap.boardError = "the program settings cannot be read";
      return;
    }
    try {
      const b = ps.board;
      let invite = null;
      try {
        invite = typeof this.program.vault.inviteSecret === "function" ? this.program.vault.inviteSecret() : null;
      } catch {
        invite = null;
      }
      const settings = {
        profile: b.profile,
        relays: b.relays,
        // the program's own contract for the network (the one pin), unless the settings name another one for that chain
        pinned_htlc: boardPins(b, ps),
        noid_payout: role === "alice" ? ps.noid_payout : ps.noid_payout || undefined,
        bob_noid: role === "bob" ? ps.bob_noid : undefined,
        eth_payout: ps.eth_payout,
        lead_blocks: b.lead_blocks,
        fund_k: b.fund_k === null ? undefined : b.fund_k,
        reserve_wei: b.reserve_wei === null ? undefined : b.reserve_wei,
        contract_version: b.contract_version,
        invite_secret: invite || undefined,
        allow_public: b.allow_public,
        allow_local_test: b.allow_local_test,
        min_pow_bits: b.min_pow_bits,
        // the board reads the tip from a node on this machine only; with remote Parano1d nodes it has none (the board is test-only and local-node-only)
        noid_rpc: ps.noid_mode === "remote" ? undefined : ps.noid_rpc,
      };
      let sealer = null;
      try {
        sealer = this.program.vault.boardSealer(swap.id);
      } catch {
        sealer = null;
      }
      const host = new BoardHost({
        actions: swap.runner,
        autopilot: swap.autopilot,
        role,
        settings,
        deps: { ...(this.deps.boardDeps || {}), boardSealer: sealer, runId: swap.id, runJsonBase: (profile) => this.runJsonBase(ps, profile) },
      });
      host.start();
      swap.board = host;
    } catch (e) {
      swap.boardError = String((e && e.message) || "the board cannot start").slice(0, 200);
      swap.board = null;
    }
  }

  /** The node, fee and time keys of a run.json that come from the program settings for a profile; the rest are runsettings.DEFAULTS. */
  runJsonBase(ps, profile) {
    const eth = ps.eth[profile];
    if (!eth || !eth.rpc) throw new Error("no settings for this profile");
    // Remote Parano1d mode (an explicit opt-in): the two public https:// nodes; a remote setup that fails its rules makes no swap (never a quiet fall back to the local node)
    const noid = programsettings.effectiveNoid(ps);
    if (!noid) throw new Error("the remote Parano1d nodes are not set up correctly");
    return {
      noid_rpc: noid.noid_rpc,
      noid_rpc2: noid.noid_rpc2,
      noid_rpc2_remote: noid.noid_rpc2_remote,
      eth_rpc: eth.rpc,
      eth_rpc2: eth.rpc2,
      eth_rpc2_remote: ps.eth_rpc2_remote && eth.rpc2 !== null,
      rpc_timeout_s: ps.rpc_timeout_s,
      alert_url: ps.alert_url,
      single_node_ok: false,
      gas_price_gwei: null,
      priority_fee_gwei: null,
      deploy_block: null,
      eth_start_margin: runsettings.ethStartMarginFor(profile),
      lock_precheck_timeout_s: null,
    };
  }

  get(id) {
    return typeof id === "string" && ID_RE.test(id) ? this.swaps.get(id) || null : null;
  }

  // ------------------------------------------------------------------------------------------------ what a swap shows
  /** The run folder read (a few files), kept SNAPSHOT_MS (5 s). */
  runOf(swap) {
    const at = this.now();
    if (swap.snapshot && at - swap.snapshot.at < SNAPSHOT_MS) return swap.snapshot.run;
    let run = null;
    try {
      run = readRun([swap.dir, swap.pub], Math.floor(at / 1000));
    } catch {
      run = null;
    }
    swap.snapshot = { at, run };
    return run;
  }

  swapFileOf(swap, role) {
    if (role !== "alice" && role !== "bob") return false;
    try {
      fs.lstatSync(role === "alice" ? path.join(swap.dir, "alice.swap.json") : path.join(swap.dir, "bob", "bob.swap.json"));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The audit of a swap as the reading of an unstarted swap needs it: the records and whether the chain of lines verifies. The whole file is read and verified only when its size or time changed
   * (the swap's own lines are a few hundred short ones, but facts() runs several times per poll); otherwise the last answer is returned. `{ audit: null, auditOk: false }` when it cannot be read.
   */
  auditOf(swap) {
    try {
      if (!swap.audit || typeof swap.audit.all !== "function") return { audit: null, auditOk: false };
      let key = null;
      try {
        const st = swap.audit.file ? fs.statSync(swap.audit.file) : null;
        key = st ? `${st.size}|${st.mtimeMs}` : null;
      } catch {
        key = null;
      }
      if (key !== null && swap.auditCache && swap.auditCache.key === key) return swap.auditCache.value;
      const audit = swap.audit.all();
      let ok = false;
      try {
        ok = typeof swap.audit.verify === "function" ? swap.audit.verify().ok === true : true;
      } catch {
        ok = false;
      }
      const value = { audit, auditOk: ok };
      swap.auditCache = key === null ? null : { key, value };
      return value;
    } catch {
      return { audit: null, auditOk: false };
    }
  }

  /**
   * R23-3: a swap that never started (lib/unstarted.js): the window to start closed for good by the tick's own words, nothing of this side on a chain, no approval in force. null when it is not one.
   * Reads only; never throws.
   */
  unstartedOf(swap, role, run, tick) {
    try {
      if (!swap.runner || !candidate(role, tick)) return null;
      let approvalOn = true;
      try {
        approvalOn = !!swap.autopilot.approvalState(role, run).in_force;
      } catch {
        approvalOn = true;
      }
      const { audit, auditOk } = this.auditOf(swap);
      let status = null;
      try {
        const w = swap.runner.walletView(run);
        status = w && w.roles && w.roles[role] ? w.roles[role].status : null;
      } catch {
        status = null;
      }
      let lockRecord = false;
      try {
        lockRecord = role === "bob" && fs.existsSync(path.join(swap.dir, "bob", "bob.swap.json.lock-sent"));
      } catch {
        lockRecord = true;
      }
      // the age of the tick by its own clock, else its file's time (as the page's view model reads it)
      const mtime = run && run.roles && run.roles[role] && typeof run.roles[role].tick_mtime === "number" ? run.roles[role].tick_mtime : null;
      const tickAt = tick && typeof tick.now === "number" && Number.isFinite(tick.now) ? tick.now : mtime;
      const tickAgeS = tickAt === null ? null : this.now() / 1000 - tickAt;
      return unstarted({ role, tick, tickAgeS, approvalOn, fundedMarker: role === "alice" && !!swap.runner.walletMarker("wallet-funded.marker"), lockRecord, audit, auditOk, mayHaveSent: swap.runner.mayHaveSentIds().length, status });
    } catch {
      return null;
    }
  }

  /** Facts of one swap: role, settings, swap file, phase, active, in_contract, needs_you, until. Never throws. */
  facts(swap) {
    const f = { swap: swap.id, network: null, profile: null, role: null, settings: null, asset: null, token: null, token_decimals: null, issuer: null, quote_amount: null, label: "", give: null, get: null, phase: null, active: false, in_contract: false, needs_you: false, needs_own: false, late_claim: false, ended: false, unstarted: false, until_unix: null, until_text: null, refused: swap.refused || null, created_at: swap.createdAt || 0 };
    if (!swap.runner) {
      f.label = "A folder this program did not open";
      return f;
    }
    try {
      const l = swap.settingsSource.load();
      const s = l.ok ? l.settings : null;
      f.settings = s;
      f.profile = s ? s.profile : null;
      f.network = s ? (MAINNET_PROFILES.has(s.profile) ? "mainnet" : "test") : null;
      f.role = s ? s.role : swap.slot ? swap.slot.role : null;
      if (s) {
        const isErc20 = s.v === 2 || isErc20Asset(s.eth_asset);
        const asset = isErc20 ? s.eth_asset : nativeAssetOf(s.profile);
        const tokenDecimals = isErc20 ? erc20DecimalsOf(s.profile) : null;
        const quote = isErc20 ? intToDecimal(s.eth_token_amount, tokenDecimals) : weiToDec(s.amount_wei);
        const quoteCoin = asset.toLowerCase();
        const spec = assetSpecFor(s.profile, asset);
        f.asset = asset;
        f.token = isErc20 ? s.eth_token : null;
        f.token_decimals = tokenDecimals;
        f.issuer = spec ? spec.issuer : asset === "USDT" ? "Tether" : asset === "USDC" ? "Circle" : null;
        f.quote_amount = quote;
        const noid = microToDec(s.amount_micronoid);
        f.label = s.role === "alice" ? `You sell ${noid} NOID for ${quote} ${asset}` : `You sell ${quote} ${asset} for ${noid} NOID`;
        // the two halves the label is made from, for the list's pair: what the person gives and what they get, each with its coin
        f.give = s.role === "alice" ? { text: noid, coin: "noid" } : { text: quote, coin: quoteCoin };
        f.get = s.role === "alice" ? { text: quote, coin: quoteCoin } : { text: noid, coin: "noid" };
      } else f.label = swap.slot ? "Board offer (not agreed yet)" : "A swap this program cannot read";
      const hasFile = this.swapFileOf(swap, f.role);
      const run = this.runOf(swap);
      const tick = run && run.roles && f.role && run.roles[f.role] ? run.roles[f.role].tick : null;
      f.phase = tick && typeof tick.phase_after === "string" ? tick.phase_after : null;
      f.ended = !!(f.role && f.phase && (ENDED_PHASES[f.role] || []).includes(f.phase));
      // R23-3: a swap whose window to start has closed, with nothing of this side anywhere, is over for the list; with a deposit in its wallet or key it is not (it needs the person), and with no clean
      // reading of the wallet the page says so on the card and the row stays as it was. It is not "ended" for the notifications or the board: the swap file does not say so.
      const un = hasFile && !f.ended ? this.unstartedOf(swap, f.role, run, tick) : null;
      // a short grace after the program first sees the end: a deposit that is still in a mempool is not seen on a chain yet, so for UNSTARTED_GRACE_S the swap stays "active" (the quit guard and the
      // keep-awake stay on, the row stays where it was); the card already says it ended
      if (un && un.holds === "nothing") {
        if (typeof swap.unstartedSince !== "number") swap.unstartedSince = this.now();
      } else swap.unstartedSince = null;
      f.unstarted = !!(un && un.holds === "nothing" && this.now() - swap.unstartedSince >= UNSTARTED_GRACE_S * 1000);
      f.active = hasFile && !f.ended && !f.unstarted;
      const marker = f.role === "alice" && !!swap.runner.walletMarker("wallet-funded.marker");
      f.in_contract = f.active && (marker || (f.phase !== null && !!IN_CONTRACT[f.role] && IN_CONTRACT[f.role].has(f.phase)));
      // needs the person: an autopilot stop, or a spend that may have been sent and has no later clean result (this process's jobs)
      let needs = false;
      try {
        needs = swap.autopilot.needViews(f.role).length > 0;
      } catch {
        needs = false;
      }
      // a swap that is over has nothing left to send: an old "may have been sent" line of its audit log does not make it need the person
      if (!needs && !f.ended) needs = swap.runner.mayHaveSentIds().length > 0;
      // Bob's late claim (R5) is a need of its own: it raises "needs you" and its own alarm
      try {
        f.late_claim = f.role === "bob" && !!swap.autopilot.lateClaim();
      } catch {
        f.late_claim = false;
      }
      // coins in the swap's own wallet or key of a swap that ended before it started are the person's: the row says so AND the notification goes out (a late deposit into a dead swap is the case)
      if (un && un.holds === "funds") needs = true;
      f.needs_own = !!needs;
      f.needs_you = !!needs || f.late_claim;
      // until when the coins are in play: Alice D (a height, as the page counts it: 30 s a block from the tick's tip), Bob T_reveal
      if (f.active && f.role === "alice" && run && run.terms && typeof run.terms.deadline_height === "number" && tick && tick.noid && typeof tick.noid.tip === "number" && typeof tick.now === "number") {
        f.until_unix = tick.now + Math.max(0, run.terms.deadline_height - tick.noid.tip) * BLOCK_S;
      } else if (f.active && f.role === "bob" && tick) {
        const lock = tick.eth && tick.eth.lock;
        let t = lock && Number.isFinite(Number(lock.timelock)) ? Number(lock.timelock) : null;
        if (t === null && tick.intent && tick.intent.intent && tick.intent.intent.params && Number.isFinite(Number(tick.intent.intent.params.t_reveal))) t = Number(tick.intent.intent.params.t_reveal);
        if (t !== null) f.until_unix = t;
      }
      // the list says the card's own "back by about" time (the same function), not the bare moment the coins stay in play until
      const fin = s && launchfacts.PROFILES[s.profile] ? launchfacts.PROFILES[s.profile].eth_finality_s : null;
      const back = f.until_unix !== null ? needtext.backFrom(f.role, f.until_unix, fin) : null;
      f.until_text = back !== null ? `back by ${fmtTime(back, this.now())}` : null;
    } catch {
      /* a facts read never throws: what could not be read stays null */
    }
    return f;
  }

  summary(swap) {
    const f = this.facts(swap);
    const erc20 = isErc20Asset(f.asset) ? { token: f.token, token_decimals: f.token_decimals, issuer: f.issuer, quote_amount: f.quote_amount } : {};
    return { swap: f.swap, network: f.network, profile: f.profile, role: f.role, asset: f.asset, ...erc20, label: f.label, give: f.give, get: f.get, phase: f.phase, active: f.active, in_contract: f.in_contract, needs_you: f.needs_you, until_text: f.until_text, refused: f.refused, created_at: f.created_at, unstarted: f.unstarted };
  }

  list() {
    return [...this.swaps.values()].map((s) => this.summary(s)).sort((a, b) => (b.created_at - a.created_at) || (a.swap < b.swap ? -1 : 1));
  }

  atStake() {
    const out = [];
    for (const swap of this.swaps.values()) {
      const f = this.facts(swap);
      if (!f.settings || (f.role !== "alice" && f.role !== "bob")) continue;
      const isErc20 = isErc20Asset(f.asset);
      const coins = isErc20
        ? { noid_micronoid: f.role === "alice" ? f.settings.amount_micronoid : null, eth_wei: null, asset: f.asset, token: f.token, token_decimals: f.token_decimals, token_amount: f.role === "bob" ? f.settings.eth_token_amount : null }
        : { noid_micronoid: f.role === "alice" ? f.settings.amount_micronoid : null, eth_wei: f.role === "bob" ? f.settings.amount_wei : null, asset: f.asset };
      out.push({
        swap_id: swap.id,
        profile: f.profile,
        role: f.role,
        asset: f.asset,
        ...(isErc20 ? { token_decimals: f.token_decimals } : {}),
        phase: f.phase,
        active: f.active,
        in_contract: f.in_contract,
        coins,
        until_unix: f.until_unix,
        until_text: f.until_text,
        needs_you: f.needs_you,
      });
    }
    if (this.extraAtStake) {
      try {
        const extra = this.extraAtStake();
        if (Array.isArray(extra)) {
          for (const item of extra) {
            if (item && typeof item === "object" && typeof item.swap_id === "string") out.push(item);
          }
        }
      } catch {
        /* an extra at-stake source cannot break SwapSet.atStake or the timer */
      }
    }
    return out.sort((a, b) => (a.swap_id < b.swap_id ? -1 : a.swap_id > b.swap_id ? 1 : 0));
  }

  /** What `needs_you`, `done`, and phase looked like at the start: startup-seeded swaps send no notification for states already present on boot, while swaps created during the session notify on their first observed milestone tick. */
  seedKinds(swap, { startupSeeded = true } = {}) {
    const f = this.facts(swap);
    swap.lastKinds = {
      needs_you: f.needs_own,
      late_claim: f.late_claim,
      ended: f.ended,
      phase: typeof f.phase === "string" ? f.phase : null,
      startupSeeded: startupSeeded !== false,
    };
  }

  emitStake() {
    if (!this.onAtStake) return;
    let list;
    try {
      list = this.atStake();
    } catch {
      return;
    }
    const text = JSON.stringify(list);
    if (text === this.lastStake) return;
    this.lastStake = text;
    try {
      this.onAtStake(list);
    } catch {
      /* the shell's handler cannot stop the timer */
    }
  }

  notifyChanges() {
    if (typeof this.program.notify !== "function") return;
    for (const swap of this.swaps.values()) {
      if (!swap.runner || !swap.lastKinds) continue;
      const f = this.facts(swap);
      const prevPhase = typeof swap.lastKinds.phase === "string" ? swap.lastKinds.phase : null;
      const wasStartupSeeded = swap.lastKinds.startupSeeded !== false;
      const nextPhase = typeof f.phase === "string" ? f.phase : prevPhase;
      const phaseChanged = typeof f.phase === "string" && f.phase !== prevPhase && (prevPhase !== null || !wasStartupSeeded);
      const emit = (kind) => {
        try {
          this.program.notify(kind, swap.id);
        } catch {
          /* a notification cannot stop the timer */
        }
      };
      if (f.needs_own && !swap.lastKinds.needs_you) emit("needs_you");
      if (f.late_claim && !swap.lastKinds.late_claim) emit("alarm");
      if (f.ended && !swap.lastKinds.ended) emit("done");
      if (phaseChanged) {
        if (f.role === "bob" && f.phase === "funded") emit("counterparty_funded");
        else if (
          f.role === "alice" &&
          (f.phase === "lock_seen" || (f.phase === "lock_final" && (prevPhase === null || ALICE_PRE_LOCK_PHASES.has(prevPhase))))
        ) {
          emit("counterparty_locked");
        } else if (f.role === "bob" && f.phase === "secret_seen") emit("secret_revealed");
      }
      swap.lastKinds = {
        needs_you: f.needs_own,
        late_claim: f.late_claim,
        ended: f.ended,
        phase: nextPhase,
        startupSeeded: nextPhase === null ? wasStartupSeeded : false,
      };
    }
  }

  // ------------------------------------------------------------------------------------------------ the timer
  /** At program start, after the vault is ready: the watch loop of every swap that has a swap file and is not over. */
  maybeStartWatches() {
    if (this.watchesStarted) return;
    let ready = false;
    try {
      ready = this.program.vault.ready().ok === true;
    } catch {
      ready = false;
    }
    if (!ready) return;
    this.watchesStarted = true;
    this.scan(); // the folders that could not be checked while the vault was closed are looked at now
    for (const swap of this.swaps.values()) {
      if (!swap.runner || swap.readOnly) continue;
      const f = this.facts(swap);
      if (!f.active) continue;
      try {
        const pre = swap.executor.precheck({ id: `tick-${f.role}`, group: "tick", role: f.role }, { sender: false });
        if (!pre.ok) {
          try {
            swap.audit.append({ action: "watch", role: f.role, phase: "note", result: `watch loop not started: ${pre.tag}` });
          } catch {
            /* the note stands without its line */
          }
          continue;
        }
        // rule W (lib/firststeps.js): a loop that only reads, until the engine's decision may be recorded
        let wanted = "read";
        try {
          wanted = wantedFor(swap.runner, f.role, swap.runner.readRunFn(swap.runner.cfg.runDirs, Math.floor(this.now() / 1000)), this.now());
        } catch {
          wanted = "read";
        }
        const r = swap.executor.watchStart({ mode: wanted });
        if (r.started) swap.audit.append({ action: "watch", role: f.role, phase: "note", result: "watch loop started at program start" });
      } catch {
        /* the autopilot or a click starts it later */
      }
    }
  }

  isEndedAndSwept(swap, tick) {
    if (!swap || !swap.runner || !tick || typeof tick.phase_after !== "string") return false;
    const role = swap.settingsSource ? swap.settingsSource.role() : null;
    if (role !== "alice" && role !== "bob") return false;
    if (!(ENDED_PHASES[role] || []).includes(tick.phase_after)) return false;
    const loaded = swap.settingsSource ? swap.settingsSource.load() : null;
    const s = loaded && loaded.ok ? loaded.settings : null;
    const isErc20 = !!(s && (s.v === 2 || isErc20Asset(s.eth_asset)));
    const tokenSwept = !isErc20 || (typeof swap.runner.tokenSweptOrZero === "function" ? swap.runner.tokenSweptOrZero(role).ok : !!swap.runner.walletMarker(`wallet-swept-token-${role}.marker`));
    const ethSwept = !!swap.runner.walletMarker(`wallet-swept-eth-${role}.marker`);
    // A 0-confirmation NOID sweep submission does not halt backups; require confirmed final NOID sweep.
    const noidSwept = role === "bob" || BS.isNoidSweepConfirmed(swap.dir);
    return tokenSwept && ethSwept && noidSwept;
  }

  backupStatus(swap, role, run, tick) {
    try {
      const tk = tick || (run && run.roles && role && run.roles[role] ? run.roles[role].tick || null : null);
      return this.backupMgr.statusOf(swap, { tick: tk, endedAndSwept: this.isEndedAndSwept(swap, tk) });
    } catch {
      return null;
    }
  }

  async saveBackup(swap, opts = {}) {
    const run = swap && swap.runner ? this.runOf(swap) : null;
    const role = swap && swap.settingsSource ? swap.settingsSource.role() : null;
    const tick = run && run.roles && role && run.roles[role] ? run.roles[role].tick || null : null;
    return this.backupMgr.save(swap, { ...opts, tick });
  }

  async updateBackup(swap) {
    const run = swap && swap.runner ? this.runOf(swap) : null;
    const role = swap && swap.settingsSource ? swap.settingsSource.role() : null;
    const tick = run && run.roles && role && run.roles[role] ? run.roles[role].tick || null : null;
    return this.backupMgr.update(swap, { tick });
  }

  async restoreBackup(opts = {}) {
    return this.restorer.restore(opts);
  }

  /** Populates `first_read` in restored.json on the first good tick with both chain tips. */
  noteRestoredFirstRead(swap, tick) {
    if (!swap || !tick) return;
    const rec = readRestoredMarker(swap.dir);
    if (!rec || rec.first_read) return;
    const noidTip = tick.noid && Number.isSafeInteger(tick.noid.tip) ? tick.noid.tip : null;
    const ethBlock = tick.eth && Number.isSafeInteger(tick.eth.latest_block) ? tick.eth.latest_block : null;
    if (noidTip !== null && ethBlock !== null) {
      try {
        writeRestoredMarker(swap.dir, { ...rec, first_read: { noid_tip: noidTip, eth_block: ethBlock, at: new Date(this.now()).toISOString() } });
      } catch {
        /* try again on next tick */
      }
    }
  }

  /** One pass for every swap (the server's 3 s timer). Never throws. */
  tick() {
    if (this.stopped) return;
    try {
      this.maybeStartWatches();
    } catch {
      /* tried again */
    }
    for (const swap of [...this.swaps.values()]) {
      if (!swap.runner || swap.readOnly || swap.stepping) continue;
      swap.stepping = true;
      try {
        const bTick = (() => {
          try {
            const r = this.runOf(swap);
            const role = swap.settingsSource ? swap.settingsSource.role() : null;
            return r && r.roles && role && r.roles[role] ? r.roles[role].tick || null : null;
          } catch {
            return null;
          }
        })();
        const endedAndSwept = this.isEndedAndSwept(swap, bTick);
        const hasRunningJob = !!(
          swap.runner.busy ||
          (swap.executor && typeof swap.executor.watchStatus === "function" && swap.executor.watchStatus().running)
        );
        if (endedAndSwept && !hasRunningJob) {
          // Terminal and fully swept with no active job or watch loop: avoid polling wallets/autopilot/supervise every 3 s.
          if (swap.board) swap.board.step();
          const pRefresh = this.backupMgr.maybeRefresh(swap, { tick: bTick, endedAndSwept: true });
          if (pRefresh && typeof pRefresh.catch === "function") pRefresh.catch(() => {});
          this.noteRestoredFirstRead(swap, bTick);
        } else {
          swap.runner.walletPoll();
          swap.firstSteps.step();
          if (swap.board) swap.board.step();
          swap.autopilot.step();
          swap.executor.supervise().catch(() => {});
          // Fire-and-forget async single-flight backup refresh (never awaited, never blocks the 3 s timer)
          const pRefresh = this.backupMgr.maybeRefresh(swap, { tick: bTick, endedAndSwept });
          if (pRefresh && typeof pRefresh.catch === "function") pRefresh.catch(() => {});
          this.noteRestoredFirstRead(swap, bTick);
        }
      } catch (e) {
        swap.lastError = String((e && e.code) || "error").slice(0, 24);
      } finally {
        swap.stepping = false;
      }
    }
    try {
      this.noteSettled();
    } catch {
      /* tried again */
    }
    try {
      this.retireEndedSlots();
      this.notifyChanges();
      this.emitStake();
    } catch {
      /* tried again */
    }
  }

  /** R7: once per swap, when its phase is `done`, an audit note with the time of the change to done (or that the time is not known), and (L5) the record of its payout addresses in the history. Reads and writes one audit line; sends nothing. */
  noteSettled() {
    for (const swap of this.swaps.values()) {
      if (!swap.runner || swap.readOnly || swap.settledDone) continue;
      const role = swap.settingsSource.role();
      if (role !== "alice" && role !== "bob") continue;
      const run = this.runOf(swap);
      const tick = run && run.roles && run.roles[role] ? run.roles[role].tick : null;
      if (!tick || tick.phase_after !== "done") continue;
      swap.settledDone = true;
      // R3 / L5: the person's own addresses of a settled swap go into the sealed history (idempotent per swap; never throws, never waits for the storage)
      try {
        const l = swap.settingsSource.load();
        if (l && l.ok) void payoutHistory.record(this.program, swap.id, l.settings);
      } catch {
        /* the history is a check against slips, never a gate */
      }
      const text = this.settlement.settledNote({ role, run, audit: swap.audit });
      if (text) {
        try {
          swap.audit.append({ action: "settlement", role, phase: "note", result: text });
        } catch {
          swap.settledDone = false; // the line could not be written: tried again
        }
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ board slots
  /** Has this slot's handover ended (stopped or finished)? */
  slotDone(swap) {
    const hs = swap.board && swap.board.hs;
    return !!(hs && (hs.stopped || hs.finished));
  }

  /** The one slot that is open (a board slot whose handover has not ended and whose swap is not over), or null. */
  slotSwap() {
    for (const swap of this.swaps.values()) {
      if (!swap.slot || !swap.runner || swap.readOnly) continue;
      if (swap.board && this.slotDone(swap)) continue;
      if (!swap.board && swap.boardError && this.swapFileOf(swap, swap.slot.role)) continue;
      const f = this.facts(swap);
      if (f.ended) continue;
      return swap;
    }
    return null;
  }

  /** A slot that has made nothing yet: no offer, no run.json, no swap file, no wallet. */
  isIdleSlot(swap) {
    return !!(swap.slot && (!swap.board || !swap.board.hs) && !fs.existsSync(path.join(swap.dir, runsettings.FILE)) && !this.swapFileOf(swap, swap.slot.role) && !this.hasWallet(swap));
  }

  hasWallet(swap) {
    return ["wallet-addresses.txt", "wallet-setup", "wallet-funded.marker"].some((n) => fs.existsSync(path.join(swap.dir, n)));
  }

  /** Moves a folder into runs/.ended/ (never deletes it) and forgets it. */
  retire(swap) {
    try {
      if (swap.board) swap.board.stop();
    } catch {
      /* closing */
    }
    try {
      swap.runLock.release();
    } catch {
      /* closing */
    }
    this.swaps.delete(swap.id);
    const ended = path.join(this.program.runsDir, ".ended");
    try {
      fs.mkdirSync(ended, { recursive: true, mode: 0o700 });
      fs.renameSync(swap.dir, path.join(ended, swap.id));
    } catch {
      return false;
    }
    return true;
  }

  /** A slot whose handover was cancelled before any swap file or wallet exists ends and leaves the list (the folder is moved to runs/.ended/). */
  retireEndedSlots() {
    for (const swap of [...this.swaps.values()]) {
      if (!swap.slot || !swap.board || !this.slotDone(swap)) continue;
      if (this.swapFileOf(swap, swap.slot.role) || this.hasWallet(swap)) continue;
      if (swap.runner.busy) continue;
      this.retire(swap);
    }
  }

  // ------------------------------------------------------------------------------------------------ removing a swap that never began (0.4.1)
  /**
   * What the folder of this swap holds, read against what a swap that has not started holds: `{ problem, wallet }`. `problem` is a REMOVE_WHY key or null; `wallet` says the swap's own wallet is in the folder.
   * An allowlist: the new-swap form's files, the Set up step's log start, empty `bob/` and `rec/`, the audit log in `pub/`, the wallet's addresses file and its folder of plain key files, and the state
   * of an offer that the person withdrew (status and published status both "closed"). A link, an unknown file, a file in a folder that must be empty, a funding marker, an offer that is still open, or a
   * folder that cannot be listed refuses.
   */
  removalFolderReading(swap) {
    let wallet = false;
    try {
      const names = fs.readdirSync(swap.dir);
      for (const name of names) {
        const full = path.join(swap.dir, name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) return { problem: "folder", wallet };
        if (name === "wallet-funded.marker") return { problem: "wallet", wallet };
        if (name === "orderbook-post.json") return { problem: "offer", wallet };
        if (name === "offer-post.json") {
          const state = st.isFile() ? require("./offerpost").readState(swap.dir) : null;
          if (!state) return { problem: "folder", wallet }; // damaged or not a file: it could hold a live offer's key
          // an offer the person withdrew (closed here and on the relays), or one whose time has run out (the board and the relays drop a note after its expiry): not up
          const nowS = Math.floor((typeof this.now === "function" ? this.now() : Date.now()) / 1000);
          const withdrawn = state.status === "closed" && (state.published_status || "open") === "closed";
          const expired = Number.isFinite(state.expires_at) && state.expires_at <= nowS;
          if (!withdrawn && !expired) return { problem: "offer", wallet };
          continue;
        }
        if (REMOVABLE_FILES.has(name)) {
          if (!st.isFile()) return { problem: "folder", wallet };
          continue;
        }
        if (name === REMOVABLE_WALLET_FILE) {
          if (!st.isFile()) return { problem: "folder", wallet };
          wallet = true;
          continue;
        }
        if (name === REMOVABLE_WALLET_DIR) {
          if (!st.isDirectory()) return { problem: "folder", wallet };
          const inner = fs.readdirSync(full);
          if (inner.length > 16) return { problem: "folder", wallet };
          for (const f of inner) if (!fs.lstatSync(path.join(full, f)).isFile()) return { problem: "folder", wallet };
          wallet = true;
          continue;
        }
        if (REMOVABLE_EMPTY_DIRS.has(name)) {
          if (!st.isDirectory() || fs.readdirSync(full).length > 0) return { problem: "folder", wallet };
          continue;
        }
        if (name === "pub") {
          if (!st.isDirectory()) return { problem: "folder", wallet };
          for (const inner of fs.readdirSync(full)) {
            const ist = fs.lstatSync(path.join(full, inner));
            if (!REMOVABLE_AUDIT_FILES.has(inner) || !ist.isFile()) return { problem: "folder", wallet };
          }
          continue;
        }
        return { problem: "folder", wallet };
      }
      return { problem: null, wallet };
    } catch {
      return { problem: "folder", wallet };
    }
  }

  /**
   * May this swap be taken off the list because it provably never began? `{ ok: true, wallet }` or `{ ok: false, why }` (REMOVE_WHY's fixed words; `mine` is the busy flag the caller holds, if any).
   * It reads the folder and the program's own records and decides nothing from the page: no swap file of either role, no funding marker, no tick (no phase), no spend that was started or may have been
   * sent (this process's jobs or the audit), no step running, no offer still on the board, no handover open on the board, and a folder that holds only what a new swap makes (`removalFolderReading`).
   * `wallet` is true when the swap's own wallet is in the folder: the program cannot read its balance before a swap file exists, so the person's word is asked for (see `removeUnstarted`).
   * Anything that cannot be read is a refusal. Never throws, changes nothing.
   */
  removalCheck(swap, mine = null) {
    const no = (key) => ({ ok: false, why: REMOVE_WHY[key] });
    try {
      if (!swap || !swap.runner || !swap.dir) return no("not_open");
      if (swap.readOnly || swap.refused) return no("readonly");
      if ((swap.runner.busy && swap.runner.busy !== mine) || swap.stepping) return no("running");
      try {
        const fsv = swap.firstSteps && typeof swap.firstSteps.view === "function" ? swap.firstSteps.view() : null;
        if (fsv && fsv.running) return no("running");
      } catch {
        return no("running");
      }
      if (swap.board && swap.board.hs) return no("handover");
      if (this.swapFileOf(swap, "alice") || this.swapFileOf(swap, "bob")) return no("began");
      const { problem, wallet } = this.removalFolderReading(swap);
      if (problem) return no(problem);
      const f = this.facts(swap);
      if (f.phase !== null || f.active || f.ended || f.unstarted || f.needs_you || f.late_claim || f.in_contract) return no("began");
      if (swap.runner.mayHaveSentIds().length > 0) return no("began");
      for (const j of swap.runner.jobs || []) if (j && j.group === "spend") return no("began");
      const { audit, auditOk } = this.auditOf(swap);
      if (!Array.isArray(audit) || auditOk !== true) return no("record");
      for (const r of audit) if (r && r.phase === "start" && typeof r.action === "string" && Object.prototype.hasOwnProperty.call(ALL_SPENDS, r.action)) return no("began");
      return { ok: true, wallet };
    } catch {
      return no("record");
    }
  }

  /**
   * Takes a swap that never began off the list: the check above, the person's word when the swap's own wallet is in the folder (`o.walletAck === true`: "I have sent no coins to this swap's own address"),
   * one line in the swap's own audit log (written first: when it cannot be written nothing is moved), then the folder moves to runs/.ended/ like any other retired folder (never deleted, its key
   * files with it). The runner's busy flag is held for the moment of the move, so no step can start in between. Throws a 409 with the fixed words.
   * @returns {{ ok: true, moved_to: string }}
   */
  removeUnstarted(swap, o = {}) {
    const c = this.removalCheck(swap);
    if (!c.ok) throw bad(409, c.why);
    if (c.wallet && o.walletAck !== true) throw bad(409, REMOVE_WHY.ack);
    const mine = { id: "remove-swap", job: -1, started_ms: this.now() };
    swap.runner.busy = mine;
    try {
      // the check ran before the flag was taken: once more, now that no step can begin
      const again = this.removalCheck(swap, mine);
      if (!again.ok) throw bad(409, again.why);
      const role = this.facts(swap).role;
      try {
        swap.runner.assertLock("remove-swap"); // the last look at the lock file before anything is written or moved, as for a spend and for recording a close
      } catch {
        throw bad(409, REMOVE_WHY.lock);
      }
      try {
        swap.audit.append({ action: "remove-swap", role: role || "program", phase: "note", result: `removed before it began: nothing sent${again.wallet ? ", no coins sent to its own address (the person's word)" : ""}, folder moved to .ended` }); // at most 120 characters: the audit log keeps no more
      } catch {
        throw bad(409, REMOVE_WHY.record);
      }
      if (!this.retire(swap)) {
        // the folder is still where it was: its own log says the removal did not happen (written before the swap is opened again, so the chain of lines goes on from this one)
        try {
          swap.audit.append({ action: "remove-swap", role: role || "program", phase: "note", result: "removal failed: the folder could not be moved; the swap stays" });
        } catch {
          /* the first line stands; the swap is still here */
        }
        try {
          this.scan(); // retire forgot the swap before the move failed: it is looked at again, as it was
        } catch {
          /* the next scan finds it */
        }
        throw bad(500, REMOVE_WHY.moved);
      }
      return { ok: true, moved_to: ".ended" };
    } finally {
      if (swap.runner && swap.runner.busy === mine) swap.runner.busy = null;
    }
  }

  /** Makes a board slot: a run folder for one board swap before its run.json exists (spec 5.A.8). Returns the swap id. */
  createBoardSlot(role) {
    if (role !== "alice" && role !== "bob") throw bad(400, 'role must be "alice" or "bob"');
    let nsa;
    try {
      nsa = this.program.vault.newSwapAllowed();
    } catch {
      nsa = { ok: false, why: "the vault cannot be read" };
    }
    if (!nsa || nsa.ok !== true) throw bad(409, (nsa && nsa.why) || "a new swap is not allowed yet");
    const notice = newSwapNotice.read(this.program);
    if (notice.unsafe) throw bad(409, notice.why);
    const open = this.slotSwap();
    if (open) {
      if (!this.isIdleSlot(open)) throw bad(409, "a board slot is already open: finish or cancel its offer first (one slot at a time)");
      this.retire(open); // an idle slot (no offer made yet) is replaced
    }
    const ps = this.programSettings();
    if (!ps) throw bad(409, "the program settings cannot be read: fix them first");
    const id = crypto.randomBytes(16).toString("hex");
    const dir = path.join(this.program.runsDir, id);
    const key = this.vaultCheck();
    if (!key) throw bad(409, "the program's key store is not open");
    try {
      this.program.makeOwnerOnlyDir(dir);
      writeNew(path.join(dir, "board-slot.json"), `${JSON.stringify({ v: 1, run_id: id, role })}\n`);
      writeNew(path.join(dir, "written-by.json"), `${JSON.stringify({ v: 1, program_version: this.program.version })}\n`);
      writeNew(path.join(dir, "vault-check.json"), `${JSON.stringify({ v: 1, check: key })}\n`);
    } catch {
      this.removeNew(dir);
      throw bad(500, "the board slot's folder could not be made");
    }
    const r = this.open(id, { startupSeeded: false });
    if (!r.ok) {
      this.removeNew(dir);
      this.swaps.delete(id);
      throw bad(409, r.why);
    }
    if (!r.swap.board) {
      const why = r.swap.boardError || "the board cannot start";
      this.retire(r.swap);
      throw bad(409, why);
    }
    return id;
  }

  removeNew(dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* left as it is */
    }
  }

  // ------------------------------------------------------------------------------------------------ a new swap (the form)
  /**
   * The new-swap form (spec 5.A.7). Returns the swap id. A form with errors throws a 422 error carrying `errors` ({ field: text }); the vault must allow a new swap (409).
   * No Bob term has a default: every term is a field of the form (or of the offer he approved: the board's own path), never the bundle.
   * `opts.origin` (the in-app v2 taker only, never a page's request): the take that makes this Bob folder (lib/board/taker-origin.js), written as taker-v2.json in
   * the same step as run.json, so the folder of a take is found again after a crash.
   * v0.8.0 audit P2-4: the folder is made whole under ".new-<id>" (taker-v2.json first, then run.json and the rest, each flushed, then the folder), and only then
   * renamed to its id and the runs folder flushed. A crash or a power loss leaves either no swap folder (the take makes it again) or a whole one, never a folder
   * without its origin that the ordinary steps would take for a plain swap.
   */
  create(fields, opts = {}) {
    let origin = null;
    if (opts && opts.origin !== undefined && opts.origin !== null) {
      try {
        origin = takerOrigin.normalizeOrigin(opts.origin);
      } catch {
        throw bad(422, "the take's origin is not valid");
      }
      if (!fields || fields.role !== "bob") throw bad(422, "a take's origin belongs to a Bob swap only");
      if (this.findByTakeId(origin.take_id)) throw bad(409, "this take already has its swap folder");
    }
    let nsa;
    try {
      nsa = this.program.vault.newSwapAllowed();
    } catch {
      nsa = { ok: false, why: "the vault cannot be read" };
    }
    if (!nsa || nsa.ok !== true) throw bad(409, (nsa && nsa.why) || "a new swap is not allowed yet");
    const notice = newSwapNotice.read(this.program);
    if (notice.unsafe) throw bad(409, notice.why);
    const ps = this.programSettings();
    if (!ps) throw bad(409, "the program settings cannot be read: fix them first");
    const key = this.vaultCheck();
    if (!key) throw bad(409, "the program's key store is not open");
    const v = this.validateForm(fields, ps);
    if (!v.ok) throw bad(422, "the form has errors", { errors: v.errors });
    let settings;
    try {
      settings = runsettings.newSettings(v.runFields);
    } catch (e) {
      const errors = {};
      for (const p of (e && e.problems) || []) {
        const k = String(p).split(":")[0].trim();
        const text = String(p).slice(String(p).indexOf(":") + 1).trim();
        const field = FORM_NAME[k] || k;
        if (!(field in errors)) errors[field] = text;
      }
      if (!Object.keys(errors).length) errors.form = "the settings are not valid";
      throw bad(422, "the form has errors", { errors });
    }
    const id = settings.run_id;
    const dir = path.join(this.program.runsDir, id);
    const building = path.join(this.program.runsDir, `${NEW_DIR_PREFIX}${id}`);
    let renamed = false;
    try {
      if (fs.existsSync(dir)) throw new Error("the swap's folder already exists");
      this.program.makeOwnerOnlyDir(building);
      fs.mkdirSync(path.join(building, "pub"), { recursive: true, mode: 0o700 });
      if (origin) writeNewDurable(path.join(building, takerOrigin.FILE), `${JSON.stringify(origin)}\n`);
      runsettings.write(building, settings, { create: true }); // flushed by runsettings itself
      writeNewDurable(path.join(building, "written-by.json"), `${JSON.stringify({ v: 1, program_version: this.program.version })}\n`);
      writeNewDurable(path.join(building, "vault-check.json"), `${JSON.stringify({ v: 1, check: key })}\n`);
      fsyncDir(path.join(building, "pub"));
      fsyncDir(building);
      if (fs.existsSync(dir)) throw new Error("the swap's folder already exists");
      fs.renameSync(building, dir);
      renamed = true;
      fsyncDir(this.program.runsDir);
    } catch {
      // after the rename the folder is whole: only the runs folder's flush failed, and the swap is opened as made
      if (!renamed) {
        this.removeNew(building);
        throw bad(500, "the swap's folder could not be made");
      }
    }
    const r = this.open(id, { startupSeeded: false });
    if (!r.ok) {
      this.swaps.delete(id);
      throw bad(500, `the new swap could not be opened: ${r.why}`);
    }
    // L5 (fix round 2): the payout history is written when the swap is done (noteSettled), not here: an address typed wrong in a swap that was abandoned must not read "used before"
    return id;
  }

  /** The origin of a swap made by the in-app v2 taker (taker-v2.json, strictly read), or null. */
  originOf(swap) {
    return swap && typeof swap.dir === "string" ? takerOrigin.readOrigin(swap.dir) : null;
  }

  /** The swap whose folder a v2 take made, or null. */
  findByTakeId(takeId) {
    if (typeof takeId !== "string" || !/^[0-9a-f]{64}$/.test(takeId)) return null;
    for (const swap of this.swaps.values()) {
      const o = this.originOf(swap);
      if (o && o.take_id === takeId) return swap;
    }
    return null;
  }

  /** The form's fields to run.json's, or { ok:false, errors }. The page's own limits are the schema's; this only turns the form's text into the schema's values. */
  validateForm(f, ps) {
    const errors = {};
    const raw = f && typeof f === "object" && !Array.isArray(f) ? f : {};
    for (const k of Object.keys(raw)) if (!FORM_FIELDS.includes(k)) errors[k] = "unknown field";
    const str = (k) => (typeof raw[k] === "string" ? raw[k].trim() : null);
    const need = (k) => {
      const v = str(k);
      if (v === null || v === "") {
        errors[k] = "required";
        return null;
      }
      return v;
    };
    const role = need("role");
    if (role !== null && role !== "alice" && role !== "bob") errors.role = "alice or bob";
    const profile = need("profile");
    if (profile !== null && !Object.prototype.hasOwnProperty.call(PROGRAM_PROFILES, profile)) errors.profile = `one of ${Object.keys(PROGRAM_PROFILES).join(", ")}`;
    const profSpec = profile && Object.prototype.hasOwnProperty.call(PROGRAM_PROFILES, profile) ? PROGRAM_PROFILES[profile] : null;
    const mainnet = MAINNET_PROFILES.has(profile);
    const rawAsset = str("eth_asset");
    let ethAsset = profile ? nativeAssetOf(profile) : "ETH";
    if (rawAsset !== null && rawAsset !== "") {
      const norm = normalizeAsset(rawAsset, profile);
      if (!norm) errors.eth_asset = `one of ${(profSpec ? profSpec.assets : ASSETS).join(", ")}`;
      else ethAsset = norm;
    }
    const isErc20 = isErc20Asset(ethAsset);
    const assetSpec = !errors.profile && !errors.eth_asset ? assetSpecFor(profile, ethAsset) : null;
    // Fail-closed until mainnet HTLC contracts are deployed and pinned.
    if (mainnet && !errors.profile) {
      if (isErc20 && !PINNED_ERC20_CONTRACT[profile]) errors.contract = ERC20_MAINNET_UNDEPLOYED_MSG;
      else if (!isErc20 && !PINNED_CONTRACT[profile]) errors.contract = NATIVE_MAINNET_UNDEPLOYED_MSG;
    }
    const chainCopy = chainCopyOf(profile);
    const netName = profile === "production" ? "Ethereum mainnet" : `${chainCopy.chainName} mainnet`;
    // Mainnet: version 1 only, the two-node rule (no single-node switch); run.json's schema holds the same rules (and the caps), these give the form field-level words
    if (mainnet && !errors.profile) {
      if (raw.contract_version !== undefined && String(raw.contract_version).trim() !== "1") errors.contract_version = `1 only on ${netName}`;
      if (raw.single_node_ok === true) errors.single_node_ok = `not on ${netName}: it has two nodes of its own`;
    }
    let cv = raw.contract_version;
    if (typeof cv === "string") cv = cv.trim() === "1" ? 1 : cv.trim() === "2" ? 2 : cv;
    if (cv !== 1 && cv !== 2) errors.contract_version = errors.contract_version || (cv === undefined || cv === "" ? "required" : "1 or 2");
    if (typeof raw.single_node_ok !== "boolean") errors.single_node_ok = "choose: true or false (it is never preset)";
    let micro = null;
    const noid = need("noid_amount");
    if (noid !== null) {
      if (!NOID_DEC.test(noid) || decimalToInt(noid, 6) === 0n) errors.noid_amount = "a decimal amount of NOID, more than zero, at most 6 decimals";
      else {
        const microVal = decimalToInt(noid, 6);
        if (profSpec && microVal > profSpec.max_noid_micro) errors.noid_amount = `over the cap of the ${profile} profile (micro-NOID)`;
        else micro = microVal.toString();
      }
    }
    let wei = null;
    let tokenUnits = null;
    let ethToken = null;
    let rawTokAmtField = "token_amount";
    if (isErc20) {
      wei = "0";
      const extraEth = str("eth_amount");
      const rawTokAmt = str("token_amount");
      if (rawTokAmt !== null && rawTokAmt !== "" && extraEth !== null && extraEth !== "" && extraEth !== "0") {
        errors.eth_amount = `not used for ${ethAsset} swaps (use token_amount)`;
      }
      const amtField = rawTokAmt !== null && rawTokAmt !== "" ? "token_amount" : extraEth !== null && extraEth !== "" ? "eth_amount" : "token_amount";
      const amtStr = rawTokAmt !== null && rawTokAmt !== "" ? rawTokAmt : extraEth;
      rawTokAmtField = amtField;
      const dec = assetSpec ? assetSpec.decimals : 6;
      const tokRe = dec > 6 ? ETH_DEC : TOKEN_DEC;
      if (amtStr === null || amtStr === "") {
        errors.token_amount = "required";
      } else if (!tokRe.test(amtStr) || decimalToInt(amtStr, dec) === 0n) {
        errors[amtField] = `a decimal amount of ${ethAsset}, more than zero, at most ${dec} decimals`;
      } else {
        const units = decimalToInt(amtStr, dec);
        if (assetSpec && units > assetSpec.maxBaseUnits) {
          errors[amtField] = `at most ${assetSpec.maxAmount} ${ethAsset} on ${profile}`;
        } else {
          tokenUnits = units.toString();
        }
      }
      const suppliedToken = str("eth_token");
      if (assetSpec && assetSpec.token) {
        if (suppliedToken === null || suppliedToken === "") {
          ethToken = assetSpec.token;
        } else if (suppliedToken !== assetSpec.token) {
          errors.eth_token = `must be the allowlisted ${ethAsset} token for ${profile} (${assetSpec.token})`;
        } else {
          ethToken = suppliedToken;
        }
      } else if (suppliedToken !== null && suppliedToken !== "") {
        if (ethAddressProblem(suppliedToken)) errors.eth_token = ethAddressProblem(suppliedToken);
        else ethToken = suppliedToken;
      } else {
        errors.eth_token = "required";
      }
    } else {
      if (str("eth_token")) errors.eth_token = "only used for USDT or USDC swaps";
      if (str("token_amount")) errors.token_amount = "only used for USDT or USDC swaps";
      const eth = need("eth_amount");
      if (eth !== null) {
        if (!ETH_DEC.test(eth) || decimalToInt(eth, 18) === 0n) errors.eth_amount = `a decimal amount of ${ethAsset}, more than zero, at most 18 decimals`;
        else {
          const weiVal = decimalToInt(eth, 18);
          if (profSpec && weiVal > profSpec.max_eth_wei) errors.eth_amount = `over the cap of the ${profile} profile (wei)`;
          else wei = weiVal.toString();
        }
      }
    }
    const contract = need("contract");
    if (contract !== null && !errors.contract && ethAddressProblem(contract)) errors.contract = ethAddressProblem(contract);
    if (isErc20 && contract !== null && !errors.contract) {
      const nativePin = profile && PINNED_CONTRACT[profile];
      const nativeCoin = profile ? nativeAssetOf(profile) : "ETH";
      if (ethToken && contract.toLowerCase() === ethToken.toLowerCase()) errors.contract = "contract cannot equal the ERC-20 token address";
      else if (nativePin && contract.toLowerCase() === nativePin.toLowerCase()) errors.contract = `ERC-20 swap cannot target the native-${nativeCoin} HTLC contract`;
      else if (mainnet && PINNED_ERC20_CONTRACT[profile] && contract.toLowerCase() !== PINNED_ERC20_CONTRACT[profile].toLowerCase()) {
        errors.contract = "must be the pinned mainnet ERC-20 HTLC contract";
      }
    } else if (!isErc20 && contract !== null && !errors.contract && mainnet) {
      const nativePin = profile && PINNED_CONTRACT[profile];
      if (!nativePin) errors.contract = NATIVE_MAINNET_UNDEPLOYED_MSG;
      else if (contract.toLowerCase() !== nativePin.toLowerCase()) errors.contract = "must be the pinned mainnet HTLC contract";
    }
    const ethPayout = need("eth_payout");
    if (ethPayout !== null && checksumProblem(ethPayout)) errors.eth_payout = checksumProblem(ethPayout);
    if (isErc20 && ethPayout !== null && !errors.eth_payout && ethToken && ethPayout.toLowerCase() === ethToken.toLowerCase()) {
      errors.eth_payout = "cannot equal the ERC-20 token contract address";
    }
    let bobNoid = null;
    let bobEth = null;
    let noidPayout = null;
    if (role === "alice") {
      bobNoid = need("bob_noid");
      bobEth = need("bob_eth");
      noidPayout = need("noid_payout");
    } else if (role === "bob") {
      bobNoid = need("bob_noid");
      const p = str("noid_payout");
      noidPayout = p === null || p === "" ? null : p;
      if (str("bob_eth")) errors.bob_eth = `Bob's ${chainCopy.chainName} address is the swap key the program makes for him`;
    }
    if (bobNoid !== null && noidAddressProblem(bobNoid)) errors.bob_noid = noidAddressProblem(bobNoid);
    if (noidPayout !== null && noidAddressProblem(noidPayout)) errors.noid_payout = noidAddressProblem(noidPayout);
    // R3: the checksum of Bob's Ethereum address is checked here, at create only (never at load: a tighter load would block a refund)
    if (bobEth !== null && checksumProblem(bobEth)) errors.bob_eth = checksumProblem(bobEth);
    if (isErc20 && bobEth !== null && !errors.bob_eth && ethToken && bobEth.toLowerCase() === ethToken.toLowerCase()) {
      errors.bob_eth = "cannot equal the ERC-20 token contract address";
    }
    // optional fields
    const optWhole = (k) => {
      const x = raw[k];
      if (x === undefined || x === null || x === "") return null;
      const s = typeof x === "number" ? String(x) : typeof x === "string" ? x.trim() : "";
      if (!WHOLE.test(s)) {
        errors[k] = "a whole number, more than zero";
        return null;
      }
      return Number(s);
    };
    const optGwei = (k) => {
      const x = raw[k];
      if (x === undefined || x === null || x === "") return null;
      const s = typeof x === "string" ? x.trim() : "";
      if (!GWEI_DEC.test(s)) {
        errors[k] = "a decimal in gwei like 0.01 or 20, at most 9 decimals";
        return null;
      }
      return s;
    };
    const deployBlock = optWhole("deploy_block");
    const hcLead = optWhole("hc_lead");
    let gas = optGwei("gas_price_gwei");
    let tip = optGwei("priority_fee_gwei");
    // mainnet: the fee cap and the tip start at the program's defaults when left empty (both stay editable and are part of the approved bytes)
    const isLegacyGas = profSpec && profSpec.fee_model === "legacy_gas_price";
    const maxCapGwei = profSpec && profSpec.max_cap_gwei != null ? BigInt(profSpec.max_cap_gwei) : runsettings.MAINNET_CAP_MAX_GWEI;
    const maxTipGwei = profSpec && profSpec.max_tip_gwei != null ? BigInt(profSpec.max_tip_gwei) : MAINNET_TIP_MAX_GWEI;
    const minTipGwei = profSpec && profSpec.min_tip_gwei != null ? BigInt(profSpec.min_tip_gwei) : null;
    const feeDef = feeDefaultsFor(profile);
    if (mainnet) {
      if (gas === null && !errors.gas_price_gwei) gas = feeDef.gas_price_gwei;
      if (!isLegacyGas && tip === null && !errors.priority_fee_gwei && !errors.gas_price_gwei && feeDef.priority_fee_gwei !== null) {
        if (decimalToInt(gas, 9) >= decimalToInt(feeDef.priority_fee_gwei, 9)) tip = feeDef.priority_fee_gwei;
      }
    }
    if (mainnet && gas !== null && !errors.gas_price_gwei && decimalToInt(gas, 9) > maxCapGwei * 10n ** 9n) errors.gas_price_gwei = "at most " + maxCapGwei + " gwei for a new swap on " + netName + ": it is only the most you allow per gas";
    if (mainnet && isLegacyGas && tip !== null && !errors.priority_fee_gwei) errors.priority_fee_gwei = "not used on legacy-gas networks";
    if (mainnet && !isLegacyGas && tip !== null && gas !== null && !errors.priority_fee_gwei && !errors.gas_price_gwei) {
      if (decimalToInt(tip, 9) > maxTipGwei * 10n ** 9n) errors.priority_fee_gwei = "at most " + maxTipGwei + " gwei on " + netName + ": the tip is paid on every step (0.05 is the usual figure; check the decimal point)";
      else if (minTipGwei !== null && decimalToInt(tip, 9) < minTipGwei * 10n ** 9n) errors.priority_fee_gwei = "at least " + minTipGwei + " gwei on " + profile;
      else if (decimalToInt(tip, 9) > decimalToInt(gas, 9)) errors.priority_fee_gwei = "the tip cannot be above the fee cap";
    }
    // Remote Parano1d nodes (two public https:// nodes): no single-node switch, and the per-swap caps of noidremote.js across all assets/chains (the lower of the profile's and the remote cap; fails closed on unknown assets)
    const remoteNoid = ps.noid_mode === "remote";
    if (remoteNoid) {
      if (raw.single_node_ok === true) errors.single_node_ok = "not with public Parano1d nodes: they are two nodes of their own, and no single-node switch exists in this mode";
      if (micro !== null && !errors.noid_amount && BigInt(micro) > NR.capped(profSpec ? profSpec.max_noid_micro : 0n, "NOID", { decimals: 6 })) {
        errors.noid_amount = `at most ${NR.REMOTE_CAPS.text.noid} while you use public Parano1d nodes (run your own Parano1d node for the full limit)`;
      }
      if (!isErc20 && wei !== null && !errors.eth_amount) {
        const nativeCap = NR.capped(profSpec ? profSpec.max_eth_wei : 0n, ethAsset, { decimals: 18, profile });
        if (BigInt(wei) > nativeCap) {
          const capLabel = NR.capTextFor(ethAsset) || ethAsset;
          errors.eth_amount = `at most ${capLabel} while you use public Parano1d nodes (run your own Parano1d node for the full limit)`;
        }
      }
      if (isErc20 && tokenUnits !== null && !errors.token_amount && !errors.eth_amount) {
        const tokCap = NR.capped(assetSpec ? assetSpec.maxBaseUnits : 0n, ethAsset, { decimals: assetSpec ? assetSpec.decimals : undefined, profile });
        if (BigInt(tokenUnits) > tokCap) {
          errors[rawTokAmtField] = `at most ${NR.REMOTE_CAPS.text.erc20} ${ethAsset} while you use public Parano1d nodes (run your own Parano1d node for the full limit)`;
        }
      }
    }
    if (Object.keys(errors).length) return { ok: false, errors };
    let base;
    try {
      base = this.runJsonBase(ps, profile);
    } catch {
      return { ok: false, errors: { profile: remoteNoid ? "the remote Parano1d nodes are not set up correctly: fix them in the settings" : "no node settings for this profile: set them in the settings" } };
    }
    const D = runsettings.DEFAULTS;
    const runFields = {
      ...base,
      role,
      profile,
      chain_id: PROGRAM_PROFILES[profile].chain,
      contract,
      lock_kind: "poseidon",
      variant: "raw",
      contract_version: cv,
      amount_micronoid: micro,
      amount_wei: wei,
      ...(isErc20 ? { eth_asset: ethAsset, eth_token: ethToken, eth_token_amount: tokenUnits } : {}),
      alice_noid: null,
      bob_noid: bobNoid,
      alice_eth: null,
      bob_eth: role === "alice" ? bobEth : null,
      noid_payout: noidPayout,
      eth_payout: ethPayout,
      single_node_ok: mainnet || remoteNoid ? false : raw.single_node_ok === true,
      gas_price_gwei: gas,
      priority_fee_gwei: tip,
      deploy_block: deployBlock,
      hc_lead: hcLead === null ? D.hc_lead : hcLead,
      handover: null,
    };
    return { ok: true, runFields };
  }

  // ------------------------------------------------------------------------------------------------ the end
  async stopAll() {
    this.stopped = true;
    for (const swap of this.swaps.values()) {
      if (!swap.runner) continue;
      try {
        if (swap.board) swap.board.stop();
      } catch {
        /* closing */
      }
      try {
        await swap.executor.watchStop();
      } catch {
        /* closing */
      }
      try {
        swap.runLock.release();
      } catch {
        /* closing */
      }
    }
  }
}

/**
 * The network of the top bar's chip, from the list of swap summaries: "mainnet" as soon as one OPEN swap is a mainnet swap (real funds), else "test". Open = active, or not
 * read yet (being set up: no tick) and not over for the list. A mainnet swap that is done, aborted or never started does not light it (rehearsal run 24 F10: a stopped mainnet
 * folder lit "Ethereum mainnet: real funds" over a test swap with 0 active). The swap's own page keeps its own mainnet tag.
 */
function barNetwork(list) {
  const open = (x) => x && x.network === "mainnet" && (x.active === true || (x.phase === null && x.unstarted !== true));
  return Array.isArray(list) && list.some(open) ? "mainnet" : "test";
}

module.exports = { SwapSet, DeniedLock, versionTuple, cmpVersion, IN_CONTRACT, ID_RE, FORM_FIELDS, barNetwork };
