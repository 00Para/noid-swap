"use strict";
/*
 * Maker Executor Sidecar (`MakerExecutor`) & Default Subprocess Adapters.
 *
 * Bridges:
 *   - `swap-cli maker --quotes-out` JSON snapshots (`orderbook-view.parseMakerQuotesFile`)
 *   - Nostr `kind: 32871` two-sided orderbook publishing & withdrawal (`orderbook.js`)
 *   - `handover-v2` NIP-59 (`1059 -> 13 -> 4871`) take listening & protocol driving
 *   - `swap-cli mm-vault fund-htlc` and active-swap settlement ticking
 *
 * Zero external dependencies: uses only Node.js built-ins + existing `ui/app/lib/*`.
 *
 * Non-negotiable safety invariants:
 *   - Fail-closed read-only dry-run default (`live === false`): never signs/publishes Nostr
 *     events, never sends NIP-59 giftwraps, never mutates state on disk, never passes
 *     `--apply`/`--write`, and never invokes on-chain funding/claim/refund actions.
 *   - Live mode halts & withdraws all quotes if a simulated or non-live quote snapshot is
 *     observed, and refuses unpinned mainnet chains (`sol/mainnet`, `btc/mainnet`) via
 *     `handover-v2.validateProductionGate`.
 *   - Permanent anti-double-fund tombstones (`fundedSwapIds`, `fundedHashlocks`) require a
 *     validated 64-hex hashlock and are persisted atomically (`fsync` + rename) BEFORE
 *     calling `fundHtlc` or `lockCounter`.
 *   - Crash-safe active-swap-first restart recovery: while any pre-restart swap remains
 *     non-terminal, stale pre-crash open quotes are withdrawn, no new quotes are published,
 *     and all new incoming takes are declined (`"busy"`) while existing swaps resume via
 *     attributed `retryPending` and `tickActiveSwaps`.
 *   - Integer-only BigInt math (zero floats) for all per-swap, hourly, and daily caps.
 */

const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const ob = require("./orderbook");
const obView = require("./orderbook-view");

/**
 * The NOID HTLC contract version the engine quotes and swaps with on a network. Every mainnet uses v1: v2 (the fixed-fee close) has
 * never run live (docs/htlc-v2-fixed-fee.md), the program refuses it on mainnet (runsettings.js, swapset.js) and `swap-cli new-bob`
 * requires the bundle's version, so a v2 mainnet offer could not be taken in the app. A test network uses its default.
 */
function engineContractVersion(netSpec) {
  if (!netSpec || typeof netSpec !== "object") throw new Error("engineContractVersion: a network spec is required");
  const cv = netSpec.isMainnet === true ? 1 : netSpec.defaultContractVersion;
  if (!Array.isArray(netSpec.contractVersions) || !netSpec.contractVersions.includes(cv)) {
    throw new Error(`contract version ${cv} is not allowed on ${netSpec.chain}/${netSpec.network}`);
  }
  return cv;
}

/** The version a swap runs with: the engine's for its network, and it must equal the one its order was published with (fail closed). */
function swapContractVersion(swap, netSpec) {
  const cv = engineContractVersion(netSpec);
  const snap = swap && swap.order_snapshot;
  if (snap && snap.contract_version !== undefined && snap.contract_version !== null && Number(snap.contract_version) !== cv) {
    throw new Error(`swap ${String(swap.swap_id || "").slice(0, 16)}: its order names contract version ${snap.contract_version}, the engine uses ${cv} on this network`);
  }
  return cv;
}
const HV2 = require("./board/handover-v2");
const note = require("./board/note");
const giftwrap = require("./board/giftwrap");
const stateStore = require("./maker-executor-state");

const {
  ExecutorStateError,
  MAX_PROCESSED_WRAP_IDS,
  MAX_HALT_REASONS,
  MAX_OUTFLOW_ENTRIES,
  MAX_QUOTE_EVENT_IDS,
  MAX_TERMINAL_SWAPS_RETAINED,
  CLOSED_QUOTE_RETENTION_S,
  normalizeHashlock,
  marketProblem,
  marketSpec,
  isEvmChain,
  fsyncDirBestEffort,
  readBoundedNoFollow,
  acquireExecutorLock,
  loadExecutorState,
  saveExecutorState,
} = stateStore;

// [E7] An argv placeholder the adapters put after --key-file when the key is piped on stdin; invoke() swaps it for --key-stdin.
const KEY_STDIN_TOKEN = "\u0001key-stdin";
// [E7] Likewise after --passphrase-env when the passphrase is piped: invoke() swaps the pair for --passphrase-stdin.
const PASS_STDIN_TOKEN = "\u0001passphrase-stdin";
const ROLLING_HOUR_S = 3600;
const ROLLING_DAY_S = 86_400;
const QUOTE_FUTURE_SKEW_S = 300;
const DEFAULT_MAX_CONCURRENT_SWAPS = 4;
const DEFAULT_MAX_QUOTE_AGE_S = 120;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
// F5 (Sepolia soak, 2026-12): a node whose newest block is older than swap-cli's limit (MAX_NOID_TIP_LAG_S = 300 s for Parano1d, the
// Ethereum head limit) refuses the call. Parano1d mining leaves 6-minute gaps now and then (30 s target; 180 s and 363 s gaps seen), so a
// lag is a WAIT: no new offers until a fresh block lands, funding and claims retry on later ticks, nothing counts towards the breaker.
// Only a lag that lasts NODE_LAG_HALT_S without a break stops the engine (a halt the person clears, with an alert).
// The quote producer says "stale Ethereum finalized block timestamp: lag ..." for its own Ethereum-type node (watchers.rs).
const NODE_LAG_RE = /trails (?:the )?(?:wall )?clock|node lags|is not synced|tip skew too large|stale \w+ finalized block timestamp/i;
// Which node a lag message is about: an Ethereum-type one (Ethereum, Base, Arbitrum; swap-cli calls them all "eth") when it carries one of
// swap-cli's own Ethereum lag phrases (engine.rs eth_head_time_blocker / eth_lag_alarm, watchers.rs), else Parano1d. Phrases, not loose
// words: a Parano1d message may name "--eth-rpc" or "eth-sepolia", and Bob's Ethereum alarm names "the NOID claim branch".
const EVM_LAG_RE = /eth latest block time trails|ethereum node lags|stale \w+ finalized block timestamp|ethereum node: no head block time/i;
// engine.rs MAX_ETH_HEAD_LAG_S: the head-time limit swap-cli applies to lock_eth and reveal_eth (and to Bob's watch).
const MAX_EVM_HEAD_LAG_S = 600;
const DEFAULT_NODE_LAG_HALT_S = 1800;
const DEFAULT_MAX_DRY_RUN_LOG = 500;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUTS_MS = Object.freeze({
  read: 60_000,
  prove: 900_000,
  broadcast: 300_000,
});
const DEFAULT_EXEC_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_DECLINED_TAKE_CACHE = 4096;
const DEFAULT_MAX_IN_FLIGHT_WRAPS = 32;
/** [v0.8.0 P1-5] Giftwraps taken in per minute (on top of the in-flight cap); over it, a wrap is dropped silently (no decline, no event). */
const DEFAULT_MAX_WRAPS_PER_MINUTE = 60;
/** [v0.8.0 P1-5] Live quoting needs at least this many relays configured, and stops while none of them is reachable. */
const MIN_LIVE_RELAYS = 2;
const DEFAULT_MAX_DECLINES_PER_MINUTE = HV2.MAX_DECLINES * 4;
const PRESETS = Object.freeze(["standard", "miner-auto-sell"]);
// N-4: with no swap in flight and no vault transaction pending, `mm-vault sync` is only a heartbeat.
const DEFAULT_VAULT_IDLE_SYNC_INTERVAL_S = 45;
// N-2: how long a held intent must sit with no recorded send before the executor tries it again, and how often.
const DEFAULT_INTENT_REDISPATCH_GRACE_S = 30;
const DEFAULT_INTENT_REDISPATCH_MAX = 5;
// N-2: a reveal that is still in the mempool this long after it was sent is replaced with a higher fee.
const DEFAULT_REVEAL_BUMP_AFTER_S = 120;
const DEFAULT_REVEAL_BUMP_MAX = 8;
// N-3: a funding that is refused before anything is persisted is retried with a growing delay, and at most this often.
const DEFAULT_FUNDING_REFUSAL_RETRY_BASE_S = 30;
const DEFAULT_FUNDING_REFUSAL_MAX = 10;
// N-10: how far behind the Ethereum tip a new swap's `eth_getLogs` scan starts.
const DEFAULT_ETH_FROM_BLOCK_LOOKBACK = 1000;
// N-12: an operator-attention swap re-announces itself this often.
const OPERATOR_ATTENTION_REALERT_S = 3600;
// N-3: room for the continuing-spend fee when a sell-noid take is checked against the vault's remaining budget.
const DEFAULT_VAULT_FEE_ALLOWANCE_MICRO = 50_000n;
const REQUIRED_LIVE_ADAPTERS = Object.freeze([
  "walletSetup",
  "signMessage",
  "checkBobReady",
  "prepareAlice",
  "joinBob",
  "tickSwap",
  "fundHtlc",
  "lockCounter",
  "revealCounter",
  "claimNoid",
  "mmVaultSync",
  "mmVaultStatus",
]);
const ALLOWED_CHILD_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "COMSPEC",
]);
const POSITIVE_INT_RE = /^[1-9][0-9]{0,38}$/;
const NONNEG_INT_RE = /^(?:0|[1-9][0-9]{0,38})$/;
const BUNDLE_DIGEST_RE = /bundle digest:\s*([0-9a-f]{64})/i;
const HEX64_OPT0X_RE = /^(?:0x)?([0-9a-f]{64})$/i;
const HEX64_0X_RE = /^0x[0-9a-f]{64}$/i;
const HEX40_0X_RE = /^0x[0-9a-f]{40}$/i;
const SENT_TX_RE = /^sent:\s*(0x[0-9a-f]{64})\b/im;
const URL_REDACT_RE = /\b(https?|wss?):\/\/[^\s'"<>)}\]]+/gi;
const APPROVAL_V1_FIRST_LINE = "noid-swap lock approval v1";
const APPROVAL_V2_FIRST_LINE = "noid-swap lock approval v2";
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function isPlainObject(v) {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype
  );
}

function parsePositiveBigInt(val, name) {
  if (typeof val === "bigint") {
    if (val <= 0n) throw new ExecutorStateError("INVALID_CONFIG", `${name} must be > 0`);
    return val;
  }
  if (typeof val === "string" && POSITIVE_INT_RE.test(val)) {
    const n = BigInt(val);
    if (n <= 0n) throw new ExecutorStateError("INVALID_CONFIG", `${name} must be > 0`);
    return n;
  }
  throw new ExecutorStateError("INVALID_CONFIG", `${name} must be a positive BigInt or base-10 integer string`);
}

function parseOptionalBigIntMap(raw, name) {
  const out = Object.create(null);
  if (raw === undefined || raw === null) return out;
  if (!isPlainObject(raw)) {
    throw new ExecutorStateError("INVALID_CONFIG", `${name} must be a plain object`);
  }
  for (const k of Object.keys(raw)) {
    const asset = String(k).toUpperCase();
    out[asset] = parsePositiveBigInt(raw[k], `${name}.${asset}`);
  }
  return out;
}

function normalizeActionName(action) {
  if (action === null || action === undefined) return "wait";
  const raw =
    typeof action === "string"
      ? action
      : typeof action.kind === "string"
        ? action.kind
        : typeof action.action === "string"
          ? action.action
          : "";
  const cleaned = raw.trim();
  if (!cleaned) return "wait";
  return cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

function mapTerminalPhase(phase) {
  if (typeof phase !== "string") return null;
  const p = phase.trim().toLowerCase();
  if (p === "done" || p === "settled") return "settled";
  if (p === "refunded") return "refunded";
  if (p === "recovered") return "recovered";
  if (p === "abort" || p === "aborted" || p === "lost") return "aborted";
  return null;
}

function parseBundleObject(bundleText) {
  if (typeof bundleText !== "string" || bundleText.length < 2) return null;
  const parsed = HV2.strictParseJson(bundleText, HV2.MAX_BUNDLE_CHARS);
  if (!parsed.ok || !isPlainObject(parsed.value)) return null;
  return parsed.value;
}

function extractHashlockFromBundleText(bundleText) {
  const obj = parseBundleObject(bundleText);
  if (!obj) return null;
  const candidate =
    typeof obj.hashlock === "string"
      ? obj.hashlock
      : isPlainObject(obj.params) && typeof obj.params.hashlock === "string"
        ? obj.params.hashlock
        : typeof obj.lock_addr === "string"
          ? obj.lock_addr
          : null;
  if (!candidate) return null;
  try {
    return normalizeHashlock(candidate);
  } catch {
    return null;
  }
}

function extractContractRootFromBundleText(bundleText) {
  const obj = parseBundleObject(bundleText);
  if (!obj) return null;
  if (typeof obj.contract_root === "string" && obj.contract_root.length > 0 && obj.contract_root.length <= 128) {
    return obj.contract_root;
  }
  return null;
}

function normalizeDigestHex64(val) {
  if (typeof val !== "string") return null;
  const m = HEX64_OPT0X_RE.exec(val.trim());
  return m ? m[1].toLowerCase() : null;
}

function redactUrls(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text.replace(URL_REDACT_RE, "$1://<redacted>");
}

/**
 * [H-8] Construct a strict minimal allowlisted environment for child processes.
 * Never inherits `NO1D_MAKER_NOSTR_SECRET`, `SWAP_PASSPHRASE`, or unrelated host secrets.
 */
function buildMinimalChildEnv(extraEnv = undefined) {
  const out = Object.create(null);
  for (const k of ALLOWED_CHILD_ENV_KEYS) {
    if (typeof process.env[k] === "string") {
      out[k] = process.env[k];
    }
  }
  if (extraEnv && isPlainObject(extraEnv)) {
    for (const k of Object.keys(extraEnv)) {
      if (typeof extraEnv[k] === "string") {
        out[k] = extraEnv[k];
      }
    }
  }
  return out;
}

function writeFileAtomic0600(filePath, content, { exclusive = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (exclusive) {
    const flags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0);
    let fd = null;
    try {
      fd = fs.openSync(filePath, flags, 0o600);
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fsyncDirBestEffort(dir);
    } catch (e) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      if (e && e.code === "EEXIST") {
        // [M-4] Never silently reuse a differing pre-existing file on EEXIST!
        let existing;
        try {
          existing = readBoundedNoFollow(
            filePath,
            Math.max(HV2.MAX_BUNDLE_CHARS, Buffer.byteLength(content, "utf8") + 1024),
            { checkStrictPerms: true },
          );
        } catch {
          throw new ExecutorStateError("FILE_COLLISION", `refusing existing unreadable file ${path.basename(filePath)}`);
        }
        if (existing === content) return;
        throw new ExecutorStateError("FILE_COLLISION", `refusing to reuse differing existing file ${path.basename(filePath)}`);
      }
      throw e;
    }
    return;
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
    fsyncDirBestEffort(dir);
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

// ------------------------------------------------------------------ Default Subprocess Adapters

function parseJsonBestEffort(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * N-8: a JSON object is not enough. An empty `{}` (or any object that lacks the keys the executor decides on) must
 * never be read as "nothing to do": every consumer that acts on the answer names its mandatory keys.
 */
function requireJsonObject(res, label, requiredKeys = null) {
  if (!res || !isPlainObject(res.json)) {
    throw new Error(`${label} returned non-JSON or non-object stdout`);
  }
  if (Array.isArray(requiredKeys)) {
    const missing = requiredKeys.filter((k) => !Object.prototype.hasOwnProperty.call(res.json, k));
    if (missing.length > 0) {
      throw new Error(`${label} output is missing mandatory key(s): ${missing.join(", ")}`);
    }
  }
  return res.json;
}

const VAULT_STATUS_REQUIRED_KEYS = Object.freeze([
  "ok",
  "vault_id",
  "busy_pending_tx",
  "closed",
  "remaining_budget_micronoid",
  "tip_height",
]);
const FUND_HTLC_REQUIRED_KEYS = Object.freeze(["ok", "status"]);
const TICK_REQUIRED_KEYS = Object.freeze(["action"]);
const ETH_TICK_REQUIRED_KEYS = Object.freeze(["action", "intent", "phase_after"]);

// Substrings of an error message that prove the failure was a transient READ problem (node unreachable, timeout,
// a queued vault lock), never a decision of the engine or of the vault: these never feed the permanent breaker (N-4).
const TRANSIENT_READ_ERROR_RE =
  /\b(transport|timed out|timeout|connection (?:closed|reset|refused)|econn[a-z]*|etimedout|ehostunreach|enetunreach|eai_again|socket hang up|is in use by another swap-cli command|cannot resolve|failed to connect|temporarily unavailable|http 5\d\d|http 429|tip skew too large|is not synced|trails (?:the )?(?:wall )?clock|node lags)\b/i;

/** Producer halt reasons that must stay a halt (a person clears them): the kill switch. Everything else the producer reports is a wait. */
// A producer halt that names one of these is a safety event, never a pause that heals itself: a node or contract that lied once must not be
// trusted again because its next answer looks fine. Kill switch, contract code hash / bytecode (I11), T21, wrong chain (testnet, isolated
// mining, ABI), checkpoint, vault successor, corrupt or tampered records, broken invariants. Node lag, a stale price, a short read stay waits.
const STICKY_PRODUCER_REASON_RE = /kill[ _-]?switch|code[ _-]?hash|bytecode|\bt21\b|wrong[ _-]?chain|testnet=true|isolated[ _-]?mining|abi version mismatch|checkpoint|successor|corrupt|tamper|invariant/i;
function producerReasonsSticky(reasons) {
  return Array.isArray(reasons) && reasons.some((r) => typeof r === "string" && STICKY_PRODUCER_REASON_RE.test(r));
}

/** F5: "evm" when a lag message is about an Ethereum-type node, else "noid". */
function lagKindOf(text) {
  return EVM_LAG_RE.test(String(text || "")) ? "evm" : "noid";
}

/**
 * F5: what an EVM tick read of the Ethereum-type node(s) says about their head: `{ lag: reason | null }`, or null when the tick carries no
 * observation to judge (then it neither starts nor ends a lag). Judged on every tick, whatever the phase: swap-cli only checks the head time
 * where it is about to act (lock, reveal, Bob's watch), so a phase that does not check it would otherwise look like a clean read.
 */
function evmHeadLagOf(tickRes, swap) {
  if (!swap || !isEvmChain(swap.chain)) return null;
  if (swap.network === "rehearsal") return { lag: null }; // a local automine chain makes no blocks while idle (engine.rs: not under rehearsal)
  const now = tickRes && tickRes.now;
  const eth = tickRes && tickRes.eth;
  if (!Number.isSafeInteger(now) || !isPlainObject(eth)) return null;
  const nodes = [["first Ethereum node", eth]];
  if (isPlainObject(eth.second)) nodes.push(["second Ethereum node", eth.second]);
  for (const [label, o] of nodes) {
    const ts = o.latest_timestamp;
    if (!Number.isSafeInteger(ts) || ts <= 0) return { lag: `${label}: no head block time reported` };
    const lag = now - ts;
    if (lag > MAX_EVM_HEAD_LAG_S) return { lag: `${label}: eth latest block time trails the clock by ${lag} s (limit ${MAX_EVM_HEAD_LAG_S} s): the node lags (F5)` };
  }
  return { lag: null };
}

/** F5: the lag a tick's `wait` names ("... trails the clock ...: the node lags (F5)"), else null. */
function tickLagReason(tickRes) {
  const action = tickRes && tickRes.action;
  const reason = isPlainObject(action) && typeof action.reason === "string" ? action.reason : "";
  return reason && NODE_LAG_RE.test(reason) ? reason : null;
}

function isNodeLagError(err) {
  if (!err || err instanceof ExecutorStateError) return false;
  return NODE_LAG_RE.test(String(err.message || err));
}

function isTransientReadError(err) {
  if (!err) return false;
  if (err instanceof ExecutorStateError) return false;
  const msg = String(err.message || err);
  return TRANSIENT_READ_ERROR_RE.test(msg);
}

function execFileRaw(
  bin,
  args,
  {
    env = undefined,
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    maxBuffer = DEFAULT_EXEC_MAX_BUFFER,
    cwd = undefined,
    stdinData = undefined,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      {
        cwd,
        env: buildMinimalChildEnv(env),
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const outStr = stdout ? stdout.toString("utf8") : "";
        const errStr = stderr ? stderr.toString("utf8") : "";
        const parsedJson = parseJsonBestEffort(outStr);
        const sentMatch = SENT_TX_RE.exec(errStr);
        const sentTxHash = sentMatch ? sentMatch[1].toLowerCase() : null;
        if (err) {
          const rawReason = errStr.trim()
            ? errStr
            : err.killed
              ? `subprocess timed out after ${timeoutMs}ms`
              : err.message || "subprocess failed";
          const safeMsg = redactUrls(rawReason).slice(0, 400);
          const wrapped = new Error(`${path.basename(bin)} failed: ${safeMsg}`);
          wrapped.code = err.code;
          wrapped.exitCode = typeof err.code === "number" ? err.code : 1;
          wrapped.stdout = outStr;
          wrapped.stderr = redactUrls(errStr);
          wrapped.json = parsedJson;
          wrapped.sentTxHash = sentTxHash;
          return reject(wrapped);
        }
        return resolve({ stdout: outStr, stderr: errStr, json: parsedJson, sentTxHash });
      },
    );
    if (child && child.stdin) {
      child.stdin.on("error", () => {
        /* ignore EPIPE if child exits before consuming stdin */
      });
      if (stdinData !== undefined && stdinData !== null) {
        child.stdin.end(stdinData);
      } else {
        child.stdin.end();
      }
    }
  });
}

/**
 * [C-2] Derive `--approved-intent`, `--approved-terms`, and `--approved-at` from a fresh
 * read-only `swap-cli tick` JSON object, matching `eth/scripts/live.js:approvalText` (v1 ETH
 * and v2 ERC-20) and `scripts/live/env.sh:lock_precheck` byte-for-byte.
 */
function deriveEthLockApproval(tickRes) {
  const fail = (why) => {
    throw new ExecutorStateError("MISSING_APPROVAL", `ETH lock precheck refused: ${why}`);
  };
  if (!isPlainObject(tickRes)) fail("tick output is not a JSON object");

  const intent = tickRes.intent;
  if (!isPlainObject(intent) || intent.status !== "held") {
    const st = isPlainObject(intent) ? intent.status : null;
    fail(`no held pending lock_eth intent (intent status: ${String(st)})`);
  }
  const inner = intent.intent;
  if (!isPlainObject(inner) || inner.action !== "lock_eth") {
    fail(`pending intent is not lock_eth (got ${String(isPlainObject(inner) ? inner.action : null)})`);
  }
  const decidedAt = inner.decided_at;
  if (typeof decidedAt !== "number" || !Number.isSafeInteger(decidedAt) || decidedAt < 0) {
    fail("pending intent decided_at is not a valid Unix timestamp");
  }

  const notes = tickRes.notes;
  if (!Array.isArray(notes) || !notes.every((n) => typeof n === "string")) {
    fail("fresh tick has no readable notes");
  }
  const alerts = notes.filter((n) => n.startsWith("ALERT:"));
  if (alerts.length > 0) {
    fail(`fresh tick raised ALERT: ${alerts[0].slice(0, 200)}`);
  }
  const action = tickRes.action;
  const reason = isPlainObject(action) && typeof action.reason === "string" ? action.reason : "";
  if (!isPlainObject(action) || action.action !== "wait") {
    fail("fresh tick decision is not the wait holding a pending lock_eth intent");
  }
  if (reason.includes("do NOT send it")) {
    fail(`fresh tick forbids sending lock: ${reason.slice(0, 200)}`);
  }
  const fresh = notes.filter((n) => n.startsWith("held: fresh decision was "));
  if (fresh.length !== 1 || fresh[0] !== "held: fresh decision was lock_eth") {
    fail(`fresh decision is no longer lock_eth (${fresh.join(", ") || "missing held note"})`);
  }

  const tickNow = tickRes.now;
  if (typeof tickNow !== "number" || !Number.isSafeInteger(tickNow) || tickNow < 0) {
    fail("fresh tick has no valid 'now' Unix timestamp");
  }

  const params = inner.params;
  const terms = tickRes.swap_terms;
  if (!isPlainObject(params) || !isPlainObject(terms) || !isPlainObject(terms.eth)) {
    fail("fresh tick missing intent params or swap_terms.eth");
  }
  const eth = terms.eth;
  const rawLockKind = typeof eth.lock_kind === "string" ? eth.lock_kind : "sha256";
  if (rawLockKind !== "sha256" && rawLockKind !== "poseidon" && rawLockKind !== "poseidon_erc20") {
    fail(`unsupported lock_kind "${rawLockKind}"`);
  }
  // swap-cli writes `lock_kind = "poseidon"` for an ERC-20 swap too (the token rides in `asset` / `token`); `eth/scripts/live.js` maps that
  // to its own kind `poseidon_erc20` (readSwapFile) and hashes the v2 approval text. Hashing v1 here made every real ERC-20 lock
  // (a buy-noid swap on USDT/USDC) die on `--approved-terms ... is not the hash ...` (chaos suite trace: ui/app/test/maker-chaos-soak.test.js).
  // An ERC-20 asset therefore means v2; fail closed on an ERC-20 asset with any other lock kind.
  const ethAsset = typeof eth.asset === "string" ? eth.asset.toLowerCase() : "";
  const isErc20Asset = ethAsset !== "" && ethAsset !== "eth";
  if (isErc20Asset && rawLockKind !== "poseidon" && rawLockKind !== "poseidon_erc20") {
    fail(`ERC-20 asset "${ethAsset}" needs lock_kind poseidon (got "${rawLockKind}")`);
  }
  const lockKind = isErc20Asset ? "poseidon_erc20" : rawLockKind;

  const lowerHex = (name, val, bytes) => {
    const re = bytes === 20 ? HEX40_0X_RE : HEX64_0X_RE;
    if (typeof val !== "string" || !re.test(val)) {
      fail(`${name} is not 0x + ${bytes * 2} hex digits`);
    }
    return val.toLowerCase();
  };
  const decStr = (name, val) => {
    if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) return String(val);
    if (typeof val === "string" && NONNEG_INT_RE.test(val)) return BigInt(val).toString();
    fail(`${name} is not a non-negative whole number`);
  };

  const lockWord = lowerHex("params.hashlock", params.hashlock, 32);
  const termsHashlock = lowerHex("swap_terms.hashlock", terms.hashlock, 32);
  if (lockWord !== termsHashlock) {
    fail("intent hashlock does not match swap_terms.hashlock");
  }

  let lines;
  if (lockKind === "poseidon_erc20") {
    const asset = typeof eth.asset === "string" ? eth.asset.toLowerCase() : "";
    if (asset !== "usdt" && asset !== "usdc") {
      fail(`ERC-20 approval asset "${String(eth.asset)}" is not usdt or usdc`);
    }
    lines = [
      APPROVAL_V2_FIRST_LINE,
      `chain_id=${decStr("chain_id", eth.chain_id)}`,
      `contract=${lowerHex("contract", eth.contract, 20)}`,
      `lock_kind=${lockKind}`,
      `code_hash=${lowerHex("code_hash", eth.code_hash, 32)}`,
      `asset=${asset}`,
      `token=${lowerHex("token", eth.token, 20)}`,
      `bob_sender=${lowerHex("bob_sender", eth.bob_sender, 20)}`,
      `receiver=${lowerHex("receiver", params.receiver, 20)}`,
      `amount_wei=${decStr("amount_wei", params.amount_wei)}`,
      `lock_word=${lockWord}`,
      `t_reveal=${decStr("t_reveal", params.t_reveal)}`,
      `decided_at=${decidedAt}`,
    ];
  } else {
    lines = [
      APPROVAL_V1_FIRST_LINE,
      `chain_id=${decStr("chain_id", eth.chain_id)}`,
      `contract=${lowerHex("contract", eth.contract, 20)}`,
      `lock_kind=${lockKind}`,
      `code_hash=${lowerHex("code_hash", eth.code_hash, 32)}`,
      `bob_sender=${lowerHex("bob_sender", eth.bob_sender, 20)}`,
      `receiver=${lowerHex("receiver", params.receiver, 20)}`,
      `amount_wei=${decStr("amount_wei", params.amount_wei)}`,
      `lock_word=${lockWord}`,
      `t_reveal=${decStr("t_reveal", params.t_reveal)}`,
      `decided_at=${decidedAt}`,
    ];
  }

  const approvalText = lines.join("\n") + "\n";
  const approvedTerms = crypto.createHash("sha256").update(approvalText, "utf8").digest("hex");
  return {
    approved_intent: String(decidedAt),
    approved_terms: approvedTerms,
    approved_at: String(tickNow),
  };
}

function requireNonEmptyStr(val, name) {
  if (typeof val !== "string" || val.trim().length === 0 || val.includes("\0")) {
    throw new ExecutorStateError("INVALID_CONFIG", `${name} must be a non-empty string`);
  }
  return val.trim();
}

// [E3] The reservation outcome of a terminal phase: NOID that came back (refunded / recovered) frees the rolling outflow; settled counts.
function reservationOutcome(terminalPhase) {
  if (terminalPhase === "settled") return "settled";
  if (terminalPhase === "aborted") return "aborted";
  return "refunded";
}

// [E2 / I1] swap-cli's MakerChain name of an allowlisted (chain, network); throws UNKNOWN_MARKET otherwise.
function makerChainName(chain, network) {
  marketSpec(chain, network);
  return chain === "sol" && network === "localnet" ? "sol-rehearsal" : `${chain}-${network}`;
}

// [E2 / I1] Exhaustive: an unknown chain or network throws (UNKNOWN_MARKET); nothing ever falls back to the rehearsal profile or chain id
// 31337, and an L2 swap is never given Ethereum's profile or chain id.
function evmMarketSpec(chain, network) {
  if (!isEvmChain(chain)) throw new ExecutorStateError("UNKNOWN_MARKET", `not an EVM maker chain: ${JSON.stringify(String(chain)).slice(0, 40)}`);
  return marketSpec(chain, network);
}

function ethProfileFor(chain, network) {
  return evmMarketSpec(chain, network).profile;
}

function solProfileForNetwork(network) {
  return marketSpec("sol", network).profile;
}

function ethChainIdFor(chain, network) {
  return evmMarketSpec(chain, network).chainId;
}

function resolveAdapterTimeouts(opts = {}) {
  const legacy = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : null;
  const raw = isPlainObject(opts.timeouts) ? opts.timeouts : {};
  const pick = (key, fallback) => {
    const v = raw[key];
    if (Number.isSafeInteger(v) && v > 0) return v;
    if (legacy !== null) return legacy;
    return fallback;
  };
  return {
    read: pick("read", DEFAULT_TIMEOUTS_MS.read),
    prove: pick("prove", DEFAULT_TIMEOUTS_MS.prove),
    broadcast: pick("broadcast", DEFAULT_TIMEOUTS_MS.broadcast),
  };
}

function anyUrlUsesHttps(urls) {
  for (const u of urls) {
    if (typeof u === "string" && /^https:\/\//i.test(u.trim())) return true;
  }
  return false;
}

function readSolKeypairSeedStrict(keyFilePath) {
  const rawText = readBoundedNoFollow(keyFilePath, 4096, { checkStrictPerms: true });
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ExecutorStateError("INVALID_CONFIG", "Solana key file is not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length !== 64 || !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    throw new ExecutorStateError("INVALID_CONFIG", "Solana key file must be a 64-byte JSON integer array");
  }
  const seed = Buffer.from(parsed.slice(0, 32));
  if (seed.every((b) => b === 0)) {
    seed.fill(0);
    throw new ExecutorStateError("INVALID_CONFIG", "Solana key file contains all-zero seed");
  }
  return seed;
}

function swapFileHasEmbeddedNoidWallet(swapFilePath) {
  try {
    const text = readBoundedNoFollow(swapFilePath, 512 * 1024);
    const parsed = JSON.parse(text);
    return Boolean(isPlainObject(parsed) && parsed.wallet !== null && parsed.wallet !== undefined);
  } catch {
    return false;
  }
}

/**
 * Default subprocess adapters wrapping `swap-cli`, `eth/scripts/live.js`, and `sol/scripts/live.js`.
 * Uses `execFile` with explicit argv arrays (zero shell interpolation), minimal allowlisted child
 * env, per-operation timeouts, URL redaction, fail-closed JSON validation, and secret piping via
 * stdin (never argv).
 */
function createCliAdapters(opts = {}) {
  const liveDefault = opts.live === true;
  // [E6] The packaged program's tools (desktop/lib/program.js `tools`): resources/bin/swap-cli and the app's own executable running
  // eth/sol live.js with ELECTRON_RUN_AS_NODE=1. Explicit swapCliBin / nodeBin / *LiveScript options still win (tests, headless Linux).
  const tools = isPlainObject(opts.tools) ? opts.tools : null;
  const toolPath = (k, i) => (tools && Array.isArray(tools[k]) && typeof tools[k][i] === "string" && tools[k][i] ? tools[k][i] : null);
  const swapCliBin = opts.swapCliBin || toolPath("swapCli", 0) || "swap-cli";
  const nodeBin = opts.nodeBin || toolPath("liveJs", 0) || process.execPath;
  const ethLiveScript = opts.ethLiveScript || toolPath("liveJs", 1) || path.resolve(__dirname, "../../../eth/scripts/live.js");
  const solLiveScript = opts.solLiveScript || toolPath("solLiveJs", 1) || path.resolve(__dirname, "../../../sol/scripts/live.js");
  // live.js runs under the app's own executable when it is Electron: it needs ELECTRON_RUN_AS_NODE=1 (and swap-cli never gets it).
  const nodeEnv =
    (tools && isPlainObject(tools.liveJsEnv) && tools.liveJsEnv.ELECTRON_RUN_AS_NODE === "1") || opts.electronRunAsNode === true || Boolean(process.versions && process.versions.electron)
      ? Object.freeze({ ELECTRON_RUN_AS_NODE: "1" })
      : null;
  // [E7] The in-app maker never writes the hot wallet key to disk: ethKeyStdin() returns a fresh Buffer "0x" + 64 hex, piped to
  // live.js --key-stdin (with a claim's secret as the second line) and zero-filled once written. ethKeyFile stays for the headless maker.
  const ethKeyStdin = typeof opts.ethKeyStdin === "function" ? opts.ethKeyStdin : null;
  // [E7] passphraseStdin() returns a fresh Buffer holding the swap-cli / mm-vault passphrase (no newline); it is piped on stdin
  // (--passphrase-stdin) and zero-filled once written, and never set in a child's environment.
  const passphraseStdin = typeof opts.passphraseStdin === "function" ? opts.passphraseStdin : null;
  // [E3] The Rust reservation ledger and the maker config `swap-cli maker reserve` checks against (in-app: <data>/maker/state/).
  const reservationLedger = typeof opts.reservationLedger === "string" && opts.reservationLedger ? opts.reservationLedger : null;
  const makerConfigPath = typeof opts.makerConfigPath === "string" && opts.makerConfigPath ? opts.makerConfigPath : null;
  const noidRpc = opts.noidRpc || null;
  const noidRpc2 = opts.noidRpc2 || null;
  const noidFixture = opts.noidFixture || null;
  const noidFixture2 = opts.noidFixture2 || null;
  const submitRpcs = Array.isArray(opts.submitRpcs) ? opts.submitRpcs.filter((u) => typeof u === "string" && u.trim()) : [];
  const ethRpc = opts.ethRpc || null;
  const ethRpc2 = opts.ethRpc2 || null;
  const ethFixture = opts.ethFixture || null;
  const ethFixture2 = opts.ethFixture2 || null;
  const ethFromBlockDefault =
    Number.isSafeInteger(opts.ethFromBlock) && opts.ethFromBlock >= 0 ? opts.ethFromBlock : null;
  const solRpc = opts.solRpc || null;
  const solRpc2 = opts.solRpc2 || null;
  const solFixture = opts.solFixture || null;
  const solFixture2 = opts.solFixture2 || null;
  const singleNodeOk = opts.singleNodeOk === true;
  const requireDualNode = opts.requireDualNode === true;
  const allowZeroPeers = opts.allowZeroPeers === true;
  const allowTestnet = opts.allowTestnet === true;
  const allowPreV21 = opts.allowPreV21 === true;
  const allowPlainHttp = opts.allowPlainHttp === true;
  const explicitTransport = opts.transport === "curl" || opts.transport === "tcp" ? opts.transport : null;
  const curlPath = typeof opts.curlPath === "string" && opts.curlPath.trim() ? opts.curlPath.trim() : null;
  const rpcTimeoutS =
    Number.isSafeInteger(opts.rpcTimeoutS) && opts.rpcTimeoutS >= 1 && opts.rpcTimeoutS <= 600
      ? String(opts.rpcTimeoutS)
      : null;
  const spendingWallet = opts.spendingWallet || null;
  const vaultPathDefault = opts.vaultPath || null;
  const passphraseEnvName = opts.passphraseEnvName || "SWAP_PASSPHRASE";
  // HashTimeLockV2 sets F_max = max(50_000, 5 * fee_estimate) and enforces F_max <= 1% of amount.
  // Default 10_000 micro-NOID gives F_max = 50_000 (the protocol floor, valid for swaps >= 5 NOID).
  const feeEstimateMicronoid =
    opts.feeEstimateMicronoid !== undefined ? String(opts.feeEstimateMicronoid) : "10000";
  const ethKeyFile = opts.ethKeyFile || null;
  const solKeyFile = opts.solKeyFile || null;
  const ethMaxFeeGwei = opts.ethMaxFeeGwei !== undefined && opts.ethMaxFeeGwei !== null ? String(opts.ethMaxFeeGwei) : null;
  const ethGasPriceGwei = opts.ethGasPriceGwei !== undefined && opts.ethGasPriceGwei !== null ? String(opts.ethGasPriceGwei) : null;
  const ethPriorityFeeGwei =
    opts.ethPriorityFeeGwei !== undefined && opts.ethPriorityFeeGwei !== null ? String(opts.ethPriorityFeeGwei) : null;
  const ethSweepToDefault = opts.ethSweepTo || null;
  // `live.js claim --margin-s`: its default (M_A = 1800 s, the production profile) is stricter than the rehearsal profile's
  // 300 s, so a local rehearsal chain (short timelocks) needs the profile's own margin passed explicitly.
  const ethMarginS = Number.isSafeInteger(opts.ethMarginS) && opts.ethMarginS >= 1 && opts.ethMarginS <= 86_400 ? String(opts.ethMarginS) : null;
  const ethMinGasReserveWei =
    opts.ethMinGasReserveWei !== undefined && opts.ethMinGasReserveWei !== null
      ? parsePositiveBigInt(opts.ethMinGasReserveWei, "ethMinGasReserveWei")
      : 5_000_000_000_000_000n; // 0.005 ETH minimum gas headroom for pre-accept check
  const addressesCfg = isPlainObject(opts.addresses) ? opts.addresses : {};
  const timeouts = resolveAdapterTimeouts(opts);
  // N-4: the vault lock wait must outlast one whole proof (`timeouts.prove`), plus a margin, capped at the CLI maximum (1800 s).
  const vaultLockTimeoutSecs = Math.min(1800, Math.max(30, Math.ceil(timeouts.prove / 1000) + 60));
  const extraEnv = opts.env && isPlainObject(opts.env) ? opts.env : undefined;
  const execFn = typeof opts.execFn === "function" ? opts.execFn : execFileRaw;

  const invoke = (bin, args, { envOverride = undefined, timeoutMs = timeouts.read, stdinData = undefined } = {}) => {
    for (const a of args) {
      if (typeof a !== "string" || a.includes("\0")) {
        throw new ExecutorStateError("INVALID_ARGV", "subprocess argv must contain only non-null strings");
      }
    }
    const runEnv = bin === nodeBin && nodeEnv ? { ...(envOverride || {}), ...nodeEnv } : envOverride;
    const mergedEnv = extraEnv || runEnv ? { ...(extraEnv || {}), ...(runEnv || {}) } : undefined;
    const pi = args.indexOf(PASS_STDIN_TOKEN);
    if (pi >= 0) {
      if (!passphraseStdin || args[pi - 1] !== "--passphrase-env" || args.indexOf(PASS_STDIN_TOKEN, pi + 1) >= 0 || args.includes(KEY_STDIN_TOKEN) || (stdinData !== undefined && stdinData !== null)) {
        throw new ExecutorStateError("INVALID_ARGV", "the passphrase can only be piped alone on stdin");
      }
      const pass = passphraseStdin();
      if (!Buffer.isBuffer(pass) || pass.length < 12 || pass.length > 4096 || pass.includes(0x0a) || pass.includes(0x0d)) {
        if (Buffer.isBuffer(pass)) pass.fill(0);
        throw new ExecutorStateError("INVALID_PASSPHRASE", "the passphrase must be 12 to 4096 bytes on one line");
      }
      const piped = Buffer.concat([pass, Buffer.from("\n")]);
      pass.fill(0);
      const argv = [...args.slice(0, pi - 1), "--passphrase-stdin", ...args.slice(pi + 1)];
      return Promise.resolve()
        .then(() => execFn(bin, argv, { env: mergedEnv, timeoutMs, stdinData: piped }))
        .finally(() => piped.fill(0));
    }
    const ki = args.indexOf(KEY_STDIN_TOKEN);
    if (ki < 0) return execFn(bin, args, { env: mergedEnv, timeoutMs, stdinData });
    // [E7] --key-file <token> -> --key-stdin, the key as stdin's first line (a claim's secret, if any, as the second).
    if (!ethKeyStdin || bin !== nodeBin || args[ki - 1] !== "--key-file" || args.indexOf(KEY_STDIN_TOKEN, ki + 1) >= 0) {
      throw new ExecutorStateError("INVALID_ARGV", "the hot wallet key can only be piped to live.js once");
    }
    const key = ethKeyStdin();
    if (!Buffer.isBuffer(key) || key.length !== 66 || key[0] !== 0x30 || key[1] !== 0x78) {
      if (Buffer.isBuffer(key)) key.fill(0);
      throw new ExecutorStateError("INVALID_KEY", "the hot wallet key is not 0x and 64 hex characters");
    }
    const rest = stdinData === undefined || stdinData === null ? null : Buffer.isBuffer(stdinData) ? stdinData : Buffer.from(String(stdinData), "utf8");
    const piped = Buffer.concat(rest ? [key, Buffer.from("\n"), rest] : [key, Buffer.from("\n")]);
    key.fill(0);
    const argv = [...args.slice(0, ki - 1), "--key-stdin", ...args.slice(ki + 1)];
    return Promise.resolve()
      .then(() => execFn(bin, argv, { env: mergedEnv, timeoutMs, stdinData: piped }))
      .finally(() => piped.fill(0));
  };
  const ethKeyRef = () => (ethKeyStdin ? KEY_STDIN_TOKEN : requireNonEmptyStr(ethKeyFile, "ethKeyFile"));

  // Pass ONLY the configured swap-cli passphrase env var, and ONLY to swap-cli commands that need it.
  const passArg = () => (passphraseStdin ? PASS_STDIN_TOKEN : passphraseEnvName);
  const passphraseEnv = () => {
    if (passphraseStdin) return undefined; // [E7] piped instead, never in the environment
    const val =
      (extraEnv && typeof extraEnv[passphraseEnvName] === "string" ? extraEnv[passphraseEnvName] : undefined) ??
      (typeof process.env[passphraseEnvName] === "string" ? process.env[passphraseEnvName] : undefined);
    return val !== undefined ? { [passphraseEnvName]: val } : undefined;
  };

  const appendTransportFlags = (args, urls) => {
    if (explicitTransport === "curl" || anyUrlUsesHttps(urls)) {
      args.push("--transport", "curl");
      if (curlPath) args.push("--curl-path", curlPath);
    } else if (explicitTransport === "tcp") {
      args.push("--transport", "tcp");
    }
    if (rpcTimeoutS) args.push("--rpc-timeout", rpcTimeoutS);
    if (allowPlainHttp) args.push("--allow-plain-http");
  };

  const appendMmVaultNoidSourceFlags = (args, { required = true } = {}) => {
    const urls = [];
    if (noidFixture) {
      args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
      if (noidFixture2) args.push("--noid-fixture-2", requireNonEmptyStr(noidFixture2, "noidFixture2"));
    } else if (noidRpc) {
      const rpc = requireNonEmptyStr(noidRpc, "noidRpc");
      args.push("--noid-rpc", rpc);
      urls.push(rpc);
      if (noidRpc2) {
        const rpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
        args.push("--noid-rpc-2", rpc2);
        urls.push(rpc2);
      }
    } else if (required) {
      requireNonEmptyStr(noidRpc, "noidRpc");
    }
    if (singleNodeOk) args.push("--single-node-ok");
    if (requireDualNode) args.push("--require-dual-node");
    if (allowZeroPeers) args.push("--allow-zero-peers");
    if (allowTestnet) args.push("--allow-testnet");
    if (allowPreV21) args.push("--allow-pre-v2-1");
    return urls;
  };

  // N-2: a `claim --replace` re-sends with at least +12.5 % but never above the cap the command line gives, so a STATIC cap makes
  // the second bump underpriced. Each bump therefore raises the configured fee flags by 25 % per step (integer math), up to a ceiling.
  const ethFeeCeilingFactor = Number.isSafeInteger(opts.ethFeeCeilingFactor) && opts.ethFeeCeilingFactor >= 1 ? opts.ethFeeCeilingFactor : 8;
  const GWEI_UNITS = 1_000_000_000n;
  const escalateGwei = (val, steps) => {
    if (!steps || steps < 1) return String(val);
    const text = String(val);
    const m = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(text);
    if (!m) return text; // not a plain decimal: pass it through untouched (live.js validates it)
    const base = BigInt(m[1]) * GWEI_UNITS + BigInt((m[2] || "").padEnd(9, "0"));
    let scaled = (base * 5n ** BigInt(steps)) / 4n ** BigInt(steps);
    const ceiling = base * BigInt(ethFeeCeilingFactor);
    if (scaled > ceiling) scaled = ceiling;
    const whole = scaled / GWEI_UNITS;
    const frac = (scaled % GWEI_UNITS).toString().padStart(9, "0").replace(/0+$/, "");
    return frac.length > 0 ? `${whole}.${frac}` : String(whole);
  };

  const appendEthFeeFlags = (args, network, { includePriority = true, escalation = 0 } = {}) => {
    if (network === "mainnet") {
      args.push("--mainnet", "--max-fee-gwei", escalateGwei(requireNonEmptyStr(ethMaxFeeGwei, "ethMaxFeeGwei"), escalation));
    } else if (ethMaxFeeGwei) {
      args.push("--max-fee-gwei", escalateGwei(ethMaxFeeGwei, escalation));
    } else if (ethGasPriceGwei) {
      args.push("--gas-price-gwei", escalateGwei(ethGasPriceGwei, escalation));
    }
    if (includePriority && ethPriorityFeeGwei && (ethMaxFeeGwei || ethGasPriceGwei)) {
      args.push("--priority-fee-gwei", escalateGwei(ethPriorityFeeGwei, escalation));
    }
  };

  const resolveEthFromBlock = (swap) => {
    if (swap && Number.isSafeInteger(swap.eth_from_block) && swap.eth_from_block >= 0) {
      return swap.eth_from_block;
    }
    return ethFromBlockDefault;
  };

  // Flags shared by `swap-cli tick FILE` and `swap-cli intent FILE --cancel` ("the same chain flags as tick").
  const buildEthObserveFlags = (swap, nowArg, callOpts = {}) => {
    const args = [];
    const urls = [];
        if (noidFixture) {
          args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
          if (noidFixture2) args.push("--noid-fixture", requireNonEmptyStr(noidFixture2, "noidFixture2"));
        } else {
          const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
          args.push("--noid-rpc", nRpc);
          urls.push(nRpc);
          if (noidRpc2) {
            const nRpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
            args.push("--noid-rpc", nRpc2);
            urls.push(nRpc2);
          }
        }
        if (ethFixture) {
          args.push("--eth-fixture", requireNonEmptyStr(ethFixture, "ethFixture"));
          if (ethFixture2) args.push("--eth-fixture", requireNonEmptyStr(ethFixture2, "ethFixture2"));
        } else {
          const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
          args.push("--eth-rpc", eRpc);
          urls.push(eRpc);
          if (ethRpc2) {
            const eRpc2 = requireNonEmptyStr(ethRpc2, "ethRpc2");
            args.push("--eth-rpc", eRpc2);
            urls.push(eRpc2);
          }
        }
        const fromBlock = resolveEthFromBlock(swap);
        if (fromBlock !== null) args.push("--eth-from-block", String(fromBlock));
        const revTx = callOpts.revealTx || (swap && swap.reveal_tx_hash);
        if (typeof revTx === "string" && HEX64_0X_RE.test(revTx)) {
          args.push("--reveal-tx", revTx);
        }
        if (singleNodeOk) args.push("--single-node-ok");
        if (noidFixture && ethFixture && Number.isSafeInteger(nowArg)) {
          args.push("--now", String(nowArg));
        }
        appendTransportFlags(args, urls);
    return { args, urls };
  };

  const adapters = {
    // N-7: the executor treats a fund-htlc answer without a `submit.verdict` as "not sent" only for the real CLI adapters.
    realCli: true,
    // Fail-closed chain execution scope for real CLI adapters: the EVM chains (Ethereum, Base, Arbitrum: one live.js path, each on its own
    // profile and chain id) have complete CLI execution adapters (`sol` and `btc` are refused before quote publication or take acceptance).
    supportedChains: Object.freeze(["eth", "base", "arbitrum"]),

    async mmVaultSync({ vaultPath = vaultPathDefault, dryRun } = {}) {
      const vp = requireNonEmptyStr(vaultPath, "vaultPath");
      const args = ["mm-vault", "sync", "--vault", vp];
      const urls = appendMmVaultNoidSourceFlags(args, { required: true });
      const isDry = dryRun !== undefined ? dryRun === true : !liveDefault;
      if (isDry) args.push("--dry-run");
      // N-4: a sync that queues behind a proof-holding `fund-htlc` must outwait the proof, not give up after seconds.
      args.push("--lock-timeout-secs", String(vaultLockTimeoutSecs));
      appendTransportFlags(args, urls);
      args.push("--json");
      const res = await invoke(swapCliBin, args, { timeoutMs: Math.max(timeouts.read, vaultLockTimeoutSecs * 1000 + timeouts.read) });
      return requireJsonObject(res, "mm-vault sync", VAULT_STATUS_REQUIRED_KEYS);
    },

    async mmVaultStatus({ vaultPath = vaultPathDefault } = {}) {
      const vp = requireNonEmptyStr(vaultPath, "vaultPath");
      const args = ["mm-vault", "status", "--vault", vp];
      const urls = appendMmVaultNoidSourceFlags(args, { required: false });
      appendTransportFlags(args, urls);
      args.push("--json");
      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      return requireJsonObject(res, "mm-vault status", VAULT_STATUS_REQUIRED_KEYS);
    },

    async fundHtlc({ vaultPath = vaultPathDefault, bundleFile, retryPending = false, swap, live } = {}) {
      const vp = requireNonEmptyStr(vaultPath, "vaultPath");
      const isLive = live !== undefined ? live === true : liveDefault;
      const args = ["mm-vault", "fund-htlc", "--vault", vp];
      if (retryPending) {
        args.push("--retry-pending");
      } else {
        const bFile = requireNonEmptyStr(bundleFile || (swap && swap.bundle_file), "bundleFile");
        const sw = requireNonEmptyStr(spendingWallet, "spendingWallet");
        args.push("--alice-bundle", bFile, "--spending-wallet", sw);
      }
      const urls = appendMmVaultNoidSourceFlags(args, { required: true });
      for (const u of submitRpcs) {
        args.push("--submit-rpc", u);
        urls.push(u);
      }
      // [E3] The reservation re-check inside mm-vault fund-htlc (mandatory there in remote Parano1d mode).
      if (!retryPending && reservationLedger) {
        const sid = requireNonEmptyStr(swap && swap.swap_id, "swap.swap_id");
        const amt = requireNonEmptyStr(swap && swap.fill_noid_micro, "swap.fill_noid_micro");
        args.push("--reservation-ledger", reservationLedger, "--reservation", sid, "--amount-micronoid", amt);
      }
      args.push("--passphrase-env", passArg());
      if (!isLive) args.push("--dry-run");
      // N-3: a refusal that happened BEFORE anything was persisted comes back as exit 0 + `status: "refused_before_persist"`.
      args.push("--json-refusals", "--lock-timeout-secs", String(vaultLockTimeoutSecs));
      appendTransportFlags(args, urls);
      args.push("--json");
      const res = await invoke(swapCliBin, args, {
        envOverride: passphraseEnv(),
        timeoutMs: timeouts.prove,
      });
      return requireJsonObject(res, "mm-vault fund-htlc", FUND_HTLC_REQUIRED_KEYS);
    },

    /**
     * [E3] `swap-cli maker reserve`: takes the reservation for a new maker swap before it is accepted. The NOID addresses go along so Rust
     * decides remote mode itself. Refusal throws (the take is declined).
     */
    async reserveSwap({ swap, gasWei = null } = {}) {
      const lp = requireNonEmptyStr(reservationLedger, "reservationLedger");
      const cfg = requireNonEmptyStr(makerConfigPath, "makerConfigPath");
      const chainId = makerChainName(swap && swap.chain, swap && swap.network);
      const args = [
        "maker", "reserve", "--config", cfg, "--ledger", lp,
        "--id", requireNonEmptyStr(swap.swap_id, "swap.swap_id"),
        "--side", requireNonEmptyStr(swap.side, "swap.side"),
        "--chain", chainId,
        "--asset", String(requireNonEmptyStr(swap.asset, "swap.asset")).toLowerCase(),
        "--noid-micro", requireNonEmptyStr(swap.fill_noid_micro, "swap.fill_noid_micro"),
        "--quote-units", requireNonEmptyStr(swap.locked_quote_units, "swap.locked_quote_units"),
      ];
      if (gasWei !== null && gasWei !== undefined) args.push("--gas-wei", String(gasWei));
      if (noidRpc) args.push("--noid-rpc", requireNonEmptyStr(noidRpc, "noidRpc"));
      if (noidRpc2) args.push("--noid-rpc-2", requireNonEmptyStr(noidRpc2, "noidRpc2"));
      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      return requireJsonObject(res, "maker reserve", ["ok", "ledger"]);
    },

    /** [E3] `swap-cli maker release`: closes a swap's reservation (settled / refunded / aborted) with the gas it spent. */
    async releaseSwap({ swap, outcome, gasWeiSpent = null } = {}) {
      const lp = requireNonEmptyStr(reservationLedger, "reservationLedger");
      if (!["settled", "refunded", "aborted"].includes(outcome)) throw new ExecutorStateError("INVALID_ARGS", "release outcome invalid");
      const args = ["maker", "release", "--ledger", lp, "--id", requireNonEmptyStr(swap && swap.swap_id, "swap.swap_id"), "--outcome", outcome];
      if (gasWeiSpent !== null && gasWeiSpent !== undefined) args.push("--gas-wei-spent", String(gasWeiSpent));
      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      return requireJsonObject(res, "maker release", ["ok", "ledger"]);
    },

    /** [E3] `swap-cli maker ledger`: the reservations and aggregate exposure ({ reservations: [] } before the first reserve). */
    async ledgerStatus() {
      const lp = requireNonEmptyStr(reservationLedger, "reservationLedger");
      try {
        const res = await invoke(swapCliBin, ["maker", "ledger", "--ledger", lp], { timeoutMs: timeouts.read });
        return requireJsonObject(res, "maker ledger", ["ok", "ledger", "reservations"]);
      } catch (e) {
        if (e && /no ledger file yet/.test(String(e.message))) return { ok: true, ledger: null, reservations: [] };
        throw e;
      }
    },

    /** [E3] `swap-cli maker ledger --check`: the re-check right before the counter-lock. Throws when refused. */
    async ledgerCheck({ swap, quoteUnits = null } = {}) {
      const lp = requireNonEmptyStr(reservationLedger, "reservationLedger");
      const args = ["maker", "ledger", "--ledger", lp, "--check", requireNonEmptyStr(swap && swap.swap_id, "swap.swap_id")];
      if (quoteUnits !== null && quoteUnits !== undefined) args.push("--quote-units", String(quoteUnits));
      if (noidRpc) args.push("--noid-rpc", requireNonEmptyStr(noidRpc, "noidRpc"));
      if (noidRpc2) args.push("--noid-rpc-2", requireNonEmptyStr(noidRpc2, "noidRpc2"));
      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      return requireJsonObject(res, "maker ledger", ["ok", "ledger"]);
    },

    /** v0.8.0 P1 deadline slack: may a take on this market be accepted now? `swap-cli maker take-check` at the Parano1d tip (the
     * height the swap would be created at). Answers `{ ok: true, window }` or `{ ok: false, code, reason }`. */
    async takeSlackCheck({ swap } = {}) {
      const chain = makerChainName(requireNonEmptyStr(swap && swap.chain, "swap.chain"), requireNonEmptyStr(swap && swap.network, "swap.network"));
      const tip = await adapters.readTip();
      const res = await invoke(swapCliBin, ["maker", "take-check", "--chain", chain, "--noid-tip", String(tip)], { timeoutMs: timeouts.read });
      return requireJsonObject(res, "maker take-check", ["ok"]);
    },

    async readTip() {
      const args = ["noid-preflight"];
      const urls = [];
      if (noidFixture) {
        args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
      } else {
        const rpc = requireNonEmptyStr(noidRpc, "noidRpc");
        args.push("--noid-rpc", rpc);
        urls.push(rpc);
      }
      if (allowZeroPeers) args.push("--allow-zero-peers");
      if (allowTestnet) args.push("--allow-testnet");
      if (allowPreV21) args.push("--allow-pre-v2-1");
      appendTransportFlags(args, urls);
      args.push("--json");
      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      const json = requireJsonObject(res, "noid-preflight");
      const tip =
        (isPlainObject(json.protocol) ? json.protocol.tip_height : undefined) ??
        json.height ??
        json.block_count ??
        json.tip;
      if (!Number.isSafeInteger(tip) || tip < 0) {
        throw new Error("failed to read Parano1d tip height from noid-preflight");
      }
      return tip;
    },

    async walletSetup(actionArgs = {}, swap = {}) {
      const role = actionArgs.role || swap.role;
      const chain = actionArgs.chain || swap.chain;
      const orderSnap = (swap && swap.order_snapshot) || {};
      const expectedCounter = orderSnap.maker_quote_addr || null;
      const aliceNoid =
        opts.aliceNoid ||
        orderSnap.maker_noid ||
        addressesCfg.makerNoid ||
        addressesCfg.noid ||
        null;

      let counterAddr = null;
      if (isEvmChain(chain)) {
        const kf = ethKeyRef();
        const args = [ethLiveScript, "address", "--key-file", kf];
        if (expectedCounter) args.push("--expect", expectedCounter);
        const res = await invoke(nodeBin, args, { timeoutMs: timeouts.read });
        const json = requireJsonObject(res, "eth live.js address");
        counterAddr = requireNonEmptyStr(json.address, "eth address");
      } else if (chain === "sol") {
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        const args = [solLiveScript, "address", "--key-file", kf];
        if (expectedCounter) args.push("--expect", expectedCounter);
        const res = await invoke(nodeBin, args, { timeoutMs: timeouts.read });
        const json = requireJsonObject(res, "sol live.js address");
        counterAddr = requireNonEmptyStr(json.address || json.pubkey, "sol address");
      } else if (chain === "btc") {
        const btcPk = orderSnap.btc_pubkey || addressesCfg.btcPubkey || null;
        counterAddr = requireNonEmptyStr(expectedCounter || btcPk, "btc counter address");
        if (role === "alice") {
          return {
            alice_noid: requireNonEmptyStr(aliceNoid, "aliceNoid"),
            alice_counter_addr: counterAddr,
            ...(btcPk ? { alice_btc_pubkey: btcPk } : {}),
          };
        }
        return {
          bob_counter_addr: counterAddr,
          ...(btcPk ? { bob_btc_pubkey: btcPk } : {}),
        };
      } else {
        throw new ExecutorStateError("UNSUPPORTED_CHAIN", `walletSetup CLI adapter does not support chain "${chain}"`);
      }

      if (role === "alice") {
        return {
          alice_noid: requireNonEmptyStr(aliceNoid, "aliceNoid"),
          alice_counter_addr: counterAddr,
        };
      }
      return { bob_counter_addr: counterAddr };
    },

    async signMessage(actionArgs = {}, swap = {}) {
      const chain = actionArgs.chain || swap.chain;
      const text = requireNonEmptyStr(actionArgs.text, "signMessage.text");

      if (isEvmChain(chain)) {
        const kf = ethKeyRef();
        const messageHex = "0x" + Buffer.from(text, "utf8").toString("hex");
        const res = await invoke(
          nodeBin,
          [ethLiveScript, "sign-message", "--key-file", kf, "--message-hex", messageHex],
          { timeoutMs: timeouts.read },
        );
        const json = requireJsonObject(res, "eth live.js sign-message");
        const signature = requireNonEmptyStr(json.signature, "eth signature");
        return { signature, address: json.address || null };
      }

      if (chain === "sol") {
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        const seed = readSolKeypairSeedStrict(kf);
        let pkcs8 = null;
        try {
          pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
          const privKey = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
          const sigBuf = crypto.sign(null, Buffer.from(text, "utf8"), privKey);
          return { signature: sigBuf.toString("hex") };
        } finally {
          seed.fill(0);
          if (pkcs8) pkcs8.fill(0);
        }
      }

      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `signMessage CLI adapter does not support chain "${chain}"`);
    },

    async checkBobReady(swap = {}) {
      const chain = swap.chain;
      if (isEvmChain(chain)) {
        const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
        const kf = ethKeyRef();

        // Post-joinBob: use `eth/scripts/live.js reserve --role bob --swap FILE` (handles exit code 3).
        if (swap.swap_file_ready && typeof swap.swap_file === "string" && swap.swap_file.length > 0) {
          const args = [ethLiveScript, "reserve", "--role", "bob", "--swap", swap.swap_file, "--key-file", kf];
          appendEthFeeFlags(args, swap.network, { includePriority: false });
          let json;
          try {
            const res = await invoke(nodeBin, args, { envOverride: { ETH_RPC_URL: eRpc }, timeoutMs: timeouts.read });
            json = requireJsonObject(res, "eth live.js reserve");
          } catch (err) {
            if (err && err.exitCode === 3 && isPlainObject(err.json)) {
              json = err.json;
            } else {
              throw err;
            }
          }
          const covered = json.covered === true;
          return { depositCovered: covered, approvalInForce: covered, details: json };
        }

        // Pre-accept hot-balance gate: verify ETH (+ ERC-20 token) balance covers locked_quote_units.
        const orderSnap = swap.order_snapshot || {};
        const addr = requireNonEmptyStr(swap.maker_quote_addr || orderSnap.maker_quote_addr, "maker_quote_addr");
        const requiredQuote = parsePositiveBigInt(String(swap.locked_quote_units), "locked_quote_units");
        const isErc20 = swap.asset === "USDT" || swap.asset === "USDC";
        const args = [ethLiveScript, "balance", "--address", addr];
        if (isErc20) {
          const spec = ob.resolveOrderSpec(swap.chain, swap.network, swap.asset, opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {});
          if (!spec.ok) throw new ExecutorStateError(spec.code || "INVALID_SPEC", spec.why);
          args.push("--token", requireNonEmptyStr(spec.assetSpec.tokenAddress, "ethToken"));
        }
        const res = await invoke(nodeBin, args, { envOverride: { ETH_RPC_URL: eRpc }, timeoutMs: timeouts.read });
        const json = requireJsonObject(res, "eth live.js balance");
        const ethBal = BigInt(requireNonEmptyStr(String(json.balanceWei), "balanceWei"));
        let covered;
        if (isErc20) {
          const tokBal = BigInt(requireNonEmptyStr(String(json.tokenBalance), "tokenBalance"));
          covered = tokBal >= requiredQuote && ethBal >= ethMinGasReserveWei;
        } else {
          covered = ethBal >= requiredQuote + ethMinGasReserveWei;
        }
        return { depositCovered: covered, approvalInForce: covered, details: json };
      }

      if (chain === "sol") {
        const sRpc = requireNonEmptyStr(solRpc, "solRpc");
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        const args = [solLiveScript, "balance", "--key-file", kf, "--rpc", sRpc];
        if (solRpc2) args.push("--rpc", requireNonEmptyStr(solRpc2, "solRpc2"));
        if (swap.asset && swap.asset !== "SOL") args.push("--asset", swap.asset.toLowerCase());
        const res = await invoke(nodeBin, args, { timeoutMs: timeouts.read });
        const json = requireJsonObject(res, "sol live.js balance");
        const requiredQuote = parsePositiveBigInt(String(swap.locked_quote_units), "locked_quote_units");
        const balRaw =
          swap.asset && swap.asset !== "SOL"
            ? json.tokenBalance ?? json.ataBalance ?? json.balanceUnits
            : json.lamports ?? json.balanceLamports;
        const bal = balRaw !== undefined && balRaw !== null ? BigInt(String(balRaw)) : 0n;
        const covered = bal >= requiredQuote;
        return { depositCovered: covered, approvalInForce: covered, details: json };
      }

      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `checkBobReady CLI adapter does not support chain "${chain}"`);
    },

    async prepareAlice(actionArgs, swap) {
      const outSwap = requireNonEmptyStr(
        swap.swap_file || (swap.session_dir ? path.join(swap.session_dir, `${swap.swap_id}.swap.json`) : null),
        "swap_file",
      );
      const outBundle = requireNonEmptyStr(
        swap.bundle_file || (swap.session_dir ? path.join(swap.session_dir, `${swap.swap_id}.bundle.json`) : null),
        "bundle_file",
      );
      const orderSnap = swap.order_snapshot || {};
      const aliceNoid = requireNonEmptyStr(
        (actionArgs && actionArgs.alice_noid) || orderSnap.maker_noid || opts.aliceNoid,
        "aliceNoid",
      );
      const bobNoid = requireNonEmptyStr(actionArgs && actionArgs.bob_noid, "bob_noid");
      const bobCounter = requireNonEmptyStr(actionArgs && actionArgs.bob_counter_addr, "bob_counter_addr");
      const amountMicro = requireNonEmptyStr(String(actionArgs.fill_noid_micro), "fill_noid_micro");
      const quoteUnits = requireNonEmptyStr(String(actionArgs.locked_quote_units), "locked_quote_units");
      const hCreateVal =
        actionArgs && Number.isSafeInteger(actionArgs.h_create)
          ? actionArgs.h_create
          : Number.isSafeInteger(opts.hCreate)
            ? opts.hCreate
            : await adapters.readTip();
      if (!Number.isSafeInteger(hCreateVal) || hCreateVal < 0) {
        throw new ExecutorStateError("INVALID_CONFIG", "h_create must be a non-negative integer");
      }

      const spec = ob.resolveOrderSpec(swap.chain, swap.network, swap.asset, opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {});
      if (!spec.ok) throw new ExecutorStateError(spec.code || "INVALID_SPEC", spec.why);

      if (swap.chain === "sol") {
        const programId = requireNonEmptyStr(spec.pinnedProgram, "programId");
        const aliceReceiver = requireNonEmptyStr(
          (actionArgs && actionArgs.alice_counter_addr) || orderSnap.maker_quote_addr || opts.solAliceReceiver,
          "aliceReceiver",
        );
        const args = [
          "sol",
          "new-alice",
          "--out",
          outSwap,
          "--bundle",
          outBundle,
          "--profile",
          solProfileForNetwork(swap.network),
          "--asset",
          swap.asset.toLowerCase(),
          "--sol-amount-units",
          quoteUnits,
          "--program-id",
          programId,
          "--alice-receiver",
          aliceReceiver,
          "--bob-sender",
          bobCounter,
          "--alice-noid",
          aliceNoid,
          "--bob-noid",
          bobNoid,
          "--amount-micronoid",
          amountMicro,
          "--fee-estimate",
          feeEstimateMicronoid,
          "--h-create",
          String(hCreateVal),
          "--passphrase-env",
          passArg(),
        ];
        const res = await invoke(swapCliBin, args, { envOverride: passphraseEnv(), timeoutMs: timeouts.prove });
        const json = requireJsonObject(res, "sol new-alice");
        const bundleText = readBoundedNoFollow(outBundle, HV2.MAX_BUNDLE_CHARS);
        // [LOW-5] Fail closed: NEVER silently fall back to raw SHA-256 of bundleText!
        const digest = normalizeDigestHex64(json.public_digest);
        if (!digest) {
          throw new Error("sol new-alice did not emit valid 64-hex public_digest");
        }
        const hashlock =
          (typeof json.hashlock === "string" ? normalizeHashlock(json.hashlock) : null) ||
          extractHashlockFromBundleText(bundleText);
        return {
          bundle_text: bundleText,
          digest,
          hashlock,
          contract_root: json.contract_root || extractContractRootFromBundleText(bundleText),
          swap_file: outSwap,
          bundle_file: outBundle,
        };
      }

      if (isEvmChain(swap.chain)) {
        const isErc20 = swap.asset === "USDT" || swap.asset === "USDC";
        const ethContract = requireNonEmptyStr(
          isErc20 ? spec.netSpec.pinnedErc20Contract : spec.netSpec.pinnedContract,
          "ethContract",
        );
        const aliceReceiver = requireNonEmptyStr(
          (actionArgs && actionArgs.alice_counter_addr) || orderSnap.maker_quote_addr || opts.ethAliceReceiver,
          "ethReceiver",
        );
        const chainId = String(ethChainIdFor(swap.chain, swap.network));
        const profile = ethProfileFor(swap.chain, swap.network);
        const args = [
          "new-alice",
          "--out",
          outSwap,
          "--alice",
          aliceNoid,
          "--bob",
          bobNoid,
          "--amount",
          amountMicro,
          "--fee-estimate",
          feeEstimateMicronoid,
          "--h-create",
          String(hCreateVal),
          "--eth-contract",
          ethContract,
          "--eth-chain-id",
          chainId,
          "--eth-receiver",
          aliceReceiver,
          "--eth-sender",
          bobCounter,
          "--profile",
          profile,
          "--contract-version",
          String(swapContractVersion(swap, spec.netSpec)),
          "--passphrase-env",
          passArg(),
        ];
        if (isErc20) {
          args.push(
            "--eth-asset",
            swap.asset.toLowerCase(),
            "--eth-amount-units",
            quoteUnits,
            "--eth-token",
            requireNonEmptyStr(spec.assetSpec.tokenAddress, "ethToken"),
            "--eth-lock-kind",
            "poseidon",
            "--variant",
            "raw",
          );
        } else {
          args.push("--eth-amount-wei", quoteUnits, "--eth-lock-kind", "poseidon", "--variant", "raw");
        }
        const { stdout, stderr } = await invoke(swapCliBin, args, {
          envOverride: passphraseEnv(),
          timeoutMs: timeouts.prove,
        });
        const bundleText = stdout.trim();
        if (!bundleText) throw new Error("new-alice produced empty bundle output");
        // [LOW-5] Fail closed: NEVER silently fall back to raw SHA-256 of bundleText!
        const dm = BUNDLE_DIGEST_RE.exec(stderr || "");
        if (!dm) {
          throw new Error("new-alice did not emit 'bundle digest: <64 hex>' on stderr");
        }
        writeFileAtomic0600(outBundle, bundleText + "\n", { exclusive: false });
        return {
          bundle_text: bundleText,
          digest: dm[1].toLowerCase(),
          hashlock: extractHashlockFromBundleText(bundleText),
          contract_root: extractContractRootFromBundleText(bundleText),
          swap_file: outSwap,
          bundle_file: outBundle,
        };
      }

      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `prepareAlice CLI adapter does not support chain "${swap.chain}"`);
    },

    async joinBob(_actionArgs, swap) {
      const outSwap = requireNonEmptyStr(
        swap.swap_file || (swap.session_dir ? path.join(swap.session_dir, `${swap.swap_id}.swap.json`) : null),
        "swap_file",
      );
      const bundleFile = requireNonEmptyStr(swap.bundle_file, "bundle_file");
      const orderSnap = swap.order_snapshot || {};
      const bobNoid = requireNonEmptyStr(orderSnap.maker_noid || opts.bobNoid, "bobNoid");
      const bobSender = requireNonEmptyStr(orderSnap.maker_quote_addr || opts.bobSender, "bobSender");
      const amountMicro = requireNonEmptyStr(String(swap.fill_noid_micro), "fill_noid_micro");
      const quoteUnits = requireNonEmptyStr(String(swap.locked_quote_units), "locked_quote_units");

      const spec = ob.resolveOrderSpec(swap.chain, swap.network, swap.asset, opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {});
      if (!spec.ok) throw new ExecutorStateError(spec.code || "INVALID_SPEC", spec.why);

      if (swap.chain === "sol") {
        const programId = requireNonEmptyStr(spec.pinnedProgram, "programId");
        const args = [
          "sol",
          "new-bob",
          "--bundle",
          bundleFile,
          "--out",
          outSwap,
          "--profile",
          solProfileForNetwork(swap.network),
          "--asset",
          swap.asset.toLowerCase(),
          "--sol-amount-units",
          quoteUnits,
          "--amount-micronoid",
          amountMicro,
          "--program-id",
          programId,
          "--bob-noid",
          bobNoid,
          "--bob-sender",
          bobSender,
          "--passphrase-env",
          passArg(),
        ];
        const res = await invoke(swapCliBin, args, { envOverride: passphraseEnv(), timeoutMs: timeouts.prove });
        const json = requireJsonObject(res, "sol new-bob");
        const digest = normalizeDigestHex64(json.public_digest);
        if (!digest) throw new Error("sol new-bob did not emit public_digest");
        return { exit_code: 0, digest, swap_file: outSwap };
      }

      if (isEvmChain(swap.chain)) {
        const isErc20 = swap.asset === "USDT" || swap.asset === "USDC";
        const ethContract = requireNonEmptyStr(
          isErc20 ? spec.netSpec.pinnedErc20Contract : spec.netSpec.pinnedContract,
          "ethContract",
        );
        const args = [
          "new-bob",
          "--bundle",
          bundleFile,
          "--out",
          outSwap,
          "--bob",
          bobNoid,
          "--amount",
          amountMicro,
          "--eth-chain-id",
          String(ethChainIdFor(swap.chain, swap.network)),
          "--eth-contract",
          ethContract,
          "--eth-sender",
          bobSender,
          "--profile",
          ethProfileFor(swap.chain, swap.network),
          "--contract-version",
          String(swapContractVersion(swap, spec.netSpec)),
        ];
        if (isErc20) {
          args.push(
            "--eth-asset",
            swap.asset.toLowerCase(),
            "--eth-amount-units",
            quoteUnits,
            "--eth-token",
            requireNonEmptyStr(spec.assetSpec.tokenAddress, "ethToken"),
            "--eth-lock-kind",
            "poseidon",
            "--variant",
            "raw",
          );
        } else {
          args.push("--eth-amount-wei", quoteUnits, "--eth-lock-kind", "poseidon", "--variant", "raw");
        }
        const { stderr } = await invoke(swapCliBin, args, { timeoutMs: timeouts.prove });
        const dm = BUNDLE_DIGEST_RE.exec(stderr || "");
        if (!dm) throw new Error("new-bob did not emit bundle digest on stderr");
        return { exit_code: 0, digest: dm[1].toLowerCase(), swap_file: outSwap };
      }

      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `joinBob CLI adapter does not support chain "${swap.chain}"`);
    },

    async tickSwap(swap, nowArg, callOpts = {}) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      const isLive = callOpts.readOnly === true ? false : callOpts.live !== undefined ? callOpts.live === true : liveDefault;
      const urls = [];

      let args;
      if (swap.chain === "sol") {
        args = ["sol", "tick", "--swap", swapFile];
        if (noidFixture) {
          args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
        } else {
          const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
          args.push("--noid-rpc", nRpc);
          urls.push(nRpc);
          if (noidRpc2) {
            const nRpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
            args.push("--noid-rpc-2", nRpc2);
            urls.push(nRpc2);
          }
        }
        if (solFixture) {
          args.push("--sol-fixture", requireNonEmptyStr(solFixture, "solFixture"));
          if (solFixture2) args.push("--sol-fixture-2", requireNonEmptyStr(solFixture2, "solFixture2"));
        } else {
          const sRpc = requireNonEmptyStr(solRpc, "solRpc");
          args.push("--sol-rpc", sRpc);
          urls.push(sRpc);
          if (solRpc2) {
            const sRpc2 = requireNonEmptyStr(solRpc2, "solRpc2");
            args.push("--sol-rpc-2", sRpc2);
            urls.push(sRpc2);
          }
        }
        if (singleNodeOk) args.push("--single-node-ok");
        if (noidFixture && solFixture && Number.isSafeInteger(nowArg)) {
          args.push("--now", String(nowArg));
        }
        appendTransportFlags(args, urls);
        if (isLive) args.push("--write");
      } else if (isEvmChain(swap.chain)) {
        // Positional FILE (never `--swap`) for `swap-cli tick`.
        const flagsBuilt = buildEthObserveFlags(swap, nowArg, callOpts);
        args = ["tick", swapFile, ...flagsBuilt.args];
        urls.push(...flagsBuilt.urls);
        if (isLive) args.push("--apply");
      } else {
        throw new ExecutorStateError("UNSUPPORTED_CHAIN", `tickSwap CLI adapter does not support chain "${swap.chain}"`);
      }

      const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
      const json = requireJsonObject(res, "tickSwap", isEvmChain(swap.chain) ? ETH_TICK_REQUIRED_KEYS : TICK_REQUIRED_KEYS);
      const out = { ...json };
      const normalizedPhase = out.phase ?? out.phase_after ?? out.next_phase ?? null;
      if (normalizedPhase !== null) out.phase = normalizedPhase;
      return out;
    },

    /**
     * N-2: `swap-cli intent FILE --cancel` with the SAME chain flags as `tick`. swap-cli itself refuses when the chain shows
     * the effect, when the send is in a node's mempool, or when the intent is too young (REVIEW-5 R5-5), so calling it on a
     * failed dispatch can never release a spend that is out. Resolves `{cancelled, refused, message}`; never throws on a refusal.
     */
    async cancelIntent(swap, nowArg, { walletChecked = false } = {}) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      if (!swap || !isEvmChain(swap.chain)) {
        return { cancelled: false, refused: true, message: "intent --cancel is wired for the EVM chains only" };
      }
      const built = buildEthObserveFlags(swap, nowArg, { revealTx: null });
      const args = ["intent", swapFile, "--cancel", ...built.args];
      // `--i-checked-the-wallet` is the operator's word that no funding is pending in the spending wallet. The daemon passes it
      // ONLY for a vault-funded `fund_noid` whose vault it has just asked (`fund-htlc --retry-pending` -> no_pending_tx, and
      // `mm-vault status` -> idle): the vault state file is the authoritative record of every spend of that wallet.
      if (walletChecked === true) args.push("--i-checked-the-wallet");
      try {
        const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.read });
        const json = isPlainObject(res.json) ? res.json : {};
        return { cancelled: json.cancelled !== undefined && json.cancelled !== null && json.cancelled !== false, refused: false, json };
      } catch (err) {
        return { cancelled: false, refused: true, message: redactUrls(err && err.message ? err.message : "intent --cancel failed").slice(0, 300) };
      }
    },

    /** N-10: the current Ethereum block number (read-only, via `live.js balance`), used to pin a swap's `eth_from_block`. */
    async readEthTip() {
      const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
      const res = await invoke(
        nodeBin,
        [ethLiveScript, "balance", "--address", "0x0000000000000000000000000000000000000000"],
        { envOverride: { ETH_RPC_URL: eRpc }, timeoutMs: timeouts.read },
      );
      const json = requireJsonObject(res, "eth live.js balance", ["blockNumber"]);
      if (!Number.isSafeInteger(json.blockNumber) || json.blockNumber < 0) {
        throw new Error("eth live.js balance returned an invalid blockNumber");
      }
      return json.blockNumber;
    },

    /**
     * N-2: is a transaction from this swap's Ethereum signer waiting in the mempool (pending nonce > latest nonce)? A re-dispatch
     * of a held lock is only safe when nothing of ours is in flight.
     */
    async ethSignerPending() {
      const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
      const kf = ethKeyRef();
      const addrRes = await invoke(nodeBin, [ethLiveScript, "address", "--key-file", kf], { timeoutMs: timeouts.read });
      const addr = requireNonEmptyStr(requireJsonObject(addrRes, "eth live.js address", ["address"]).address, "eth address");
      const res = await invoke(nodeBin, [ethLiveScript, "balance", "--address", addr], {
        envOverride: { ETH_RPC_URL: eRpc },
        timeoutMs: timeouts.read,
      });
      const json = requireJsonObject(res, "eth live.js balance", ["nonceLatest", "noncePending"]);
      return { pending: Number(json.noncePending) > Number(json.nonceLatest), nonceLatest: json.nonceLatest, noncePending: json.noncePending };
    },

    async prepareLockApproval(swap, tickRes = {}, nowArg) {
      if (!swap || !isEvmChain(swap.chain)) return null;
      // Preserve explicit pre-computed approvals (e.g. unit tests) when all three fields are valid.
      if (
        tickRes &&
        tickRes.approved_intent !== undefined &&
        tickRes.approved_intent !== null &&
        typeof tickRes.approved_terms === "string" &&
        tickRes.approved_terms.length === 64 &&
        tickRes.approved_at !== undefined &&
        tickRes.approved_at !== null
      ) {
        return {
          approved_intent: String(tickRes.approved_intent),
          approved_terms: tickRes.approved_terms,
          approved_at: String(tickRes.approved_at),
        };
      }
      // Run fresh read-only `swap-cli tick` and derive exact approval hash BEFORE burning tombstones!
      const precheckTick = await adapters.tickSwap(swap, nowArg, { live: false, readOnly: true });
      return deriveEthLockApproval(precheckTick);
    },

    async lockCounter(swap, tickRes = {}, nowArg) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      if (swap.chain === "sol") {
        const sRpc = requireNonEmptyStr(solRpc, "solRpc");
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        // Wire `swap-cli sol intent set` when tickRes supplies lock intent parameters.
        if (
          tickRes &&
          typeof tickRes.lock_id === "string" &&
          typeof tickRes.escrow_pda === "string" &&
          Number.isSafeInteger(tickRes.timelock)
        ) {
          await invoke(
            swapCliBin,
            [
              "sol",
              "intent",
              "set",
              "--swap",
              swapFile,
              "--kind",
              "lock_sol",
              "--lock-id",
              tickRes.lock_id,
              "--escrow-pda",
              tickRes.escrow_pda,
              "--timelock",
              String(tickRes.timelock),
            ],
            { timeoutMs: timeouts.read },
          );
        }
        const args = [solLiveScript, "lock", "--swap", swapFile, "--rpc", sRpc];
        if (solRpc2) args.push("--rpc", requireNonEmptyStr(solRpc2, "solRpc2"));
        args.push("--key-file", kf);
        if (liveDefault) args.push("--send");
        const res = await invoke(nodeBin, args, { timeoutMs: timeouts.broadcast });
        return requireJsonObject(res, "sol live.js lock");
      }
      if (isEvmChain(swap.chain)) {
        const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
        const kf = ethKeyRef();
        const approval =
          tickRes &&
          tickRes.approved_intent !== undefined &&
          tickRes.approved_intent !== null &&
          typeof tickRes.approved_terms === "string" &&
          tickRes.approved_at !== undefined &&
          tickRes.approved_at !== null
            ? {
                approved_intent: String(tickRes.approved_intent),
                approved_terms: tickRes.approved_terms,
                approved_at: String(tickRes.approved_at),
              }
            : await adapters.prepareLockApproval(swap, tickRes, nowArg);
        if (!approval || !approval.approved_intent || !approval.approved_terms || !approval.approved_at) {
          throw new ExecutorStateError(
            "MISSING_APPROVAL",
            "eth/scripts/live.js lock requires approved_intent, approved_terms, and approved_at",
          );
        }
        const args = [
          ethLiveScript,
          "lock",
          "--swap",
          swapFile,
          "--key-file",
          kf,
          "--chain-id",
          String(ethChainIdFor(swap.chain, swap.network)),
          "--approved-intent",
          approval.approved_intent,
          "--approved-terms",
          approval.approved_terms,
          "--approved-at",
          approval.approved_at,
        ];
        appendEthFeeFlags(args, swap.network, { includePriority: true });
        if (!liveDefault) args.push("--dry-run");
        const res = await invoke(nodeBin, args, {
          envOverride: { ETH_RPC_URL: eRpc },
          timeoutMs: timeouts.broadcast,
        });
        return requireJsonObject(res, "eth live.js lock");
      }
      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `lockCounter CLI adapter does not support chain "${swap.chain}"`);
    },

    async revealCounter(swap, _tickRes = {}, nowArg, callOpts = {}) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      const isLive = callOpts.live !== undefined ? callOpts.live === true : liveDefault;

      if (swap.chain === "sol") {
        const sRpc = requireNonEmptyStr(solRpc, "solRpc");
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        const args = [solLiveScript, "claim", "--swap", swapFile, "--rpc", sRpc];
        if (solRpc2) args.push("--rpc", requireNonEmptyStr(solRpc2, "solRpc2"));
        args.push("--key-file", kf);
        if (isLive) args.push("--send");

        // Pipe swap secret via stdin (NEVER argv, NEVER temp file); zero buffer in finally.
        const secRes = await invoke(
          swapCliBin,
          ["sol", "secret", "--swap", swapFile, "--passphrase-env", passArg()],
          { envOverride: passphraseEnv(), timeoutMs: timeouts.read },
        );
        const secretBuf = Buffer.from(secRes.stdout.trim() + "\n", "utf8");
        if (secretBuf.length < 64) {
          secretBuf.fill(0);
          throw new Error("swap-cli sol secret returned invalid secret output");
        }
        try {
          const res = await invoke(nodeBin, args, {
            timeoutMs: timeouts.broadcast,
            stdinData: secretBuf,
          });
          return requireJsonObject(res, "sol live.js claim");
        } finally {
          secretBuf.fill(0);
        }
      }

      if (isEvmChain(swap.chain)) {
        const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
        const kf = ethKeyRef();
        const args = [
          ethLiveScript,
          "claim",
          "--swap",
          swapFile,
          "--key-file",
          kf,
          "--chain-id",
          String(ethChainIdFor(swap.chain, swap.network)),
        ];
        appendEthFeeFlags(args, swap.network, {
          includePriority: true,
          escalation: callOpts.replace === true && Number.isSafeInteger(callOpts.feeEscalation) ? callOpts.feeEscalation : 0,
        });
        if (ethMarginS) args.push("--margin-s", ethMarginS);
        if (callOpts.replace === true) {
          args.push("--replace");
          if (typeof callOpts.replaceTx === "string" && HEX64_0X_RE.test(callOpts.replaceTx)) {
            args.push("--replace-tx", callOpts.replaceTx);
          }
        }
        if (!isLive && callOpts.pipeSecretInDryRun !== true) {
          args.push("--dry-run");
          const res = await invoke(nodeBin, args, {
            envOverride: { ETH_RPC_URL: eRpc },
            timeoutMs: timeouts.broadcast,
          });
          return requireJsonObject(res, "eth live.js claim --dry-run");
        }

        // Extract secret via `swap-cli secret` and pipe via stdin (`--secret-stdin`), NEVER on argv!
        const secRes = await invoke(
          swapCliBin,
          ["secret", swapFile, "--passphrase-env", passArg()],
          { envOverride: passphraseEnv(), timeoutMs: timeouts.read },
        );
        const secLine = (secRes.stdout || "").trim();
        if (!HEX64_0X_RE.test(secLine) && !/^[0-9a-f]{64}$/i.test(secLine)) {
          throw new Error("swap-cli secret returned invalid 32-byte hex secret");
        }
        const secretBuf = Buffer.from(secLine + "\n", "utf8");
        args.push("--secret-stdin");
        if (!isLive) args.push("--dry-run");
        try {
          const res = await invoke(nodeBin, args, {
            envOverride: { ETH_RPC_URL: eRpc },
            timeoutMs: timeouts.broadcast,
            stdinData: secretBuf,
          });
          const out = requireJsonObject(res, "eth live.js claim");
          if (res.sentTxHash && !out.txHash) out.txHash = res.sentTxHash;
          if (res.sentTxHash) out.sentTxHash = res.sentTxHash;
          return out;
        } catch (err) {
          // [C-2 / M-8] Exit code 3: claim mined & REVERTED -> secret IS PUBLIC!
          // Immediately parse stdout JSON and call `swap-cli tick --apply --reveal-tx <txHash>`!
          if (
            err &&
            err.exitCode === 3 &&
            isPlainObject(err.json) &&
            err.json.reverted === true &&
            err.json.secretPublic === true
          ) {
            const revertedTx = typeof err.json.txHash === "string" ? err.json.txHash : err.sentTxHash;
            let revealRecorded = false;
            if (isLive && typeof revertedTx === "string" && HEX64_0X_RE.test(revertedTx)) {
              await adapters.tickSwap(swap, nowArg, { live: true, revealTx: revertedTx });
              revealRecorded = true;
            }
            return {
              ...err.json,
              txHash: revertedTx || err.json.txHash || null,
              exitCode: 3,
              revealRecorded,
            };
          }
          throw err;
        } finally {
          secretBuf.fill(0);
        }
      }

      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `revealCounter CLI adapter does not support chain "${swap.chain}"`);
    },

    async claimNoid(swap, _tickRes = {}, nowArg) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      const urls = [];
      if (swap.chain === "sol") {
        const args = ["sol", "claim", "--swap", swapFile];
        if (noidFixture) {
          args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
        } else {
          const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
          args.push("--noid-rpc", nRpc);
          urls.push(nRpc);
          if (noidRpc2) {
            const nRpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
            args.push("--noid-rpc-2", nRpc2);
            urls.push(nRpc2);
          }
        }
        args.push(liveDefault ? "--submit" : "--dry-run");
        for (const u of submitRpcs) {
          args.push("--submit-rpc", u);
          urls.push(u);
        }
        args.push("--passphrase-env", passArg());
        appendTransportFlags(args, urls);
        const res = await invoke(swapCliBin, args, {
          envOverride: passphraseEnv(),
          timeoutMs: timeouts.prove,
        });
        return requireJsonObject(res, "sol claim");
      }
      if (isEvmChain(swap.chain)) {
        const args = ["claim", swapFile];
        if (noidFixture) {
          args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
          if (noidFixture2) args.push("--noid-fixture", requireNonEmptyStr(noidFixture2, "noidFixture2"));
        } else {
          const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
          args.push("--noid-rpc", nRpc);
          urls.push(nRpc);
          if (noidRpc2) {
            const nRpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
            args.push("--noid-rpc", nRpc2);
            urls.push(nRpc2);
          }
        }
        if (ethFixture) {
          args.push("--eth-fixture", requireNonEmptyStr(ethFixture, "ethFixture"));
          if (ethFixture2) args.push("--eth-fixture", requireNonEmptyStr(ethFixture2, "ethFixture2"));
        } else {
          const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
          args.push("--eth-rpc", eRpc);
          urls.push(eRpc);
          if (ethRpc2) {
            const eRpc2 = requireNonEmptyStr(ethRpc2, "ethRpc2");
            args.push("--eth-rpc", eRpc2);
            urls.push(eRpc2);
          }
        }
        const fromBlock = resolveEthFromBlock(swap);
        if (fromBlock !== null) args.push("--eth-from-block", String(fromBlock));
        if (swap && typeof swap.reveal_tx_hash === "string" && HEX64_0X_RE.test(swap.reveal_tx_hash)) {
          args.push("--reveal-tx", swap.reveal_tx_hash);
        }
        if (singleNodeOk) args.push("--single-node-ok");
        if (noidFixture && ethFixture && Number.isSafeInteger(nowArg)) {
          args.push("--now", String(nowArg));
        }
        if (liveDefault) {
          args.push("--submit");
          for (const u of submitRpcs) {
            args.push("--submit-rpc", u);
            urls.push(u);
          }
        }
        appendTransportFlags(args, urls);
        const res = await invoke(swapCliBin, args, { timeoutMs: timeouts.prove });
        return requireJsonObject(res, "swap-cli claim");
      }
      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `claimNoid CLI adapter does not support chain "${swap.chain}"`);
    },

    async refundNoid(swap) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      const urls = [];

      // [C-2] Solana Alice NOID refund uses `swap-cli sol claim` (never `wallet recover`!).
      if (swap.chain === "sol") {
        const args = ["sol", "claim", "--swap", swapFile];
        if (noidFixture) {
          args.push("--noid-fixture", requireNonEmptyStr(noidFixture, "noidFixture"));
        } else {
          const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
          args.push("--noid-rpc", nRpc);
          urls.push(nRpc);
          if (noidRpc2) {
            const nRpc2 = requireNonEmptyStr(noidRpc2, "noidRpc2");
            args.push("--noid-rpc-2", nRpc2);
            urls.push(nRpc2);
          }
        }
        args.push(liveDefault ? "--submit" : "--dry-run");
        for (const u of submitRpcs) {
          args.push("--submit-rpc", u);
          urls.push(u);
        }
        args.push("--passphrase-env", passArg());
        appendTransportFlags(args, urls);
        const res = await invoke(swapCliBin, args, {
          envOverride: passphraseEnv(),
          timeoutMs: timeouts.prove,
        });
        return requireJsonObject(res, "sol claim (refund)");
      }

      // [C-2] ETH Alice NOID refund: `wallet recover` ONLY works when the swap file holds an embedded
      // swap wallet; `mm-vault fund-htlc` enforces cold `recovery_recipient == vault.recovery_key`,
      // which requires offline cold-key recovery instead of failing unconditionally!
      if (!swapFileHasEmbeddedNoidWallet(swapFile)) {
        return {
          ok: true,
          status: "cold_recovery_required",
          cold_recovery_required: true,
          message: "swap file has no embedded NOID swap wallet (mm-vault HTLC recovery pays cold recovery_recipient); recover with cold key",
        };
      }

      const nRpc = requireNonEmptyStr(noidRpc, "noidRpc");
      urls.push(nRpc);
      const args = ["wallet", "recover", swapFile, "--noid-rpc", nRpc];
      args.push(liveDefault ? "--submit" : "--dry-run");
      for (const u of submitRpcs) {
        args.push("--submit-rpc", u);
        urls.push(u);
      }
      args.push("--passphrase-env", passArg());
      appendTransportFlags(args, urls);
      const res = await invoke(swapCliBin, args, {
        envOverride: passphraseEnv(),
        timeoutMs: timeouts.prove,
      });
      return requireJsonObject(res, "wallet recover");
    },

    async refundCounter(swap) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      if (swap.chain === "sol") {
        const sRpc = requireNonEmptyStr(solRpc, "solRpc");
        const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
        const args = [solLiveScript, "refund", "--swap", swapFile, "--rpc", sRpc];
        if (solRpc2) args.push("--rpc", requireNonEmptyStr(solRpc2, "solRpc2"));
        args.push("--key-file", kf);
        if (liveDefault) args.push("--send");
        const res = await invoke(nodeBin, args, { timeoutMs: timeouts.broadcast });
        return requireJsonObject(res, "sol live.js refund");
      }
      if (isEvmChain(swap.chain)) {
        const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
        const kf = ethKeyRef();
        const args = [
          ethLiveScript,
          "refund",
          "--swap",
          swapFile,
          "--key-file",
          kf,
          "--chain-id",
          String(ethChainIdFor(swap.chain, swap.network)),
        ];
        appendEthFeeFlags(args, swap.network, { includePriority: true });
        if (!liveDefault) args.push("--dry-run");
        const res = await invoke(nodeBin, args, {
          envOverride: { ETH_RPC_URL: eRpc },
          timeoutMs: timeouts.broadcast,
        });
        return requireJsonObject(res, "eth live.js refund");
      }
      throw new ExecutorStateError("UNSUPPORTED_CHAIN", `refundCounter CLI adapter does not support chain "${swap.chain}"`);
    },

    async closeSol(swap) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      const sRpc = requireNonEmptyStr(solRpc, "solRpc");
      const kf = requireNonEmptyStr(solKeyFile, "solKeyFile");
      const args = [solLiveScript, "close", "--swap", swapFile, "--rpc", sRpc];
      if (solRpc2) args.push("--rpc", requireNonEmptyStr(solRpc2, "solRpc2"));
      args.push("--key-file", kf);
      if (liveDefault) args.push("--send");
      const res = await invoke(nodeBin, args, { timeoutMs: timeouts.broadcast });
      return requireJsonObject(res, "sol live.js close");
    },

    async sweepCounter(swap, { to } = {}) {
      const swapFile = requireNonEmptyStr(swap && swap.swap_file, "swap_file");
      if (!isEvmChain(swap.chain)) {
        throw new ExecutorStateError("UNSUPPORTED_CHAIN", `sweepCounter CLI adapter only supports the EVM chains (eth, base, arbitrum)`);
      }
      const eRpc = requireNonEmptyStr(ethRpc, "ethRpc");
      const kf = ethKeyRef();
      const toAddr = requireNonEmptyStr(to || ethSweepToDefault, "ethSweepTo");
      const args = [
        ethLiveScript,
        "sweep",
        "--swap",
        swapFile,
        "--to",
        toAddr,
        "--key-file",
        kf,
        "--chain-id",
        String(ethChainIdFor(swap.chain, swap.network)),
      ];
      appendEthFeeFlags(args, swap.network, { includePriority: true });
      if (!liveDefault) args.push("--dry-run");
      const res = await invoke(nodeBin, args, {
        envOverride: { ETH_RPC_URL: eRpc },
        timeoutMs: timeouts.broadcast,
      });
      return requireJsonObject(res, "eth live.js sweep");
    },
  };

  return adapters;
}

// ------------------------------------------------------------------ MakerExecutor Sidecar

class MakerExecutor extends EventEmitter {
  /**
   * @param {object} opts
   */
  constructor(opts = {}) {
    super();
    if (!isPlainObject(opts)) {
      throw new ExecutorStateError("INVALID_CONFIG", "MakerExecutor options must be a plain object");
    }

    this.live = opts.live === true;
    this.mode = this.live ? "live" : "dry-run";
    this.waiting = null; // D2: { code, reasons, since } while a transient upstream condition holds offers (not persisted: a restart re-reads)
    this.preset = opts.preset === undefined ? "standard" : opts.preset;
    if (!PRESETS.includes(this.preset)) {
      throw new ExecutorStateError("INVALID_CONFIG", `preset must be one of: ${PRESETS.join(", ")}`);
    }

    if (typeof opts.stateDir !== "string" || opts.stateDir.length === 0 || opts.stateDir.includes("\0")) {
      throw new ExecutorStateError("INVALID_CONFIG", "stateDir must be a non-empty path");
    }
    this.stateDir = path.resolve(opts.stateDir);
    this.sessionsDir = opts.sessionsDir ? path.resolve(opts.sessionsDir) : path.join(this.stateDir, "sessions");
    this.quotesFile = opts.quotesFile || null;
    this.readQuotesFn = typeof opts.readQuotes === "function" ? opts.readQuotes : null;
    this.allowStaleReclaim = opts.allowStaleReclaim === true;
    this.allowProduction = opts.allowProduction === true;
    this.allowSimulatedQuotesInLive = opts.allowSimulatedQuotesInLive === true;
    this._allowUncappedInTest = opts.allowUncappedInTest === true;
    this.autoSweepEth = opts.autoSweepEth === true;
    this.pinnedPrograms = opts.pinnedPrograms || undefined;
    this.policyOpts = this.pinnedPrograms ? { pinnedPrograms: this.pinnedPrograms } : {};
    this.vaultPath = opts.vaultPath || null;
    // [E3 / I2, I3, I9] Remote Parano1d mode (the host decides it from the node addresses with isRemoteNoidUrl, as swap-cli does):
    // sell-noid only, one swap at a time, and every new swap holds a Rust reservation (swap-cli maker reserve) before it is accepted.
    this.remoteNoid = opts.remoteNoid === true;
    this.requireReservation = opts.requireReservation === true || this.remoteNoid;
    // [T_slack] every take is judged by `swap-cli maker take-check` first (the in-app maker sets it; a failed check declines as closed)
    this.requireTakeSlack = opts.requireTakeSlack === true;
    // [P1 I6/I7/I10] Reasons new work is paused (power, lock screen, unsafeForNewSwaps, "Pause new offers"): while any is set no quote is
    // published (open ones are withdrawn) and every new take is declined as "closed". Active swaps, refunds and recoveries never stop.
    this._newWorkBlocks = new Set();
    const posIntOpt = (v, dflt, min, max) => (Number.isSafeInteger(v) && v >= min && v <= max ? v : dflt);
    this.vaultIdleSyncIntervalS = posIntOpt(opts.vaultIdleSyncIntervalS, DEFAULT_VAULT_IDLE_SYNC_INTERVAL_S, 0, 86_400);
    this.nodeLagHaltS = posIntOpt(opts.nodeLagHaltS, DEFAULT_NODE_LAG_HALT_S, 60, 86_400);
    this.intentRedispatchGraceS = posIntOpt(opts.intentRedispatchGraceS, DEFAULT_INTENT_REDISPATCH_GRACE_S, 0, 86_400);
    this.intentRedispatchMax = posIntOpt(opts.intentRedispatchMax, DEFAULT_INTENT_REDISPATCH_MAX, 1, 100);
    this.revealBumpAfterS = posIntOpt(opts.revealBumpAfterS, DEFAULT_REVEAL_BUMP_AFTER_S, 0, 86_400);
    this.revealBumpMax = posIntOpt(opts.revealBumpMax, DEFAULT_REVEAL_BUMP_MAX, 1, 100);
    this.fundingRefusalRetryBaseS = posIntOpt(opts.fundingRefusalRetryBaseS, DEFAULT_FUNDING_REFUSAL_RETRY_BASE_S, 0, 86_400);
    this.fundingRefusalMax = posIntOpt(opts.fundingRefusalMax, DEFAULT_FUNDING_REFUSAL_MAX, 1, 1000);
    this.ethFromBlockLookback = posIntOpt(opts.ethFromBlockLookback, DEFAULT_ETH_FROM_BLOCK_LOOKBACK, 0, 10_000_000);
    this.vaultFeeAllowanceMicro =
      opts.vaultFeeAllowanceMicro !== undefined && opts.vaultFeeAllowanceMicro !== null
        ? parsePositiveBigInt(opts.vaultFeeAllowanceMicro, "vaultFeeAllowanceMicro")
        : DEFAULT_VAULT_FEE_ALLOWANCE_MICRO;

    this.nowFn = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);

    // Proof-of-work settings (production defaults: 18 bits for kind 32871 and 18 bits for take PoW).
    this.powBits = opts.powBits === undefined ? ob.MIN_POW_BITS : opts.powBits;
    if (!Number.isInteger(this.powBits) || this.powBits < 0 || this.powBits > 40) {
      throw new ExecutorStateError("INVALID_CONFIG", "powBits must be an integer in 0..40");
    }
    this.minTakePowBits = opts.minTakePowBits === undefined ? HV2.MIN_TAKE_POW_BITS : opts.minTakePowBits;
    if (
      !Number.isInteger(this.minTakePowBits) ||
      this.minTakePowBits < HV2.MIN_CONFIGURABLE_POW_BITS ||
      this.minTakePowBits > HV2.MAX_TAKE_POW_BITS
    ) {
      throw new ExecutorStateError(
        "INVALID_CONFIG",
        `minTakePowBits must be an integer in ${HV2.MIN_CONFIGURABLE_POW_BITS}..${HV2.MAX_TAKE_POW_BITS}`,
      );
    }
    this.minWrapPowBits = opts.minWrapPowBits === undefined ? 0 : opts.minWrapPowBits;
    if (!Number.isInteger(this.minWrapPowBits) || this.minWrapPowBits < 0 || this.minWrapPowBits > 40) {
      throw new ExecutorStateError("INVALID_CONFIG", "minWrapPowBits must be an integer in 0..40");
    }
    this.wrapBackdateS = opts.wrapBackdateS === undefined ? giftwrap.TWO_DAYS : opts.wrapBackdateS;
    // undefined: each order's network decides (HV2.acceptValidSForOrder: 600 s on Ethereum mainnet, 540 s on Sepolia)
    this.acceptValidS = opts.acceptValidS === undefined ? undefined : opts.acceptValidS;
    this.hcLeadMax = opts.hcLeadMax === undefined ? 50 : opts.hcLeadMax;
    this.maxInFlightWraps =
      Number.isSafeInteger(opts.maxInFlightWraps) && opts.maxInFlightWraps >= 1 && opts.maxInFlightWraps <= 256
        ? opts.maxInFlightWraps
        : DEFAULT_MAX_IN_FLIGHT_WRAPS;
    this.maxWrapsPerMinute =
      Number.isSafeInteger(opts.maxWrapsPerMinute) && opts.maxWrapsPerMinute >= 1 && opts.maxWrapsPerMinute <= 6000
        ? opts.maxWrapsPerMinute
        : DEFAULT_MAX_WRAPS_PER_MINUTE;
    this._wrapWindow = { start: 0, count: 0 };
    this.maxDeclinesPerMinute =
      Number.isSafeInteger(opts.maxDeclinesPerMinute) && opts.maxDeclinesPerMinute >= 1 && opts.maxDeclinesPerMinute <= 1000
        ? opts.maxDeclinesPerMinute
        : DEFAULT_MAX_DECLINES_PER_MINUTE;

    // Hard circuit-breaker configuration (all BigInt integer math).
    const lim = isPlainObject(opts.limits) ? opts.limits : opts;
    this.maxSwapNoidMicro = parsePositiveBigInt(lim.maxSwapNoidMicro, "maxSwapNoidMicro");
    this.maxSwapQuoteUnitsByAsset = parseOptionalBigIntMap(lim.maxSwapQuoteUnitsByAsset, "maxSwapQuoteUnitsByAsset");
    this.maxHourlyNoidOutflowMicro =
      lim.maxHourlyNoidOutflowMicro !== undefined && lim.maxHourlyNoidOutflowMicro !== null
        ? parsePositiveBigInt(lim.maxHourlyNoidOutflowMicro, "maxHourlyNoidOutflowMicro")
        : null;
    this.maxDailyNoidOutflowMicro =
      lim.maxDailyNoidOutflowMicro !== undefined && lim.maxDailyNoidOutflowMicro !== null
        ? parsePositiveBigInt(lim.maxDailyNoidOutflowMicro, "maxDailyNoidOutflowMicro")
        : null;
    // [H-10] Live mode requires non-null hourly and daily outflow caps fail-closed.
    if (
      this.live &&
      !this._allowUncappedInTest &&
      (this.maxHourlyNoidOutflowMicro === null || this.maxDailyNoidOutflowMicro === null)
    ) {
      throw new ExecutorStateError(
        "MISSING_OUTFLOW_CAPS",
        "live mode requires both maxHourlyNoidOutflowMicro and maxDailyNoidOutflowMicro",
      );
    }
    if (
      this.maxHourlyNoidOutflowMicro !== null &&
      this.maxDailyNoidOutflowMicro !== null &&
      this.maxHourlyNoidOutflowMicro > this.maxDailyNoidOutflowMicro
    ) {
      throw new ExecutorStateError("INVALID_CONFIG", "maxHourlyNoidOutflowMicro cannot exceed maxDailyNoidOutflowMicro");
    }
    this.maxHourlyQuoteOutflowByAsset = parseOptionalBigIntMap(
      lim.maxHourlyQuoteOutflowByAsset,
      "maxHourlyQuoteOutflowByAsset",
    );
    this.maxDailyQuoteOutflowByAsset = parseOptionalBigIntMap(
      lim.maxDailyQuoteOutflowByAsset,
      "maxDailyQuoteOutflowByAsset",
    );
    for (const asset of Object.keys(this.maxHourlyQuoteOutflowByAsset)) {
      if (
        this.maxDailyQuoteOutflowByAsset[asset] !== undefined &&
        this.maxHourlyQuoteOutflowByAsset[asset] > this.maxDailyQuoteOutflowByAsset[asset]
      ) {
        throw new ExecutorStateError(
          "INVALID_CONFIG",
          `maxHourlyQuoteOutflowByAsset.${asset} cannot exceed maxDailyQuoteOutflowByAsset.${asset}`,
        );
      }
    }

    this.maxConcurrentSwaps =
      lim.maxConcurrentSwaps === undefined ? DEFAULT_MAX_CONCURRENT_SWAPS : lim.maxConcurrentSwaps;
    if (!Number.isSafeInteger(this.maxConcurrentSwaps) || this.maxConcurrentSwaps < 1 || this.maxConcurrentSwaps > 64) {
      throw new ExecutorStateError("INVALID_CONFIG", "maxConcurrentSwaps must be an integer in 1..64");
    }
    if (this.remoteNoid) this.maxConcurrentSwaps = 1;

    this.maxOpenQuotes =
      lim.maxOpenQuotes === undefined ? ob.DEFAULT_MAX_OPEN_PER_PUBKEY : lim.maxOpenQuotes;
    if (
      !Number.isSafeInteger(this.maxOpenQuotes) ||
      this.maxOpenQuotes < 1 ||
      this.maxOpenQuotes > ob.DEFAULT_MAX_OPEN_PER_PUBKEY
    ) {
      throw new ExecutorStateError(
        "INVALID_CONFIG",
        `maxOpenQuotes must be an integer in 1..${ob.DEFAULT_MAX_OPEN_PER_PUBKEY}`,
      );
    }

    this.maxQuoteAgeS = lim.maxQuoteAgeS === undefined ? DEFAULT_MAX_QUOTE_AGE_S : lim.maxQuoteAgeS;
    if (!Number.isSafeInteger(this.maxQuoteAgeS) || this.maxQuoteAgeS < 1 || this.maxQuoteAgeS > ob.MAX_EXPIRY_S) {
      throw new ExecutorStateError("INVALID_CONFIG", "maxQuoteAgeS must be a positive integer <= 86400");
    }

    this.maxConsecutiveErrors =
      lim.maxConsecutiveErrors === undefined ? DEFAULT_MAX_CONSECUTIVE_ERRORS : lim.maxConsecutiveErrors;
    if (!Number.isSafeInteger(this.maxConsecutiveErrors) || this.maxConsecutiveErrors < 1 || this.maxConsecutiveErrors > 100) {
      throw new ExecutorStateError("INVALID_CONFIG", "maxConsecutiveErrors must be an integer in 1..100");
    }

    // Secret key handling: retain owned 32-byte Buffer copy, zeroed on stop().
    this._secretBuf = null;
    this.makerPub = null;
    if (opts.nostrSecret !== undefined && opts.nostrSecret !== null) {
      this._secretBuf = note.secretBytes(opts.nostrSecret);
      this.makerPub = note.getPublicKey(this._secretBuf);
    } else if (this.live) {
      throw new ExecutorStateError("SECRET_REQUIRED", "live mode requires a valid Nostr secret key");
    } else if (typeof opts.makerPub === "string" && note.isHex64(opts.makerPub)) {
      this.makerPub = opts.makerPub;
    }

    // Maker payout & quote-chain addresses.
    this.addresses = isPlainObject(opts.addresses) ? { ...opts.addresses } : {};
    this.relay = opts.relay || null;
    this.adapters = opts.adapters || {};
    this.supportedChains = Array.isArray(this.adapters && this.adapters.supportedChains)
      ? new Set(this.adapters.supportedChains)
      : this.adapters && this.adapters.realCli === true
        ? new Set(["eth", "base", "arbitrum"])
        : null;
    this.ethVerify = typeof opts.ethVerify === "function" ? opts.ethVerify : null;

    // TakerGuard & BuyCapTracker config.
    this._takerGuardCfg = isPlainObject(opts.takerGuardConfig) ? { ...opts.takerGuardConfig } : {};
    this._buyCapCfg = isPlainObject(opts.buyCapConfig) ? { ...opts.buyCapConfig } : null;

    // Runtime state & concurrency locks.
    this._lock = null;
    this.state = null;
    this.takerGuard = null;
    this.buyCaps = null;
    this._handovers = new Map();
    this._processedWrapSet = new Set();
    this._declinedTakeCache = new Map();
    this._declinesByQuote = new Map();
    this._recentDeclineTimes = [];
    this._inFlightWraps = 0;
    this.lastQuoteGeneratedAt = null;
    this._lastVaultStatus = null;
    this._wrapSub = null;
    this._relayEventHandler = null;
    this.recoveryPending = false;
    this.started = false;
    this.dryRunLog = [];

    this._cycleTail = Promise.resolve();
    this._swapTails = new Map();
    this._inFlightFunding = new Set();
    this._inFlightWithdrawals = new Set();

    // N-4: ONE mutex in front of every vault CLI call (sync, status, fund-htlc): no two can ever overlap in this process.
    this._vaultTail = Promise.resolve();
    this._lastVaultSyncAt = null;
    // N-4: transient read problems (node unreachable, queued vault lock) are tracked here, never in the permanent breaker.
    this.degraded = null;
    this._transientReadErrors = 0;
    // F5: key -> { since, reason } while a node lags (not persisted: a restart starts the 30 minutes again). Keys: "engine:noid" (the
    // engine's Parano1d reads: the vault sync, fund-htlc, a tick), "engine:evm:<chain>" (a swap's Ethereum, Base or Arbitrum node),
    // "producer:noid" and "producer:evm" (the price engine paused itself on that node).
    this._nodeLags = new Map();
    // F5: during one settlement cycle, the lag keys seen and the keys read cleanly; a key is cleared at the end of the cycle only if it was
    // read cleanly and not seen lagging in that same cycle (so the order of reads within a cycle never restarts a clock).
    this._lagCycle = null;

    // Serialized ETH nonce queue (prevents concurrent nonce collisions from a shared hot wallet).
    this._ethTxTail = Promise.resolve();
    this.ethTxInFlight = 0;
    this.ethTxMaxConcurrentObserved = 0;
  }

  now(overrideNow) {
    if (overrideNow !== undefined) {
      if (!Number.isSafeInteger(overrideNow) || overrideNow < 0) {
        throw new ExecutorStateError("INVALID_TIME", "now must be a non-negative safe integer");
      }
      return overrideNow;
    }
    return this.nowFn();
  }

  _withCycleLock(fn) {
    const next = this._cycleTail.then(fn, fn);
    this._cycleTail = next.catch(() => {});
    return next;
  }

  _withSwapLock(swapId, fn) {
    const prev = this._swapTails.get(swapId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {}).finally(() => {
      if (this._swapTails.get(swapId) === tail) {
        this._swapTails.delete(swapId);
      }
    });
    this._swapTails.set(swapId, tail);
    return next;
  }

  /** N-4: serialise every vault CLI call behind one mutex (FIFO). A failed call never poisons the queue. */
  _withVaultMutex(fn) {
    const next = this._vaultTail.then(fn, fn);
    this._vaultTail = next.catch(() => {});
    return next;
  }

  _vaultCall(name, args) {
    const fnc = this.adapters[name];
    if (typeof fnc !== "function") {
      throw new ExecutorStateError("MISSING_ADAPTER", `adapter ${name} is not available`);
    }
    return this._withVaultMutex(() => fnc.call(this.adapters, args));
  }

  /** N-4: note a transient read failure; never touches `consecutiveSettlementErrors`. */
  _noteDegraded(subsystem, err, now, chain = null) {
    this._transientReadErrors += 1;
    const reason = ob.sanitizeDisplayText(redactUrls(err && err.message ? err.message : String(err)), 200);
    const first = this.degraded === null;
    this.degraded = { subsystem, since: first ? now : this.degraded.since, last_at: now, reason, count: this._transientReadErrors };
    if (first) this.emit("degraded", { subsystem, reason });
    if (isNodeLagError(err)) this._noteNodeLag(this._engineLagKey(reason, chain), reason, now);
  }

  /** F5: the engine's lag key for a message: "engine:noid", or "engine:evm:<chain>" (the swap's chain; Ethereum when unknown). */
  _engineLagKey(text, chain) {
    if (lagKindOf(text) === "noid") return "engine:noid";
    return `engine:evm:${isEvmChain(chain) ? chain : "eth"}`;
  }

  /** F5: a node lags (see NODE_LAG_RE). The first sighting per key starts the clock; later ones keep it. */
  _noteNodeLag(key, reason, now) {
    const prev = this._nodeLags.get(key);
    this._nodeLags.set(key, { since: prev ? prev.since : now, reason: String(reason || "").slice(0, 200) });
    if (this._lagCycle) this._lagCycle.noted.add(key);
  }

  /** F5: a fresh block was seen on the node behind `key` (a clean sync, a clean tick, a healthy producer snapshot): its lag is over. */
  _clearNodeLag(key) {
    if (this._nodeLags.delete(key) && this._nodeLags.size === 0) this.emit("node-lag-cleared", {});
  }

  /** F5: a clean read of the node behind `key`. Inside a settlement cycle it clears at the cycle's end, unless the cycle saw it lag. */
  _cleanNodeRead(key) {
    if (this._lagCycle) this._lagCycle.clean.add(key);
    else this._clearNodeLag(key);
  }

  /** F5: the oldest lag still going on, else null: `{ since, reason, kind: "noid" | "evm", chain }` (chain: "eth", "base", "arbitrum" or null). */
  nodeLag() {
    let out = null;
    for (const [key, v] of this._nodeLags) {
      if (out && v.since >= out.since) continue;
      const parts = key.split(":");
      out = { since: v.since, reason: v.reason, kind: parts[1] === "evm" ? "evm" : "noid", chain: parts[1] === "evm" && parts[2] ? parts[2] : null };
    }
    return out;
  }

  /** F5: a lag that has lasted `nodeLagHaltS` without a break is no longer a gap between blocks: stop, and let the person look. */
  async _haltOnPersistentLagUnlocked(ts) {
    const lag = this.nodeLag();
    if (!lag || this.state.halted === true || ts - lag.since < this.nodeLagHaltS) return false;
    this._nodeLags.clear();
    await this._haltUnlocked("NODE_LAG_PERSISTENT", ts, [lag.reason]);
    return true;
  }

  _clearDegraded(subsystem) {
    if (this.degraded && this.degraded.subsystem === subsystem) {
      this.degraded = null;
      this._transientReadErrors = 0;
      this.emit("recovered", { subsystem });
    }
  }

  /**
   * N-12: the operator-attention queue. `parked: true` swaps (cold recovery needed) hold no `maxConcurrentSwaps` slot and
   * are no longer dispatched; the others raised an alert but keep being ticked (a stuck lock must still claim or refund).
   */
  operatorAttentionSwaps() {
    if (!this.state) return [];
    return Object.values(this.state.activeSwaps)
      .filter((s) => s && s.terminal_phase === null && s.needs_operator_attention === true)
      .map((s) => ({
        swap_id: s.swap_id,
        phase: s.phase,
        chain: s.chain,
        parked: s.operator_attention_parked === true,
        reason: s.operator_attention_reason || null,
        since: s.operator_attention_at || null,
      }));
  }

  /**
   * N-12: park a swap in the operator-attention queue: loud `alert` event now (and again every hour), the swap stops
   * consuming an active-swap slot, and the settlement loop stops dispatching it (its funds still need a human).
   */
  _flagOperatorAttention(swap, code, message, now, { park = false } = {}) {
    const wasFlagged = swap.needs_operator_attention === true;
    swap.needs_operator_attention = true;
    if (park) swap.operator_attention_parked = true;
    swap.operator_attention_reason = ob.sanitizeDisplayText(`${code}: ${message}`, 380);
    if (!wasFlagged) swap.operator_attention_at = now;
    const last = Number.isSafeInteger(swap.operator_attention_alerted_at) ? swap.operator_attention_alerted_at : null;
    if (last === null || now - last >= OPERATOR_ATTENTION_REALERT_S) {
      swap.operator_attention_alerted_at = now;
      const alert = { code, swap_id: swap.swap_id, chain: swap.chain, phase: swap.phase, message: swap.operator_attention_reason };
      this.emit("alert", alert);
      // Loud by construction: also an `error` event when anybody listens, so a headless daemon prints it on stderr.
      if (this.listenerCount("error") > 0) this.emit("error", new Error(`ALERT ${code} swap ${swap.swap_id.slice(0, 12)}: ${message}`));
    }
    swap.updated_at = now;
    this._persistState(now);
  }

  _reAlertOperatorAttention(swap, now) {
    if (!this.live) return;
    const last = Number.isSafeInteger(swap.operator_attention_alerted_at) ? swap.operator_attention_alerted_at : 0;
    if (now - last < OPERATOR_ATTENTION_REALERT_S) return;
    swap.operator_attention_alerted_at = now;
    this.emit("alert", {
      code: "ATTENTION_REMINDER",
      swap_id: swap.swap_id,
      chain: swap.chain,
      phase: swap.phase,
      message: swap.operator_attention_reason || "needs an operator",
    });
    if (this.listenerCount("error") > 0) {
      this.emit("error", new Error(`ALERT swap ${swap.swap_id.slice(0, 12)} still needs an operator: ${swap.operator_attention_reason || ""}`));
    }
    this._persistState(now);
  }

  /**
   * Operator flow for a parked swap: after the human has recovered the funds by hand (for example the cold-key vault
   * recovery), close it as `recovered` (or another terminal phase). Never used by the executor itself.
   */
  async acknowledgeOperatorAttention(swapId, { terminalPhase = "recovered", at } = {}) {
    this._ensureStarted();
    const ts = this.now(at);
    return this._withCycleLock(async () => {
      const swap = this.state.activeSwaps[swapId];
      if (!swap || swap.terminal_phase !== null) return { ok: false, reason: "no_such_active_swap" };
      if (swap.needs_operator_attention !== true) return { ok: false, reason: "not_flagged" };
      swap.needs_operator_attention = false;
      swap.operator_attention_parked = false;
      await this._finalizeSwapTerminal(swap, terminalPhase, ts);
      return { ok: true, swap_id: swapId, terminal_phase: terminalPhase };
    });
  }

  _logDryRun(action, details) {
    const entry = { at: this.now(), action, ...details };
    this.dryRunLog.push(entry);
    if (this.dryRunLog.length > DEFAULT_MAX_DRY_RUN_LOG) {
      this.dryRunLog.shift();
    }
    this.emit("dry-run", entry);
    return entry;
  }

  _ensureStarted() {
    if (!this.started || !this.state) {
      throw new ExecutorStateError("NOT_STARTED", "MakerExecutor must be started before use");
    }
  }

  /**
   * Prune expired closed quotes and stale terminal swap snapshots so state stays well under 4 MiB.
   * Permanent anti-double-fund tombstones (`fundedSwapIds`, `fundedHashlocks`) are NEVER pruned.
   */
  _pruneState(now) {
    if (!this.state) return;
    // 1. Prune closed & long-expired quotes beyond NIP-33/suppression window.
    for (const qid of Object.keys(this.state.quoteMap)) {
      const q = this.state.quoteMap[qid];
      if (q && q.status === "closed" && q.expires_at + CLOSED_QUOTE_RETENTION_S < now) {
        delete this.state.quoteMap[qid];
      }
    }
    // 2. Strip heavy snapshots on terminal swaps and bound retained terminal summaries.
    const terminalSwaps = [];
    for (const sid of Object.keys(this.state.activeSwaps)) {
      const s = this.state.activeSwaps[sid];
      if (s && s.terminal_phase !== null) {
        s.handover_snapshot = null;
        s.order_snapshot = null;
        terminalSwaps.push({ sid, updated_at: s.updated_at || 0 });
      }
    }
    if (terminalSwaps.length > MAX_TERMINAL_SWAPS_RETAINED) {
      terminalSwaps.sort((a, b) => a.updated_at - b.updated_at || (a.sid < b.sid ? -1 : 1));
      const excess = terminalSwaps.length - MAX_TERMINAL_SWAPS_RETAINED;
      for (let i = 0; i < excess; i++) {
        delete this.state.activeSwaps[terminalSwaps[i].sid];
      }
    }
  }

  _persistState(nowOverride) {
    this._ensureStarted();
    // Strictly read-only in dry-run mode: never mutate or create state file on disk!
    if (!this.live) return;
    const ts = nowOverride !== undefined ? nowOverride : this.now();
    this._pruneState(ts);
    this.state.consecutiveErrors = Math.max(
      this.state.consecutiveQuoteErrors || 0,
      this.state.consecutiveSettlementErrors || 0,
    );
    this.state.takerGuard = this.takerGuard ? this.takerGuard.snapshot() : null;
    this.state.buyCaps = this.buyCaps ? this.buyCaps.snapshot() : null;
    saveExecutorState(this.stateDir, this.state);
  }

  hasActivePreRestartSwaps() {
    if (!this.state) return false;
    for (const swap of Object.values(this.state.activeSwaps)) {
      if (swap.pre_restart === true && swap.terminal_phase === null) return true;
    }
    return false;
  }

  activeSwapCount() {
    if (!this.state) return 0;
    let count = 0;
    for (const swap of Object.values(this.state.activeSwaps)) {
      // N-12: a swap parked for an operator holds no concurrency slot.
      if (swap.terminal_phase === null && swap.operator_attention_parked !== true) count++;
    }
    return count;
  }

  _buildHandoverCfgForOrder(orderObj) {
    const isAlice = orderObj.side === "sell-noid";
    const own = isAlice
      ? { noidPayout: orderObj.maker_noid, counterPayout: orderObj.maker_quote_addr }
      : { bobNoid: orderObj.maker_noid };
    return {
      maker: true,
      order: orderObj,
      ourKey: orderObj.pubkey,
      own,
      makerNoid: orderObj.maker_noid,
      makerCounterAddr: orderObj.maker_quote_addr,
      // When ethVerify is null/undefined, handover-v2 uses its built-in canonical defaultEthVerify.
      ethVerify: isEvmChain(orderObj.chain) && this.ethVerify ? this.ethVerify : undefined,
      allowProduction: this.allowProduction,
      pinnedPrograms: this.pinnedPrograms,
      hcLeadMax: isAlice ? undefined : this.hcLeadMax,
      minTakePowBits: this.minTakePowBits,
      acceptValidS: this.acceptValidS,
      sessionsDir: this.sessionsDir,
      takerGuard: this.takerGuard,
      buyCaps: orderObj.side === "buy-noid" ? this.buyCaps : undefined,
      // [M-2] Enforce quote freshness during handover take acceptance.
      isPriceFresh: (_order, at) => {
        if (this.lastQuoteGeneratedAt === null) return true;
        return at - this.lastQuoteGeneratedAt <= this.maxQuoteAgeS && this.lastQuoteGeneratedAt <= at + QUOTE_FUTURE_SKEW_S;
      },
    };
  }

  // ------------------------------------------------------------------ Lifecycle

  async start(at) {
    if (this.started) return this.status();
    const ts = this.now(at);

    // [C-1] Fail closed in live mode if any mandatory handover/settlement adapter is missing.
    if (this.live) {
      const missing = REQUIRED_LIVE_ADAPTERS.filter((name) => typeof this.adapters[name] !== "function");
      if (missing.length > 0) {
        throw new ExecutorStateError(
          "MISSING_ADAPTER",
          `live mode requires adapters: ${missing.join(", ")}`,
        );
      }
    }

    this._lock = acquireExecutorLock(this.stateDir, {
      allowStaleReclaim: this.allowStaleReclaim,
      now: () => ts,
    });
    try {
      this.state = loadExecutorState(this.stateDir);
      if (typeof this.state.consecutiveQuoteErrors !== "number") this.state.consecutiveQuoteErrors = 0;
      if (typeof this.state.consecutiveSettlementErrors !== "number") this.state.consecutiveSettlementErrors = 0;
      this._processedWrapSet = new Set(this.state.processedWrapIds);
      this.takerGuard = new HV2.TakerGuard({
        ...this._takerGuardCfg,
        ...(this.state.takerGuard ? { state: this.state.takerGuard } : {}),
      });
      if (this._buyCapCfg) {
        this.buyCaps = new HV2.BuyCapTracker({
          maxSingleBuyNoidMicro: this._buyCapCfg.maxSingleBuyNoidMicro,
          maxDailyBuyNoidMicro: this._buyCapCfg.maxDailyBuyNoidMicro,
          windowS: this._buyCapCfg.windowS,
          maxEntries: this._buyCapCfg.maxEntries,
          ...(this.state.buyCaps ? { state: this.state.buyCaps } : {}),
        });
      } else if (this.state.buyCaps) {
        this.buyCaps = new HV2.BuyCapTracker({
          maxSingleBuyNoidMicro: this.state.buyCaps.maxSingleBuyNoidMicro,
          maxDailyBuyNoidMicro: this.state.buyCaps.maxDailyBuyNoidMicro,
          windowS: this.state.buyCaps.windowS,
          maxEntries: this.state.buyCaps.maxEntries,
          state: this.state.buyCaps,
        });
      }

      // Restore latest known quote freshness timestamp from persisted open quotes if present.
      for (const q of Object.values(this.state.quoteMap)) {
        if (q && Number.isSafeInteger(q.snapshot_generated_at)) {
          if (this.lastQuoteGeneratedAt === null || q.snapshot_generated_at > this.lastQuoteGeneratedAt) {
            this.lastQuoteGeneratedAt = q.snapshot_generated_at;
          }
        }
      }

      // [C-5] In live mode with a vault configured, sync mm-vault on startup. N-4: a failure here must NOT abort restart
      // recovery (an unreachable node would otherwise keep the daemon from ever resuming its in-flight swaps): the
      // executor starts DEGRADED (no new funding until a sync succeeds) and the first tick retries the sync.
      if (this.live && this.vaultPath && typeof this.adapters.mmVaultSync === "function") {
        try {
          this._lastVaultStatus = await this._vaultCall("mmVaultSync", { vaultPath: this.vaultPath });
          this._lastVaultSyncAt = ts;
        } catch (e) {
          this._lastVaultStatus = null;
          this._lastVaultSyncAt = null;
          this._noteDegraded("vault_sync_startup", e, ts);
          if (this.listenerCount("error") > 0) {
            this.emit("error", new Error(`startup mm-vault sync failed; starting degraded: ${redactUrls(e && e.message ? e.message : "sync failed")}`));
          }
        }
      }

      // [E3] Release reservations whose swaps finished while the executor was down (a failed release is retried at the next start;
      // until then the ledger counts the swap, which only ever errs on the safe side).
      if (this.requireReservation) {
        try {
          await this.reconcileReservations();
        } catch (e) {
          if (this.listenerCount("error") > 0) {
            this.emit("error", new Error(`reservation reconcile failed: ${redactUrls(e && e.message ? e.message : "failed")}`));
          }
        }
      }

      // Active-swap-first restart recovery: mark every non-terminal swap as pre_restart
      // and reconstruct its HandoverV2 machine.
      this._handovers.clear();
      for (const swapId of Object.keys(this.state.activeSwaps).sort()) {
        const swap = this.state.activeSwaps[swapId];
        if (swap.terminal_phase === null) {
          swap.pre_restart = true;
          if (typeof swap.swap_file_ready !== "boolean") {
            swap.swap_file_ready = Boolean(swap.swap_file && fs.existsSync(swap.swap_file));
          }
          if (swap.handover_snapshot && swap.order_snapshot) {
            try {
              const cfg = this._buildHandoverCfgForOrder(swap.order_snapshot);
              const hv = new HV2.HandoverV2(cfg, swap.handover_snapshot);
              this._handovers.set(swapId, hv);
            } catch {
              /* settlement ticking still proceeds via adapters.tickSwap even if board handover cannot resume */
            }
          }
        }
      }

      this.recoveryPending = this.hasActivePreRestartSwaps();
      this.started = true;
      this._persistState(ts);

      // Subscribe to incoming NIP-59 giftwraps when live and relay pool supports subscribe().
      if (this.live && this.relay && typeof this.relay.subscribe === "function" && this.makerPub) {
        const since = Math.max(0, ts - giftwrap.TWO_DAYS - 3600);
        this._wrapSub = this.relay.subscribe([{ kinds: [note.KINDS.WRAP], "#p": [this.makerPub], since }]);
        if (typeof this.relay.on === "function") {
          this._relayEventHandler = (ev) => {
            if (!ev || ev.kind !== note.KINDS.WRAP) return;
            // [P1-5] Wrap budget per minute: a flood is dropped silently, before any decryption work.
            if (!this._takeWrapBudget(this.now())) return;
            // [H-4] Bounded in-flight wrap concurrency cap prevents event-burst starvation.
            if (this._inFlightWraps >= this.maxInFlightWraps) return;
            this._inFlightWraps += 1;
            this.handleGiftwrap(ev, this.now())
              .catch((err) => {
                // [C-1] NEVER count untrusted-input / validation errors from giftwraps toward
                // consecutiveSettlementErrors (prevents remote 3-take halt DoS).
                if (this.listenerCount("error") > 0) this.emit("error", err);
              })
              .finally(() => {
                this._inFlightWraps = Math.max(0, this._inFlightWraps - 1);
              });
          };
          this.relay.on("event", this._relayEventHandler);
        }
      }

      return this.status();
    } catch (e) {
      if (this._lock) {
        this._lock.release();
        this._lock = null;
      }
      this.started = false;
      throw e;
    }
  }

  async stop({ withdrawQuotes = false, at } = {}) {
    if (!this.started) {
      if (this._secretBuf) {
        this._secretBuf.fill(0);
        this._secretBuf = null;
      }
      return;
    }
    const ts = this.now(at);
    try {
      if (withdrawQuotes && this.live) {
        await this.withdrawAllQuotes(ts, "shutdown");
      } else if (this.state && this.live) {
        this._persistState(ts);
      }
    } finally {
      if (this._wrapSub && typeof this._wrapSub.close === "function") {
        try {
          this._wrapSub.close();
        } catch {
          /* ignore */
        }
        this._wrapSub = null;
      }
      if (this._relayEventHandler && this.relay && typeof this.relay.off === "function") {
        try {
          this.relay.off("event", this._relayEventHandler);
        } catch {
          /* ignore */
        }
        this._relayEventHandler = null;
      }
      if (this._secretBuf) {
        this._secretBuf.fill(0);
        this._secretBuf = null;
      }
      if (this._lock) {
        this._lock.release();
        this._lock = null;
      }
      this.started = false;
    }
  }

  status() {
    const openQuotes = this.state
      ? Object.values(this.state.quoteMap).filter((q) => q.status === "open").length
      : 0;
    return {
      started: this.started,
      mode: this.mode,
      live: this.live,
      preset: this.preset,
      makerPub: this.makerPub,
      halted: this.state ? this.state.halted : false,
      haltReasons: this.state ? [...this.state.haltReasons] : [],
      recoveryPending: this.recoveryPending,
      activeSwaps: this.activeSwapCount(),
      openQuotes,
      consecutiveErrors: this.state ? this.state.consecutiveErrors : 0,
      consecutiveQuoteErrors: this.state ? this.state.consecutiveQuoteErrors : 0,
      consecutiveSettlementErrors: this.state ? this.state.consecutiveSettlementErrors : 0,
      degraded: this.degraded ? { ...this.degraded } : null,
      operatorAttention: this.operatorAttentionSwaps(),
    };
  }

  // ------------------------------------------------------------------ Serialized ETH Nonce Queue

  enqueueEthTx(fn) {
    const run = async () => {
      this.ethTxInFlight += 1;
      if (this.ethTxInFlight > this.ethTxMaxConcurrentObserved) {
        this.ethTxMaxConcurrentObserved = this.ethTxInFlight;
      }
      try {
        return await fn();
      } finally {
        this.ethTxInFlight -= 1;
      }
    };
    const next = this._ethTxTail.then(run, run);
    this._ethTxTail = next.catch(() => {});
    return next;
  }

  // ------------------------------------------------------------------ Rolling Outflow Caps (Integer BigInt Only)

  /**
   * Pure non-destructive rolling hourly (3600s) and daily (86400s) outflow query.
   * Never prunes history on read so backward clock glitches cannot erase rolling usage.
   */
  computeRollingOutflow(now, { includeInFlight = false, excludeSwapId = null } = {}) {
    this._ensureStarted();
    const hourCutoff = now - ROLLING_HOUR_S;
    const dayCutoff = now - ROLLING_DAY_S;

    let hourlyNoidMicro = 0n;
    let dailyNoidMicro = 0n;
    const hourlyQuoteByAsset = Object.create(null);
    const dailyQuoteByAsset = Object.create(null);
    const countedSwapIds = new Set();

    const add = (side, asset, noidMicro, quoteUnits, inHour, inDay) => {
      const assetKey = String(asset).toUpperCase();
      if (side === "sell-noid") {
        if (inHour) hourlyNoidMicro += noidMicro;
        if (inDay) dailyNoidMicro += noidMicro;
      } else if (side === "buy-noid") {
        if (inHour) hourlyQuoteByAsset[assetKey] = (hourlyQuoteByAsset[assetKey] || 0n) + quoteUnits;
        if (inDay) dailyQuoteByAsset[assetKey] = (dailyQuoteByAsset[assetKey] || 0n) + quoteUnits;
      }
    };

    for (const e of this.state.outflowLedger.entries) {
      countedSwapIds.add(e.swap_id);
      const inHour = e.at > hourCutoff;
      const inDay = e.at > dayCutoff;
      if (inHour || inDay) {
        add(e.side, e.asset, BigInt(e.noid_micro), BigInt(e.quote_units), inHour, inDay);
      }
    }

    if (includeInFlight) {
      for (const swap of Object.values(this.state.activeSwaps)) {
        if (swap.terminal_phase !== null) continue;
        if (excludeSwapId && swap.swap_id === excludeSwapId) continue;
        if (countedSwapIds.has(swap.swap_id)) continue;
        add(swap.side, swap.asset, BigInt(swap.fill_noid_micro), BigInt(swap.locked_quote_units), true, true);
      }
    }

    return { hourlyNoidMicro, dailyNoidMicro, hourlyQuoteByAsset, dailyQuoteByAsset };
  }

  checkOutflowCaps(side, asset, fillNoidMicro, quoteUnits, now, { includeInFlight = true, excludeSwapId = null } = {}) {
    const assetKey = String(asset).toUpperCase();
    const f = typeof fillNoidMicro === "bigint" ? fillNoidMicro : BigInt(fillNoidMicro);
    const q = typeof quoteUnits === "bigint" ? quoteUnits : BigInt(quoteUnits);

    if (f > this.maxSwapNoidMicro) {
      return { ok: false, code: "MAX_SWAP_NOID_EXCEEDED", reason: "fill exceeds per-swap NOID ceiling" };
    }
    const maxSwapQ = this.maxSwapQuoteUnitsByAsset[assetKey];
    if (maxSwapQ !== undefined && q > maxSwapQ) {
      return { ok: false, code: "MAX_SWAP_QUOTE_EXCEEDED", reason: `quote exceeds per-swap ${assetKey} ceiling` };
    }

    const usage = this.computeRollingOutflow(now, { includeInFlight, excludeSwapId });
    if (side === "sell-noid") {
      if (this.maxHourlyNoidOutflowMicro !== null && usage.hourlyNoidMicro + f > this.maxHourlyNoidOutflowMicro) {
        return { ok: false, code: "HOURLY_NOID_OUTFLOW_EXCEEDED", reason: "rolling hourly NOID outflow cap exceeded" };
      }
      if (this.maxDailyNoidOutflowMicro !== null && usage.dailyNoidMicro + f > this.maxDailyNoidOutflowMicro) {
        return { ok: false, code: "DAILY_NOID_OUTFLOW_EXCEEDED", reason: "rolling daily NOID outflow cap exceeded" };
      }
    } else if (side === "buy-noid") {
      const hourCap = this.maxHourlyQuoteOutflowByAsset[assetKey];
      const dayCap = this.maxDailyQuoteOutflowByAsset[assetKey];
      const usedHour = usage.hourlyQuoteByAsset[assetKey] || 0n;
      const usedDay = usage.dailyQuoteByAsset[assetKey] || 0n;
      if (hourCap !== undefined && usedHour + q > hourCap) {
        return {
          ok: false,
          code: "HOURLY_QUOTE_OUTFLOW_EXCEEDED",
          reason: `rolling hourly ${assetKey} outflow cap exceeded`,
        };
      }
      if (dayCap !== undefined && usedDay + q > dayCap) {
        return {
          ok: false,
          code: "DAILY_QUOTE_OUTFLOW_EXCEEDED",
          reason: `rolling daily ${assetKey} outflow cap exceeded`,
        };
      }
    }
    return { ok: true, usage };
  }

  _recordOutflowEntry(swap, now) {
    const ledger = this.state.outflowLedger;
    if (now > ledger.high_water_at) ledger.high_water_at = now;
    const cutoff = ledger.high_water_at - ROLLING_DAY_S;
    ledger.entries = ledger.entries.filter((e) => {
      if (e.at > cutoff) return true;
      const active = this.state.activeSwaps[e.swap_id];
      return Boolean(active && active.terminal_phase === null);
    });
    if (ledger.entries.some((e) => e.swap_id === swap.swap_id)) return;
    if (ledger.entries.length >= MAX_OUTFLOW_ENTRIES) {
      ledger.entries.shift();
    }
    ledger.entries.push({
      swap_id: swap.swap_id,
      at: now,
      side: swap.side,
      chain: swap.chain,
      asset: String(swap.asset).toUpperCase(),
      noid_micro: String(swap.fill_noid_micro),
      quote_units: String(swap.locked_quote_units),
    });
  }

  // ------------------------------------------------------------------ Anti-Double-Fund Tombstones

  _resolveSwapHashlock(swap, hv = null, tickRes = null) {
    if (swap && swap.hashlock) return normalizeHashlock(swap.hashlock);
    const tickHl =
      (tickRes && typeof tickRes.hashlock === "string" && tickRes.hashlock) ||
      (tickRes && isPlainObject(tickRes.swap_terms) && typeof tickRes.swap_terms.hashlock === "string"
        ? tickRes.swap_terms.hashlock
        : null);
    if (tickHl) return normalizeHashlock(tickHl);
    const snap = hv ? hv.snapshot() : swap && swap.handover_snapshot;
    if (snap && snap.bundle && typeof snap.bundle.text === "string") {
      const hl = extractHashlockFromBundleText(snap.bundle.text);
      if (hl) {
        if (swap && !swap.contract_root) {
          const cr = extractContractRootFromBundleText(snap.bundle.text);
          if (cr) swap.contract_root = cr;
        }
        return hl;
      }
    }
    if (swap && typeof swap.bundle_file === "string" && swap.bundle_file.length > 0) {
      try {
        const text = readBoundedNoFollow(swap.bundle_file, HV2.MAX_BUNDLE_CHARS);
        const hl = extractHashlockFromBundleText(text);
        if (hl) {
          if (!swap.contract_root) {
            const cr = extractContractRootFromBundleText(text);
            if (cr) swap.contract_root = cr;
          }
          return hl;
        }
      } catch {
        /* fall through to fail-closed MISSING_HASHLOCK */
      }
    }
    return null;
  }

  /**
   * N-3: every check `reserveFundingOnce` makes, and NO write. Validates live mode, swap id, funding kind, the 64-hex
   * hashlock, any existing tombstone for the swap or the hashlock (a tombstone of THIS swap and kind with no txid yet is the
   * crash-window leftover and is allowed through), the per-swap flags, and the rolling outflow caps.
   * Throws the same `ExecutorStateError` codes as `reserveFundingOnce`.
   */
  _precheckFunding(swapId, hashlock, kind, at) {
    this._ensureStarted();
    if (!this.live) {
      throw new ExecutorStateError("DRY_RUN_REFUSED", "funding reservation is forbidden in dry-run mode");
    }
    const ts = this.now(at);
    if (!note.isHex64(swapId)) {
      throw new ExecutorStateError("INVALID_SWAP_ID", "swapId must be 64 lower-case hex");
    }
    if (kind !== "fund_htlc" && kind !== "lock_counter") {
      throw new ExecutorStateError("INVALID_FUNDING_KIND", `invalid funding kind "${String(kind)}"`);
    }
    const normHashlock = hashlock !== null && hashlock !== undefined ? normalizeHashlock(hashlock) : null;
    if (normHashlock === null) {
      throw new ExecutorStateError(
        "MISSING_HASHLOCK",
        `cannot reserve ${kind} for swap ${swapId} without a validated 64-hex hashlock`,
      );
    }

    const swap = this.state.activeSwaps[swapId] || null;

    // A tombstone, with or without a txid, means "may have been sent": a FRESH send never passes it (fail closed).
    if (Object.prototype.hasOwnProperty.call(this.state.fundedSwapIds, swapId)) {
      throw new ExecutorStateError("DOUBLE_FUND_BLOCKED", `swap ${swapId} already has a funding tombstone`);
    }
    if (Object.prototype.hasOwnProperty.call(this.state.fundedHashlocks, normHashlock)) {
      throw new ExecutorStateError(
        "DOUBLE_FUND_BLOCKED",
        `hashlock ${normHashlock} was already funded under swap ${this.state.fundedHashlocks[normHashlock].swap_id}`,
      );
    }
    if (swap && kind === "fund_htlc" && swap.funding_intent_recorded) {
      throw new ExecutorStateError("DOUBLE_FUND_BLOCKED", `swap ${swapId} already recorded funding_intent_recorded`);
    }
    if (swap && kind === "lock_counter" && swap.counter_lock_recorded) {
      throw new ExecutorStateError("DOUBLE_FUND_BLOCKED", `swap ${swapId} already recorded counter_lock_recorded`);
    }

    if (swap) {
      const capCheck = this.checkOutflowCaps(
        swap.side,
        swap.asset,
        swap.fill_noid_micro,
        swap.locked_quote_units,
        ts,
        { includeInFlight: true, excludeSwapId: swapId },
      );
      if (!capCheck.ok) {
        throw new ExecutorStateError("OUTFLOW_CAP_EXCEEDED", capCheck.reason);
      }
    }
    return { ts, normHashlock, swap };
  }

  /**
   * N-3: burn the permanent tombstones and consume the outflow cap. Called ONLY once the CLI has confirmed a persisted
   * `pending_tx` / an accepted or possibly-accepted send (or a lock transaction hash). Idempotent for the same swap.
   * Never re-checks caps: the funds are already committed, the books must record it.
   */
  _commitFunding(swapId, hashlock, kind, at, { txid = null } = {}) {
    this._ensureStarted();
    const ts = this.now(at);
    const normHashlock = normalizeHashlock(hashlock);
    if (normHashlock === null) {
      throw new ExecutorStateError("MISSING_HASHLOCK", `cannot commit ${kind} for swap ${swapId} without a hashlock`);
    }
    const swap = this.state.activeSwaps[swapId] || null;
    const prev = this.state.fundedSwapIds[swapId];
    this.state.fundedSwapIds[swapId] = {
      recorded_at: prev ? prev.recorded_at : ts,
      kind,
      txid: txid || (prev ? prev.txid : null) || null,
      hashlock: normHashlock,
    };
    const prevHl = this.state.fundedHashlocks[normHashlock];
    this.state.fundedHashlocks[normHashlock] = {
      swap_id: swapId,
      recorded_at: prevHl ? prevHl.recorded_at : ts,
      kind,
      txid: txid || (prevHl ? prevHl.txid : null) || null,
    };
    if (swap) {
      if (kind === "fund_htlc") swap.funding_intent_recorded = true;
      if (kind === "lock_counter") swap.counter_lock_recorded = true;
      swap.hashlock = normHashlock;
      swap.funding_refusal_count = 0;
      swap.funding_retry_after = null;
      swap.funding_attempt_kind = null;
      swap.funding_attempt_at = null;
      swap.updated_at = ts;
      this._recordOutflowEntry(swap, ts);
    }
    this._persistState(ts);
    return { swapId, hashlock: normHashlock, kind, recordedAt: ts };
  }

  /**
   * N-3: the DURABLE transient reservation. Written before a funding call starts, cleared on a clean refusal / a confirmed
   * commit. A restart that finds it set knows a send may have happened and ADOPTS (retry-pending) before it ever sends fresh.
   */
  _beginFundingAttempt(swap, kind, now) {
    swap.funding_attempt_kind = kind;
    swap.funding_attempt_at = now;
    swap.updated_at = now;
    this._persistState(now);
  }

  _endFundingAttempt(swap, now) {
    if (swap.funding_attempt_kind === null || swap.funding_attempt_kind === undefined) return;
    swap.funding_attempt_kind = null;
    swap.funding_attempt_at = null;
    swap.updated_at = now;
    this._persistState(now);
  }

  /** [H-2] Amendment F: a late `cancel` can never abort a swap whose funding may be under way (can never be undone). */
  _markNothingFundedFalse(swapId, ts) {
    const swap = this.state.activeSwaps[swapId] || null;
    const hv = this._handovers.get(swapId);
    if (hv) {
      hv.fact("nothing_funded", false, ts);
      if (swap && swap.terminal_phase === null) {
        swap.handover_snapshot = hv.snapshot();
      }
    }
    this._persistState(ts);
  }

  /**
   * Atomically persist permanent anti-double-fund tombstones (`fundedSwapIds`, `fundedHashlocks`)
   * BEFORE any `fundHtlc` or `lockCounter` broadcast (legacy one-shot form: precheck + commit).
   *
   * Strictly fail-closed:
   *   - Refuses dry-run mode (`DRY_RUN_REFUSED`).
   *   - Requires a validated 64-hex hashlock (`MISSING_HASHLOCK` if null/missing).
   *   - Refuses any duplicate `swapId` OR duplicate `hashlock` (`DOUBLE_FUND_BLOCKED`).
   *   - Re-checks rolling outflow caps before writing tombstone (`OUTFLOW_CAP_EXCEEDED`).
   * The settlement path no longer calls this before a send (N-3): it prechecks, sends, and commits on confirmation.
   */
  reserveFundingOnce(swapId, hashlock, kind, at) {
    const { ts, normHashlock } = this._precheckFunding(swapId, hashlock, kind, at);
    this._commitFunding(swapId, normHashlock, kind, ts, { txid: null });
    // [H-2] Amendment F: immediately mark `nothing_funded = false` on HandoverV2 BEFORE broadcast
    // for BOTH `fund_htlc` and `lock_counter` so a late `cancel` can never abort a funded swap.
    this._markNothingFundedFalse(swapId, ts);
    return { swapId, hashlock: normHashlock, kind, recordedAt: ts };
  }

  _recordFundingTxid(swapId, hashlock, kind, txid, at) {
    if (typeof txid !== "string" || txid.length === 0) return;
    const ts = this.now(at);
    const normHashlock = hashlock ? normalizeHashlock(hashlock) : null;
    if (this.state.fundedSwapIds[swapId]) {
      this.state.fundedSwapIds[swapId].txid = txid;
    }
    if (normHashlock && this.state.fundedHashlocks[normHashlock]) {
      this.state.fundedHashlocks[normHashlock].txid = txid;
    }
    const swap = this.state.activeSwaps[swapId];
    if (swap) {
      if (kind === "fund_htlc") swap.funded_txid = txid;
      if (kind === "lock_counter") swap.counter_lock_txid = txid;
      swap.updated_at = ts;
    }
    this._persistState(ts);
  }

  // ------------------------------------------------------------------ Halt & Withdraw All

  async _recordErrorAndCheckBreaker(subsystem, reason, now) {
    if (subsystem === "quotes") {
      this.state.consecutiveQuoteErrors = (this.state.consecutiveQuoteErrors || 0) + 1;
    } else {
      this.state.consecutiveSettlementErrors = (this.state.consecutiveSettlementErrors || 0) + 1;
    }
    this.state.consecutiveErrors = Math.max(
      this.state.consecutiveQuoteErrors || 0,
      this.state.consecutiveSettlementErrors || 0,
    );
    this._persistState(now);
    const current =
      subsystem === "quotes" ? this.state.consecutiveQuoteErrors : this.state.consecutiveSettlementErrors;
    if (current >= this.maxConsecutiveErrors) {
      await this._haltUnlocked("CONSECUTIVE_ERRORS", now, [reason]);
      return true;
    }
    return false;
  }

  async _haltUnlocked(reason, ts, extraReasons = []) {
    this.state.halted = true;
    const all = [reason, ...(Array.isArray(extraReasons) ? extraReasons : [])]
      .filter((r) => typeof r === "string" && r.length > 0)
      .map((r) => ob.sanitizeDisplayText(redactUrls(r), 200));
    for (const r of all) {
      if (!this.state.haltReasons.includes(r)) {
        if (this.state.haltReasons.length >= MAX_HALT_REASONS) this.state.haltReasons.shift();
        this.state.haltReasons.push(r);
      }
    }
    // [M-3] ALWAYS withdraw open quotes on halt even if `_persistState` throws (e.g. TOO_LARGE)!
    let persistErr = null;
    try {
      this._persistState(ts);
    } catch (e) {
      persistErr = e;
    }
    const withdrawn = await this._withdrawAllQuotesUnlocked(ts, reason);
    if (persistErr) {
      try {
        this._persistState(ts);
      } catch {
        if (this.listenerCount("error") > 0) this.emit("error", persistErr);
      }
    }
    this.emit("halt", { reason, haltReasons: [...this.state.haltReasons], withdrawn });
    return { halted: true, haltReasons: [...this.state.haltReasons], withdrawn };
  }

  /**
   * D2 (Sepolia soak): a transient upstream condition (the producer paused itself, its snapshot grew stale) withdraws every open quote
   * like a halt but is NOT sticky: `this.waiting` says why, and the next healthy snapshot resumes offering with no click. Every poll while
   * waiting retries the withdrawals until the relays accept them. Safety events (crossed quotes, simulated quotes, kill switch,
   * settlement breakers) still halt.
   */
  async _waitResultUnlocked(code, ts, reasons, text) {
    const list = [...(Array.isArray(reasons) ? reasons : [])]
      .filter((r) => typeof r === "string" && r.length > 0)
      .slice(0, MAX_HALT_REASONS)
      .map((r) => ob.sanitizeDisplayText(redactUrls(r), 200));
    // F5: the producer paused itself on a lagging node: the same clock as the engine's own lag
    if (code === "PRODUCER_PAUSED") {
      const lags = list.filter((r) => NODE_LAG_RE.test(r));
      const lag = lags[0];
      for (const kind of ["noid", "evm"]) {
        const r = lags.find((x) => lagKindOf(x) === kind);
        if (r) this._noteNodeLag(`producer:${kind}`, r, ts);
        else this._clearNodeLag(`producer:${kind}`);
      }
      if (await this._haltOnPersistentLagUnlocked(ts)) return { ok: false, code: "NODE_LAG_PERSISTENT", reason: lag, halted: true, published: [] };
    }
    const since = this.waiting && this.waiting.code === code ? this.waiting.since : ts;
    this.waiting = { code, reasons: list, since };
    const withdrawn = await this._withdrawAllQuotesUnlocked(ts, "waiting");
    this.emit("waiting", { code, reasons: list, since, withdrawn });
    return { ok: false, code, reason: text, waiting: true, halted: false, withdrawn, published: [] };
  }

  async halt(reason, at, extraReasons = []) {
    this._ensureStarted();
    const ts = this.now(at);
    return this._withCycleLock(() => this._haltUnlocked(reason, ts, extraReasons));
  }

  async _withdrawQuote(quoteId, now, reason = "withdrawn") {
    const entry = this.state.quoteMap[quoteId];
    if (!entry || entry.status === "closed") return null;
    if (this._inFlightWithdrawals.has(quoteId)) return null;

    if (!this.live) {
      this._logDryRun("would_withdraw", { quote_id: quoteId, order_d: entry.d, reason });
      return { quote_id: quoteId, order_d: entry.d, dryRun: true };
    }

    this._inFlightWithdrawals.add(quoteId);
    try {
      const createdAt = Math.max(now, (entry.last_created_at || entry.created_at) + 1);
      const expiresAt = Math.min(Math.max(entry.expires_at, createdAt + 600), createdAt + ob.MAX_EXPIRY_S);

      const closedEv = await ob.buildOrderEventAsync(
        {
          secret: this._secretBuf,
          d: entry.d,
          side: entry.side,
          chain: entry.chain,
          network: entry.network,
          asset: entry.asset,
          contract_version: entry.contract_version,
          status: "closed",
          now: createdAt,
          expiresAt,
          powBits: this.powBits,
        },
        this.policyOpts,
      );

      // Strictly reference ONLY prior non-closed event IDs (NEVER include the closed tombstone ID).
      const priorNonClosedIds = (Array.isArray(entry.event_ids) ? entry.event_ids : []).filter(
        (id) => note.isHex64(id) && id !== closedEv.id,
      );

      const deleteEv = ob.buildOrderDeleteEvent({
        secret: this._secretBuf,
        pub: this.makerPub,
        d: entry.d,
        ids: priorNonClosedIds,
        now: Math.max(now, createdAt),
        reason,
      });

      if (this.relay && typeof this.relay.publish === "function") {
        const closedRes = await this.relay.publish(closedEv);
        if (closedRes && typeof closedRes.accepted === "number" && closedRes.accepted <= 0) {
          throw new Error(`no relay accepted closed tombstone for ${quoteId}`);
        }
        try {
          await this.relay.publish(deleteEv);
        } catch {
          /* NIP-09 deletion is a best-effort courtesy once the closed tombstone is accepted */
        }
      }

      entry.status = "closed";
      entry.last_created_at = createdAt;
      entry.last_closed_event_id = closedEv.id;
      entry.event_ids = priorNonClosedIds.slice(-MAX_QUOTE_EVENT_IDS);

      // [M-3] Never fail quote withdrawal after relays accepted the closed tombstone (e.g. under TOO_LARGE).
      try {
        this._persistState(now);
      } catch (e) {
        if (this.listenerCount("error") > 0) this.emit("error", e);
      }
      return {
        quote_id: quoteId,
        order_d: entry.d,
        closed_event_id: closedEv.id,
        delete_event_id: deleteEv.id,
        deleted_ids: priorNonClosedIds,
      };
    } finally {
      this._inFlightWithdrawals.delete(quoteId);
    }
  }

  async _withdrawAllQuotesUnlocked(ts, reason = "withdrawn") {
    const withdrawn = [];
    for (const quoteId of Object.keys(this.state.quoteMap).sort()) {
      const entry = this.state.quoteMap[quoteId];
      if (entry && (entry.status === "open" || entry.status === "taken")) {
        try {
          const res = await this._withdrawQuote(quoteId, ts, reason);
          if (res) withdrawn.push(res);
        } catch (e) {
          // Per-quote catch ensures one failed withdrawal never blocks withdrawing remaining quotes;
          // status remains non-closed so the next cycle retries withdrawal.
          this.emit("withdraw-error", { quote_id: quoteId, reason: e ? e.message : "withdraw failed" });
        }
      }
    }
    return withdrawn;
  }

  async withdrawAllQuotes(at, reason = "withdrawn") {
    this._ensureStarted();
    const ts = this.now(at);
    return this._withCycleLock(() => this._withdrawAllQuotesUnlocked(ts, reason));
  }

  // ------------------------------------------------------------------ Quote Polling & Publishing

  _resolveMakerAddressesForQuote(q) {
    const makerNoid = this.addresses.makerNoid || this.addresses.noid || null;
    const byChainNet =
      this.addresses.quoteAddresses && this.addresses.quoteAddresses[`${q.chain}:${q.network}`];
    const byChain =
      this.addresses.quoteAddresses && this.addresses.quoteAddresses[q.chain];
    // the maker's Ethereum key is one address on every EVM chain: a Base or Arbitrum quote is paid to it unless an address is set for that chain
    const evmAddr = isEvmChain(q.chain) ? this.addresses.ethAddress || (this.addresses.quoteAddresses && this.addresses.quoteAddresses.eth) || null : null;
    const makerQuoteAddr = byChainNet || byChain || this.addresses[`${q.chain}Address`] || evmAddr || null;
    const btcPubkey = q.btc_pubkey || this.addresses.btcPubkey || null;
    const btcAddress = q.btc_address || this.addresses.btcAddress || null;
    return { makerNoid, makerQuoteAddr, btcPubkey, btcAddress };
  }

  _findQuoteByOrderD(orderD) {
    for (const quoteId of Object.keys(this.state.quoteMap)) {
      const entry = this.state.quoteMap[quoteId];
      if (entry.d === orderD) return { quoteId, entry };
    }
    return null;
  }

  async pollQuotes(at) {
    this._ensureStarted();
    const ts = this.now(at);
    return this._withCycleLock(() => this._pollQuotesUnlocked(ts));
  }

  async _pollQuotesUnlocked(ts) {
    let readRes;
    try {
      if (this.readQuotesFn) {
        const raw = await this.readQuotesFn();
        readRes = raw && typeof raw.ok === "boolean" ? raw : obView.parseMakerQuotesJson(raw, this.policyOpts);
      } else if (this.quotesFile) {
        readRes = obView.parseMakerQuotesFile(this.quotesFile, this.policyOpts);
      } else {
        return { ok: false, code: "NO_QUOTES_SOURCE", reason: "No quotesFile or readQuotes source configured." };
      }
    } catch (e) {
      await this._recordErrorAndCheckBreaker("quotes", e ? e.message : "quote read failed", ts);
      return { ok: false, code: "READ_ERROR", reason: e ? e.message : "quote read failed" };
    }

    if (!readRes || !readRes.ok) {
      const reason = readRes ? readRes.reason : "failed to parse maker quotes";
      await this._recordErrorAndCheckBreaker("quotes", reason, ts);
      return { ok: false, code: readRes ? readRes.code : "INVALID_QUOTES", reason };
    }

    const doc = readRes.data;

    // A producer that halted writes NO quotes and is labelled dry-run/simulated (swap-cli: `live_authorized` excludes a halted tick). That is
    // the producer's own halt, with its own reasons, not simulated quotes: report it as SNAPSHOT_HALTED with those reasons (Sepolia soak:
    // "Halted: SIMULATED_QUOTES_IN_LIVE" hid why). A snapshot that carries quotes while simulated still halts as SIMULATED_QUOTES_IN_LIVE.
    if (this.live && doc.halted === true && Array.isArray(doc.quotes) && doc.quotes.length === 0) {
      if (!producerReasonsSticky(doc.halt_reasons)) {
        return this._waitResultUnlocked("PRODUCER_PAUSED", ts, doc.halt_reasons, "The quote producer paused itself; open quotes were withdrawn and offering resumes once it is healthy.");
      }
      const haltRes = await this._haltUnlocked("SNAPSHOT_HALTED", ts, doc.halt_reasons);
      return { ok: false, code: "SNAPSHOT_HALTED", reason: "Upstream maker snapshot reported halted=true.", halted: true, withdrawn: haltRes.withdrawn, published: [] };
    }

    // Live mode unconditionally halts & withdraws ALL open quotes on simulated / dry-run snapshots!
    if (this.live && (doc.simulated === true || doc.mode !== "live") && !this.allowSimulatedQuotesInLive) {
      const haltRes = await this._haltUnlocked("SIMULATED_QUOTES_IN_LIVE", ts);
      return {
        ok: false,
        code: "SIMULATED_QUOTES_IN_LIVE",
        reason: "Refusing simulated or dry-run quotes snapshot in live mode; halted and withdrew open quotes.",
        halted: true,
        published: [],
        withdrawn: haltRes.withdrawn,
      };
    }

    // Stale price feed or future skew -> immediate halt + withdraw ALL published quotes!
    // A snapshot that only grew old means the producer stopped or is restarting: wait (offers withdrawn) for a fresh one (soak decision D2).
    // A snapshot from the future is a clock problem: that still halts.
    if (this.live && ts - doc.generated_at > this.maxQuoteAgeS && doc.generated_at <= ts + QUOTE_FUTURE_SKEW_S) {
      return this._waitResultUnlocked("SNAPSHOT_STALE", ts, [`the newest quote snapshot is ${ts - doc.generated_at} s old`], "The quote snapshot is stale; open quotes were withdrawn and offering resumes once a fresh one arrives.");
    }
    if (ts - doc.generated_at > this.maxQuoteAgeS || doc.generated_at > ts + QUOTE_FUTURE_SKEW_S) {
      const haltRes = await this._haltUnlocked("STALE_PRICE_FEED", ts);
      return {
        ok: false,
        code: "STALE_PRICE_FEED",
        reason: `Quote snapshot generated_at (${doc.generated_at}) is stale or skewed at ${ts}.`,
        halted: true,
        withdrawn: haltRes.withdrawn,
        published: [],
      };
    }

    // [M-2] Track latest verified snapshot timestamp for stale-price sniping protection on takes.
    this.lastQuoteGeneratedAt = doc.generated_at;

    // Upstream maker snapshot halted: its own transient pause waits (D2); a kill switch or a halt carrying quotes stays a halt.
    if (this.live && doc.halted === true && (!Array.isArray(doc.quotes) || doc.quotes.length === 0) && !producerReasonsSticky(doc.halt_reasons)) {
      return this._waitResultUnlocked("PRODUCER_PAUSED", ts, doc.halt_reasons, "The quote producer paused itself; open quotes were withdrawn and offering resumes once it is healthy.");
    }
    if (doc.halted === true) {
      const haltRes = await this._haltUnlocked("SNAPSHOT_HALTED", ts, doc.halt_reasons);
      return {
        ok: false,
        code: "SNAPSHOT_HALTED",
        reason: "Upstream maker snapshot reported halted=true.",
        halted: true,
        withdrawn: haltRes.withdrawn,
        published: [],
      };
    }

    // [H-10] Detect crossed self-quotes (spread inversion: maxBid >= minAsk on same pair) -> halt & withdraw!
    const pairExtremes = new Map();
    for (const q of doc.quotes) {
      const pairKey = `${q.chain}:${q.network}:${q.asset}`;
      let rec = pairExtremes.get(pairKey);
      if (!rec) {
        rec = { maxBid: null, minAsk: null };
        pairExtremes.set(pairKey, rec);
      }
      const noid = BigInt(q.noid_micro);
      const quote = BigInt(q.quote_units);
      if (q.side === "buy-noid") {
        if (!rec.maxBid || quote * rec.maxBid.noid > rec.maxBid.quote * noid) {
          rec.maxBid = { noid, quote, id: q.quote_id };
        }
      } else if (q.side === "sell-noid") {
        if (!rec.minAsk || quote * rec.minAsk.noid < rec.minAsk.quote * noid) {
          rec.minAsk = { noid, quote, id: q.quote_id };
        }
      }
    }
    for (const [pairKey, rec] of pairExtremes.entries()) {
      if (rec.maxBid && rec.minAsk && rec.maxBid.quote * rec.minAsk.noid >= rec.minAsk.quote * rec.maxBid.noid) {
        const haltRes = await this._haltUnlocked("SPREAD_INVERSION", ts, [
          `crossed self-quotes on ${pairKey} (${rec.maxBid.id} >= ${rec.minAsk.id})`,
        ]);
        return {
          ok: false,
          code: "SPREAD_INVERSION",
          reason: `Crossed self-quotes detected on ${pairKey}; halted and withdrew all quotes.`,
          halted: true,
          withdrawn: haltRes.withdrawn,
          published: [],
        };
      }
    }

    // F5: the producer's snapshot is healthy, but the engine's own last read found a lagging node: no new offers until a fresh block
    // lands (a clean sync on a later tick clears it); past NODE_LAG_HALT_S without a break, stop.
    this._clearNodeLag("producer:noid");
    this._clearNodeLag("producer:evm");
    if (await this._haltOnPersistentLagUnlocked(ts)) {
      return { ok: false, code: "NODE_LAG_PERSISTENT", reason: "A node has lagged for too long.", halted: true, withdrawn: [], published: [] };
    }
    const lag = this.state.halted === true ? null : this.nodeLag();
    if (lag) {
      return this._waitResultUnlocked("NODE_LAG", ts, [lag.reason], "A node's newest block is too old; offers resume once a fresh block lands.");
    }

    // A healthy snapshot ends a wait: offering resumes on this very poll.
    if (this.waiting) {
      const was = this.waiting;
      this.waiting = null;
      this.emit("resumed", { code: was.code, since: was.since, at: ts });
    }

    // While halted, retry withdrawing any un-closed quotes until all relays accept closure.
    if (this.state.halted === true) {
      const withdrawn = await this._withdrawAllQuotesUnlocked(ts, "executor_halted");
      return {
        ok: false,
        code: "EXECUTOR_HALTED",
        reason: "MakerExecutor is halted.",
        halted: true,
        withdrawn,
        published: [],
      };
    }

    const withdrawn = [];
    // Process explicit withdrawals from snapshot.
    for (const qid of doc.withdraw_quote_ids) {
      if (this.state.quoteMap[qid] && this.state.quoteMap[qid].status !== "closed") {
        try {
          const w = await this._withdrawQuote(qid, ts, "withdrawn");
          if (w) withdrawn.push(w);
        } catch (e) {
          this.emit("withdraw-error", { quote_id: qid, reason: e ? e.message : "withdraw failed" });
        }
      }
    }

    // [P1] New work paused (power, lock screen, unsafeForNewSwaps, "Pause new offers"): withdraw every open quote, publish none.
    if (this._newWorkBlocks.size > 0) {
      const w = await this._withdrawAllQuotesUnlocked(ts, "paused");
      return { ok: true, paused: [...this._newWorkBlocks].sort(), skippedPublish: "paused", published: [], withdrawn: [...withdrawn, ...w] };
    }

    // [P1-5] Relays: live quoting needs at least two configured, and publishes nothing while none is reachable (a quote nobody can
    // take is not offered; the quotes already out expire on their own).
    const relayProblem = this._relayProblem();
    if (relayProblem) {
      return { ok: true, skippedPublish: relayProblem, published: [], withdrawn };
    }

    // Active-swap-first recovery: withdraw any stale pre-crash open quotes and never publish new ones.
    if (this.recoveryPending) {
      for (const qid of Object.keys(this.state.quoteMap).sort()) {
        const entry = this.state.quoteMap[qid];
        if (entry && entry.status === "open") {
          try {
            const w = await this._withdrawQuote(qid, ts, "recovery_pending");
            if (w) withdrawn.push(w);
          } catch (e) {
            this.emit("withdraw-error", { quote_id: qid, reason: e ? e.message : "withdraw failed" });
          }
        }
      }
      return {
        ok: true,
        recoveryPending: true,
        skippedPublish: "recovery_pending",
        published: [],
        withdrawn,
      };
    }

    // Withdraw any open quote absent from the snapshot, expired, or disallowed by preset.
    const snapshotIds = new Set(doc.quotes.map((q) => q.quote_id));
    for (const qid of Object.keys(this.state.quoteMap).sort()) {
      const entry = this.state.quoteMap[qid];
      if (entry.status !== "open") continue;
      const presetBlocked = this.preset === "miner-auto-sell" && entry.side !== "sell-noid";
      const chainUnsupported = Boolean(this.supportedChains && !this.supportedChains.has(entry.chain));
      if (!snapshotIds.has(qid) || entry.expires_at <= ts || presetBlocked || chainUnsupported) {
        try {
          const w = await this._withdrawQuote(
            qid,
            ts,
            chainUnsupported ? "unsupported_chain" : presetBlocked ? "preset_disallowed" : "superseded",
          );
          if (w) withdrawn.push(w);
        } catch (e) {
          this.emit("withdraw-error", { quote_id: qid, reason: e ? e.message : "withdraw failed" });
        }
      }
    }

    const published = [];
    const skipped = [];

    let currentOpenCount = Object.values(this.state.quoteMap).filter((e) => e.status === "open").length;
    const atSwapCapacity = this.activeSwapCount() >= this.maxConcurrentSwaps;

    for (const q of doc.quotes) {
      if (this.preset === "miner-auto-sell" && q.side !== "sell-noid") {
        skipped.push({ quote_id: q.quote_id, reason: "preset_miner_auto_sell" });
        continue;
      }
      if (this.remoteNoid && q.side !== "sell-noid") {
        skipped.push({ quote_id: q.quote_id, reason: "REMOTE_SELL_NOID_ONLY" });
        continue;
      }

      // [E2 / I1] Exhaustive market allowlist: an unknown chain, network or asset is never published (and never mapped to a default).
      if (marketProblem(q.chain, q.network, q.asset)) {
        skipped.push({ quote_id: q.quote_id, reason: "UNKNOWN_MARKET" });
        continue;
      }

      if (this.supportedChains && !this.supportedChains.has(q.chain)) {
        skipped.push({ quote_id: q.quote_id, reason: "UNSUPPORTED_EXECUTOR_CHAIN" });
        continue;
      }

      const gate = HV2.validateProductionGate(
        { chain: q.chain, network: q.network, asset: q.asset },
        { allowProduction: this.allowProduction, pinnedPrograms: this.pinnedPrograms },
      );
      if (!gate.ok) {
        skipped.push({ quote_id: q.quote_id, reason: gate.code });
        continue;
      }

      const qNoid = BigInt(q.noid_micro);
      const qUnits = BigInt(q.quote_units);
      const assetKey = String(q.asset).toUpperCase();

      // [C-1] Refuse publishing mainnet buy-noid quotes if buyCapConfig is unset (never wait until handleGiftwrap!).
      if (q.side === "buy-noid" && HV2.isProductionNetwork(q.chain, q.network) && !this.buyCaps) {
        skipped.push({ quote_id: q.quote_id, reason: "BUY_CAPS_REQUIRED" });
        continue;
      }

      // [H-10] In live mode (unless test-uncapped), require hourly & daily quote outflow caps before publishing buy-noid.
      if (
        this.live &&
        !this._allowUncappedInTest &&
        q.side === "buy-noid" &&
        (this.maxHourlyQuoteOutflowByAsset[assetKey] === undefined ||
          this.maxDailyQuoteOutflowByAsset[assetKey] === undefined)
      ) {
        skipped.push({ quote_id: q.quote_id, reason: "MISSING_QUOTE_OUTFLOW_CAPS" });
        continue;
      }

      // [H-10] Enforce per-swap + rolling hourly/daily outflow caps and buyCaps BEFORE publishing!
      const capCheck = this.checkOutflowCaps(q.side, q.asset, qNoid, qUnits, ts, { includeInFlight: true });
      if (!capCheck.ok) {
        skipped.push({ quote_id: q.quote_id, reason: capCheck.code });
        continue;
      }
      if (q.side === "buy-noid" && this.buyCaps) {
        const bc = this.buyCaps.check(qNoid, ts);
        if (!bc.ok) {
          skipped.push({ quote_id: q.quote_id, reason: "BUY_CAP_EXCEEDED" });
          continue;
        }
      }

      const existing = this.state.quoteMap[q.quote_id];
      if (
        existing &&
        existing.status === "open" &&
        existing.side === q.side &&
        existing.chain === q.chain &&
        existing.network === q.network &&
        existing.asset === q.asset &&
        existing.noid_micro === q.noid_micro &&
        existing.quote_units === q.quote_units &&
        existing.expires_at === q.expires_at
      ) {
        existing.snapshot_generated_at = doc.generated_at;
        continue;
      }

      if (existing && existing.status === "taken") {
        skipped.push({ quote_id: q.quote_id, reason: "already_taken" });
        continue;
      }

      if (!existing || existing.status !== "open") {
        if (atSwapCapacity) {
          skipped.push({ quote_id: q.quote_id, reason: "max_concurrent_swaps" });
          continue;
        }
        if (currentOpenCount >= this.maxOpenQuotes) {
          skipped.push({ quote_id: q.quote_id, reason: "max_open_quotes" });
          continue;
        }
      }

      const { makerNoid, makerQuoteAddr, btcPubkey, btcAddress } = this._resolveMakerAddressesForQuote(q);
      if (!makerNoid || !makerQuoteAddr) {
        skipped.push({ quote_id: q.quote_id, reason: "missing_maker_addresses" });
        continue;
      }

      const reusingOpenD = Boolean(existing && existing.status === "open");
      const d = reusingOpenD ? existing.d : ob.newOrderId();
      const createdAt = existing ? Math.max(ts, (existing.last_created_at || existing.created_at) + 1) : ts;
      const expiresAt = Math.min(q.expires_at, createdAt + ob.MAX_EXPIRY_S);
      if (expiresAt <= createdAt) {
        skipped.push({ quote_id: q.quote_id, reason: "expired" });
        continue;
      }

      const contractVersion = engineContractVersion(gate.netSpec);

      if (!this.live) {
        this._logDryRun("would_publish", {
          quote_id: q.quote_id,
          order_d: d,
          side: q.side,
          chain: q.chain,
          network: q.network,
          asset: q.asset,
          noid_micro: q.noid_micro,
          quote_units: q.quote_units,
          expires_at: expiresAt,
        });
        published.push({ quote_id: q.quote_id, order_d: d, dryRun: true });
        if (!reusingOpenD) currentOpenCount += 1;
        continue;
      }

      try {
        const ev = await ob.buildOrderEventAsync(
          {
            secret: this._secretBuf,
            d,
            side: q.side,
            chain: q.chain,
            network: q.network,
            asset: q.asset,
            contract_version: contractVersion,
            status: "open",
            noid_micro: q.noid_micro,
            quote_units: q.quote_units,
            maker_noid: makerNoid,
            maker_quote_addr: makerQuoteAddr,
            ...(q.chain === "btc" && btcPubkey ? { btc_pubkey: btcPubkey } : {}),
            ...(q.chain === "btc" && btcAddress ? { btc_address: btcAddress } : {}),
            now: createdAt,
            expiresAt,
            powBits: this.powBits,
          },
          this.policyOpts,
        );

        if (this.relay && typeof this.relay.publish === "function") {
          const pubRes = await this.relay.publish(ev);
          if (pubRes && typeof pubRes.accepted === "number" && pubRes.accepted <= 0) {
            throw new Error("no relay accepted order event");
          }
        }

        // Only inherit prior event_ids when updating the same open `d` (never across minted new `d`).
        const prevIds =
          reusingOpenD && existing.d === d && Array.isArray(existing.event_ids) ? existing.event_ids : [];
        const nextIds = [...prevIds.filter((id) => id !== ev.id), ev.id].slice(-MAX_QUOTE_EVENT_IDS);

        this.state.quoteMap[q.quote_id] = {
          d,
          side: q.side,
          chain: q.chain,
          network: q.network,
          asset: q.asset,
          contract_version: contractVersion,
          noid_micro: q.noid_micro,
          quote_units: q.quote_units,
          maker_noid: makerNoid,
          maker_quote_addr: makerQuoteAddr,
          ...(q.chain === "btc" && btcPubkey ? { btc_pubkey: btcPubkey } : {}),
          ...(q.chain === "btc" && btcAddress ? { btc_address: btcAddress } : {}),
          ...(isEvmChain(q.chain) && typeof q.gas_reserved_wei === "string" ? { gas_reserved_wei: q.gas_reserved_wei } : {}),
          tier_index: q.tier_index,
          expires_at: expiresAt,
          created_at: reusingOpenD ? existing.created_at : createdAt,
          last_created_at: createdAt,
          event_ids: nextIds,
          status: "open",
          snapshot_generated_at: doc.generated_at,
        };
        if (!reusingOpenD) currentOpenCount += 1;
        this._persistState(ts);
        published.push({ quote_id: q.quote_id, order_d: d, event_id: ev.id });
      } catch (e) {
        const tripped = await this._recordErrorAndCheckBreaker("quotes", e ? e.message : "publish failed", ts);
        if (tripped) {
          return { ok: false, code: "CONSECUTIVE_ERRORS", halted: true, published, withdrawn };
        }
        skipped.push({ quote_id: q.quote_id, reason: e ? e.message : "publish_error" });
      }
    }

    // Only reset quote-subsystem error counter (NEVER resets consecutiveSettlementErrors!).
    this.state.consecutiveQuoteErrors = 0;
    this._persistState(ts);
    return { ok: true, published, withdrawn, skipped };
  }

  // ------------------------------------------------------------------ Incoming NIP-59 Giftwraps & Handover

  _rememberWrapId(wrapId) {
    if (!note.isHex64(wrapId) || this._processedWrapSet.has(wrapId)) return;
    this._processedWrapSet.add(wrapId);
    this.state.processedWrapIds.push(wrapId);
    while (this.state.processedWrapIds.length > MAX_PROCESSED_WRAP_IDS) {
      const evicted = this.state.processedWrapIds.shift();
      this._processedWrapSet.delete(evicted);
    }
  }

  async _sendHandoverMessages(messages, now) {
    const sent = [];
    for (const msg of messages) {
      if (!this.live) {
        this._logDryRun("would_send_handover", { to: msg.to, type: msg.type, seq: msg.seq });
        sent.push({ to: msg.to, type: msg.type, seq: msg.seq, dryRun: true });
        continue;
      }
      const { wrap } = HV2.wrapMessageV2(msg.content, this._secretBuf, msg.to, {
        now,
        backdateS: this.wrapBackdateS,
      });
      if (this.relay && typeof this.relay.publish === "function") {
        const pubRes = await this.relay.publish(wrap);
        if (pubRes && typeof pubRes.accepted === "number" && pubRes.accepted <= 0) {
          throw new Error(`no relay accepted handover message (${msg.type})`);
        }
      }
      sent.push({ to: msg.to, type: msg.type, seq: msg.seq, wrapId: wrap.id });
    }
    return sent;
  }

  async _emitStandaloneDecline(from, swapId, reason, now) {
    if (!this.live) {
      this._logDryRun("would_decline", { to: from, swap_id: swapId, reason });
      return { ok: true, declined: reason, dryRun: true };
    }
    const content = HV2.serializeMessageV2({
      swap: swapId,
      taker: from,
      seq: 1,
      type: "decline",
      body: { reason },
    });
    await this._sendHandoverMessages([{ to: from, type: "decline", seq: 1, content }], now);
    return { ok: true, declined: reason };
  }

  _rememberDeclinedTake(key) {
    if (this._declinedTakeCache.has(key)) {
      this._declinedTakeCache.delete(key);
    }
    this._declinedTakeCache.set(key, true);
    if (this._declinedTakeCache.size > MAX_DECLINED_TAKE_CACHE) {
      const oldest = this._declinedTakeCache.keys().next().value;
      if (oldest !== undefined) this._declinedTakeCache.delete(oldest);
    }
  }

  _canEmitDecline(quoteId, ts) {
    // Rolling 60-second global decline cap.
    const cutoff = ts - 60;
    while (this._recentDeclineTimes.length > 0 && this._recentDeclineTimes[0] <= cutoff) {
      this._recentDeclineTimes.shift();
    }
    if (this._recentDeclineTimes.length >= this.maxDeclinesPerMinute) {
      return false;
    }
    // Per-quote decline cap (`HV2.MAX_DECLINES`).
    if (quoteId) {
      const prev = this._declinesByQuote.get(quoteId) || 0;
      if (prev >= HV2.MAX_DECLINES) {
        return false;
      }
      this._declinesByQuote.set(quoteId, prev + 1);
      if (this._declinesByQuote.size > 1024) {
        const oldest = this._declinesByQuote.keys().next().value;
        if (oldest !== undefined) this._declinesByQuote.delete(oldest);
      }
    }
    this._recentDeclineTimes.push(ts);
    return true;
  }

  async handleGiftwrap(wrapEvent, at) {
    this._ensureStarted();
    const ts = this.now(at);

    if (!wrapEvent || typeof wrapEvent !== "object") {
      return { ok: false, code: "BAD_WRAP", reason: "wrapEvent must be an object" };
    }
    if (typeof wrapEvent.id === "string" && this._processedWrapSet.has(wrapEvent.id)) {
      return { ok: true, ignored: "duplicate_wrap" };
    }
    if (!this._secretBuf) {
      return { ok: false, code: "NO_SECRET", reason: "no Nostr secret configured to unwrap NIP-59 messages" };
    }

    const unwrapped = HV2.unwrapMessageV2(wrapEvent, this._secretBuf, {
      minPowBits: this.minWrapPowBits,
    });
    if (!unwrapped.ok) {
      return { ok: false, code: unwrapped.code, reason: unwrapped.reason };
    }

    const msg = unwrapped.msg;
    const from = unwrapped.author;

    // Case A: Existing swap message (serialized per swap via _withSwapLock; always allowed during recoveryPending).
    if (Object.prototype.hasOwnProperty.call(this.state.activeSwaps, msg.swap)) {
      return this._withSwapLock(msg.swap, async () => {
        if (this._processedWrapSet.has(unwrapped.wrapId)) {
          return { ok: true, ignored: "duplicate_wrap" };
        }
        const existingSwap = this.state.activeSwaps[msg.swap];
        if (!existingSwap || existingSwap.terminal_phase !== null) {
          this._rememberWrapId(unwrapped.wrapId);
          this._persistState(ts);
          return { ok: true, ignored: "swap_terminal", swap_id: msg.swap };
        }
        if (!this.live) {
          this._logDryRun("would_route_handover", { swap_id: msg.swap, type: msg.type, seq: msg.seq });
          return { ok: true, dryRun: true, action: "would_route", swap_id: msg.swap };
        }
        this._rememberWrapId(unwrapped.wrapId);
        const hv = this._handovers.get(msg.swap);
        if (!hv) {
          this._persistState(ts);
          return { ok: true, ignored: "no_handover_machine", swap_id: msg.swap };
        }
        const out = hv.receive({ from, content: unwrapped.content, at: ts });
        await this.driveHandover(existingSwap, hv, out, ts);
        return { ok: true, action: "routed", swap_id: msg.swap, phase: existingSwap.phase };
      });
    }

    // Silent drops BEFORE _rememberWrapId and WITHOUT _persistState (zero disk I/O / LRU eviction DoS!).
    if (msg.type !== "take" || msg.seq !== 1 || msg.taker !== from) {
      return { ok: true, dropped: "unknown_swap" };
    }

    const tb = msg.body;
    const matchedQuick = this._findQuoteByOrderD(tb.order_d);
    if (!matchedQuick) {
      return { ok: true, dropped: "foreign_order_d" };
    }

    // [H-4] Bind all 10 take fields (order_d, swap, taker, chain, network, asset, side, fill_noid_micro, quote_units, pow_nonce).
    const powRes = HV2.verifyTakePow(
      {
        order_d: tb.order_d,
        swap: msg.swap,
        taker: from,
        chain: tb.chain,
        network: tb.network,
        asset: tb.asset,
        side: tb.side,
        fill_noid_micro: tb.fill_noid_micro,
        quote_units: tb.quote_units,
        pow_nonce: tb.pow_nonce,
      },
      this.minTakePowBits,
    );
    if (!powRes.ok) {
      return { ok: true, dropped: "invalid_pow" };
    }

    // [H-4] Deduplicate replayed declined takes in memory (zero _withCycleLock, zero fsyncSync, zero wrap flush!).
    const declineCacheKey = `${from}:${msg.swap}:${powRes.hash}`;
    if (this._declinedTakeCache.has(declineCacheKey)) {
      return { ok: true, ignored: "duplicate_declined_take" };
    }

    // Case B: Validated PoW take -> serialize decision & synchronous `taken` flip under _withCycleLock!
    const decision = await this._withCycleLock(async () => {
      if (this._processedWrapSet.has(unwrapped.wrapId)) {
        return { kind: "duplicate" };
      }
      if (this._declinedTakeCache.has(declineCacheKey)) {
        return { kind: "duplicate_declined" };
      }
      if (Object.prototype.hasOwnProperty.call(this.state.activeSwaps, msg.swap)) {
        return { kind: "duplicate" };
      }
      const matched = this._findQuoteByOrderD(tb.order_d);
      if (!matched) {
        return { kind: "dropped", dropped: "foreign_order_d" };
      }

      const { quoteId, entry } = matched;

      // [M-4] Reject any take reusing a swapId from fundedSwapIds, buyCaps, or an existing session folder on disk!
      if (Object.prototype.hasOwnProperty.call(this.state.fundedSwapIds, msg.swap)) {
        return { kind: "decline", reason: "busy", quoteId };
      }
      if (this.buyCaps && typeof this.buyCaps.hasSwapId === "function" && this.buyCaps.hasSwapId(msg.swap)) {
        return { kind: "decline", reason: "cap_exceeded", quoteId };
      }
      try {
        const candidateDir = HV2.safeSessionDir(this.sessionsDir, msg.swap);
        if (fs.existsSync(candidateDir)) {
          return { kind: "decline", reason: "busy", quoteId };
        }
      } catch {
        return { kind: "decline", reason: "busy", quoteId };
      }

      if (this.state.halted) {
        return { kind: "decline", reason: "closed", quoteId };
      }
      if (this.recoveryPending) {
        return { kind: "decline", reason: "busy", quoteId };
      }
      // N-4: while a vault sync/tick read is failing the executor is blind to the chain: it takes no NEW swap.
      if (this.live && this.degraded) {
        return { kind: "decline", reason: "busy", quoteId };
      }
      if (entry.status !== "open" || entry.expires_at <= ts) {
        return { kind: "decline", reason: "closed", quoteId };
      }
      // [M-2] Reject takes past maxQuoteAgeS from the last verified quote snapshot.
      const refGeneratedAt =
        Number.isSafeInteger(entry.snapshot_generated_at) ? entry.snapshot_generated_at : this.lastQuoteGeneratedAt;
      if (refGeneratedAt !== null && ts - refGeneratedAt > this.maxQuoteAgeS) {
        return { kind: "decline", reason: "stale_price", quoteId };
      }
      if (this.preset === "miner-auto-sell" && (entry.side !== "sell-noid" || tb.side !== "sell-noid")) {
        return { kind: "decline", reason: "closed", quoteId };
      }
      if (this.remoteNoid && (entry.side !== "sell-noid" || tb.side !== "sell-noid")) {
        return { kind: "decline", reason: "closed", quoteId };
      }
      if (this._newWorkBlocks.size > 0) {
        return { kind: "decline", reason: "closed", quoteId };
      }

      const orderObj = {
        d: entry.d,
        pubkey: this.makerPub,
        side: entry.side,
        chain: entry.chain,
        network: entry.network,
        asset: entry.asset,
        noid_micro: entry.noid_micro,
        quote_units: entry.quote_units,
        ...(entry.min_noid_micro ? { min_noid_micro: entry.min_noid_micro } : {}),
        maker_noid: entry.maker_noid,
        maker_quote_addr: entry.maker_quote_addr,
        ...(entry.btc_pubkey ? { btc_pubkey: entry.btc_pubkey } : {}),
        ...(entry.btc_address ? { btc_address: entry.btc_address } : {}),
      };

      if (this.supportedChains && !this.supportedChains.has(entry.chain)) {
        return { kind: "decline", reason: "closed", quoteId };
      }

      const gate = HV2.validateProductionGate(orderObj, {
        allowProduction: this.allowProduction,
        pinnedPrograms: this.pinnedPrograms,
      });
      if (!gate.ok) {
        return { kind: "decline", reason: "closed", quoteId };
      }

      if (
        tb.chain !== entry.chain ||
        tb.network !== entry.network ||
        tb.asset !== entry.asset ||
        tb.side !== entry.side
      ) {
        return { kind: "decline", reason: "version", quoteId };
      }

      if (this.activeSwapCount() >= this.maxConcurrentSwaps) {
        return { kind: "decline", reason: "busy", quoteId };
      }

      const pf = HV2.checkPartialFill(orderObj, tb.fill_noid_micro, tb.quote_units, gate);
      if (!pf.ok) {
        return { kind: "decline", reason: "bad_amount", quoteId };
      }

      const capCheck = this.checkOutflowCaps(
        entry.side,
        entry.asset,
        pf.fillNoidMicro,
        pf.quoteUnits,
        ts,
        { includeInFlight: true },
      );
      if (!capCheck.ok) {
        return { kind: "decline", reason: "cap_exceeded", quoteId };
      }

      if (this.takerGuard) {
        const g = this.takerGuard.canAccept(from, ts);
        if (!g.ok) {
          return { kind: "decline", reason: g.reason, quoteId };
        }
      }

      if (entry.side === "buy-noid" && this.buyCaps) {
        const bc = this.buyCaps.check(pf.fillNoidMicro, ts);
        if (!bc.ok) {
          return { kind: "decline", reason: "cap_exceeded", quoteId };
        }
      }

      // [C-1] Mainnet buy-noid takes require buyCaps even if quote somehow existed from pre-restart state.
      if (entry.side === "buy-noid" && HV2.isProductionNetwork(entry.chain, entry.network) && !this.buyCaps) {
        return { kind: "decline", reason: "cap_exceeded", quoteId };
      }

      if (!this.live) {
        this._logDryRun("would_accept", {
          swap_id: msg.swap,
          quote_id: quoteId,
          order_d: entry.d,
          taker: from,
          side: entry.side,
          chain: entry.chain,
          asset: entry.asset,
          fill_noid_micro: pf.fillNoidMicro.toString(),
          locked_quote_units: pf.quoteUnits.toString(),
        });
        return { kind: "dry-run-accept", swapId: msg.swap };
      }

      // [H-10] Verify hot balance via checkBobReady BEFORE accepting a live buy-noid take!
      if (entry.side === "buy-noid" && typeof this.adapters.checkBobReady === "function") {
        let ready;
        try {
          ready = await this.adapters.checkBobReady({
            swap_id: msg.swap,
            side: entry.side,
            chain: entry.chain,
            network: entry.network,
            asset: entry.asset,
            maker_quote_addr: entry.maker_quote_addr,
            fill_noid_micro: pf.fillNoidMicro.toString(),
            locked_quote_units: pf.quoteUnits.toString(),
            order_snapshot: orderObj,
            swap_file_ready: false,
            preAccept: true,
          });
        } catch {
          return { kind: "decline", reason: "busy", quoteId };
        }
        if (!ready || ready.depositCovered === false) {
          return { kind: "decline", reason: "busy", quoteId };
        }
      }

      // [N-3] A sell-noid take is funded from the mm-vault shard: refuse it HERE if the shard cannot cover it, instead of
      // accepting a swap whose funding the vault will then refuse for ever.
      if (entry.side === "sell-noid" && this.vaultPath) {
        const fit = await this._vaultCoversTake(pf.fillNoidMicro);
        if (!fit.ok) {
          return { kind: "decline", reason: fit.reason, quoteId };
        }
      }

      // [N-10] Pin the Ethereum log-scan start for THIS swap now (live tip minus a safe lookback), so `eth_getLogs`
      // never grows from genesis. A failed read leaves it unset (the configured default, if any, applies).
      let ethFromBlock = null;
      if (isEvmChain(entry.chain) && typeof this.adapters.readEthTip === "function") {
        try {
          const ethTip = await this.adapters.readEthTip();
          if (Number.isSafeInteger(ethTip) && ethTip >= 0) {
            ethFromBlock = Math.max(0, ethTip - this.ethFromBlockLookback);
          }
        } catch (e) {
          if (this.listenerCount("error") > 0) {
            this.emit("error", new Error(`could not pin eth_from_block for a new swap: ${redactUrls(e && e.message ? e.message : "read failed")}`));
          }
        }
      }

      const hvCfg = this._buildHandoverCfgForOrder(orderObj);
      const hv = new HV2.HandoverV2(hvCfg);
      hv.fact("nothing_funded", true, ts);
      hv.start(ts);
      const out = hv.receive({ from, content: unwrapped.content, at: ts });
      const snap = hv.snapshot();

      if (snap.swapId !== msg.swap) {
        let reason = "declined";
        if (out.send.length > 0 && out.send[0].type === "decline") {
          const parsed = HV2.parseMessageV2(out.send[0].content);
          if (parsed.ok) reason = parsed.msg.body.reason;
        }
        return { kind: "hv-decline", out, reason, quoteId };
      }

      // [T_slack] the swap this take would create must leave the deadline slack (`swap-cli maker take-check` at the Parano1d tip).
      // A refusal, or a check that cannot be made, declines as closed: never a halt, never a breaker count.
      if (this.requireTakeSlack) {
        let slack = null;
        try {
          slack =
            typeof this.adapters.takeSlackCheck === "function"
              ? await this.adapters.takeSlackCheck({ swap: { chain: entry.chain, network: entry.network } })
              : null;
        } catch {
          slack = null;
        }
        if (!slack || slack.ok !== true) {
          const code = slack && typeof slack.code === "string" && /^[a-z_]{1,40}$/.test(slack.code) ? slack.code : "unchecked";
          this.emit("take-slack-refused", { swap_id: msg.swap, quote_id: quoteId, code });
          return { kind: "decline", reason: "closed", quoteId };
        }
      }

      // [E3] The Rust reservation ledger has the last word on exposure, concurrency and rolling outflow (and the remote caps).
      if (this.requireReservation) {
        if (typeof this.adapters.reserveSwap !== "function") return { kind: "decline", reason: "closed", quoteId };
        try {
          await this.adapters.reserveSwap({
            swap: {
              swap_id: msg.swap,
              side: entry.side,
              chain: entry.chain,
              network: entry.network,
              asset: entry.asset,
              fill_noid_micro: pf.fillNoidMicro.toString(),
              locked_quote_units: pf.quoteUnits.toString(),
            },
            // [P1-5] the gas the quote set aside (Rust gas fee floor) is tracked per swap in the reservation
            gasWei: typeof entry.gas_reserved_wei === "string" ? entry.gas_reserved_wei : null,
          });
        } catch (e) {
          this.emit("reservation-refused", { swap_id: msg.swap, quote_id: quoteId, reason: redactUrls(e && e.message ? e.message : "refused").slice(0, 300) });
          return { kind: "decline", reason: "busy", quoteId };
        }
      }

      // Only remember wrapId and persist state on ACCEPTED takes (zero fsyncSync on declined takes!).
      this._rememberWrapId(unwrapped.wrapId);

      // Synchronously flip quoteMap entry to `"taken"` and register activeSwap BEFORE any await!
      entry.status = "taken";

      const swapRecord = {
        swap_id: msg.swap,
        order_d: entry.d,
        quote_id: quoteId,
        side: entry.side,
        chain: entry.chain,
        network: entry.network,
        asset: entry.asset,
        fill_noid_micro: pf.fillNoidMicro.toString(),
        locked_quote_units: pf.quoteUnits.toString(),
        taker_pubkey: from,
        role: hv.role,
        phase: snap.phase,
        terminal_phase: null,
        handover_snapshot: snap,
        order_snapshot: orderObj,
        session_dir: null,
        swap_file: null,
        swap_file_ready: false,
        bundle_file: null,
        vault_path: this.vaultPath,
        hashlock: null,
        contract_root: null,
        funding_intent_recorded: false,
        funded_txid: null,
        funding_quarantined: false,
        funding_pending_reconciliation: false,
        counter_lock_recorded: false,
        counter_lock_txid: null,
        eth_from_block: ethFromBlock,
        reveal_tx_hash: null,
        reveal_reverted: false,
        counter_swept: false,
        counter_sweep_txid: null,
        board_stopped: false,
        board_released: false,
        unstarted_spends_revoked: false,
        handover_checked: false,
        created_at: ts,
        updated_at: ts,
        pre_restart: false,
        needs_operator_attention: false,
      };

      this.state.activeSwaps[msg.swap] = swapRecord;
      this._handovers.set(msg.swap, hv);
      this._persistState(ts);

      return { kind: "accepted", swapRecord, hv, out };
    });

    if (decision.kind === "duplicate") return { ok: true, ignored: "duplicate_wrap" };
    if (decision.kind === "duplicate_declined") return { ok: true, ignored: "duplicate_declined_take" };
    if (decision.kind === "dropped") return { ok: true, dropped: decision.dropped };
    if (decision.kind === "dry-run-accept") return { ok: true, dryRun: true, wouldAccept: decision.swapId };
    if (decision.kind === "decline") {
      this._rememberDeclinedTake(declineCacheKey);
      if (!this._canEmitDecline(decision.quoteId, ts)) {
        return { ok: true, declined: decision.reason, suppressed: true };
      }
      return this._emitStandaloneDecline(from, msg.swap, decision.reason, ts);
    }
    if (decision.kind === "hv-decline") {
      this._rememberDeclinedTake(declineCacheKey);
      if (!this._canEmitDecline(decision.quoteId, ts)) {
        return { ok: true, declined: decision.reason, suppressed: true };
      }
      await this._sendHandoverMessages(decision.out.send, ts);
      return { ok: true, declined: decision.reason };
    }

    // Drive accepted handover serialized under per-swap lock.
    return this._withSwapLock(msg.swap, async () => {
      await this.driveHandover(decision.swapRecord, decision.hv, decision.out, ts);
      return { ok: true, accepted: true, swap_id: msg.swap, phase: decision.swapRecord.phase };
    });
  }

  /**
   * N-3: can the mm-vault shard fund a sell-noid take of `fillMicro` right now? Reads the offline vault status (the file the
   * funding will use), subtracts what already-accepted, not-yet-funded swaps on the same vault will take, and keeps room for
   * the continuing-spend fee. Without a status adapter there is nothing to check.
   */
  async _vaultCoversTake(fillMicro) {
    if (typeof this.adapters.mmVaultStatus !== "function") return { ok: true };
    let st;
    try {
      st = await this._vaultCall("mmVaultStatus", { vaultPath: this.vaultPath });
    } catch {
      return { ok: false, reason: "busy" };
    }
    if (!isPlainObject(st)) return { ok: false, reason: "busy" };
    if (st.closed === true || st.in_recovery_phase === true) return { ok: false, reason: "closed" };
    let remaining;
    let balance;
    try {
      remaining = BigInt(st.remaining_budget_micronoid);
      balance = BigInt(st.balance_micronoid === undefined ? st.remaining_budget_micronoid : st.balance_micronoid);
    } catch {
      return { ok: false, reason: "busy" };
    }
    let reserved = 0n;
    for (const sw of Object.values(this.state.activeSwaps)) {
      if (
        sw &&
        sw.terminal_phase === null &&
        sw.side === "sell-noid" &&
        sw.vault_path === this.vaultPath &&
        !sw.funded_txid &&
        sw.operator_attention_parked !== true
      ) {
        reserved += BigInt(sw.fill_noid_micro);
      }
    }
    const need = BigInt(fillMicro) + this.vaultFeeAllowanceMicro;
    if (remaining < reserved + need || balance < reserved + need) {
      return { ok: false, reason: "cap_exceeded" };
    }
    if (st.max_sell_payout_micronoid !== undefined && st.busy_pending_tx !== true) {
      try {
        if (BigInt(st.max_sell_payout_micronoid) < BigInt(fillMicro)) return { ok: false, reason: "cap_exceeded" };
      } catch {
        return { ok: false, reason: "busy" };
      }
    }
    return { ok: true };
  }

  async _republishOfferTaken(quoteId, now) {
    const entry = this.state.quoteMap[quoteId];
    if (!entry || entry.status === "closed") return;
    if (!this.live) {
      this._logDryRun("would_mark_taken", { quote_id: quoteId, order_d: entry.d });
      return;
    }
    const createdAt = Math.max(now, (entry.last_created_at || entry.created_at) + 1);
    const expiresAt = Math.min(Math.max(entry.expires_at, createdAt + 600), createdAt + ob.MAX_EXPIRY_S);
    const takenEv = await ob.buildOrderEventAsync(
      {
        secret: this._secretBuf,
        d: entry.d,
        side: entry.side,
        chain: entry.chain,
        network: entry.network,
        asset: entry.asset,
        contract_version: entry.contract_version,
        status: "taken",
        now: createdAt,
        expiresAt,
        powBits: this.powBits,
      },
      this.policyOpts,
    );
    if (this.relay && typeof this.relay.publish === "function") {
      const pubRes = await this.relay.publish(takenEv);
      if (pubRes && typeof pubRes.accepted === "number" && pubRes.accepted <= 0) {
        throw new Error(`no relay accepted taken status for ${quoteId}`);
      }
    }
    entry.status = "taken";
    entry.last_created_at = createdAt;
    entry.event_ids = [...entry.event_ids.filter((id) => id !== takenEv.id), takenEv.id].slice(-MAX_QUOTE_EVENT_IDS);
    this._persistState(now);
  }

  async driveHandover(swap, hv, out, now) {
    if (!this.live) {
      this._logDryRun("would_drive_handover", {
        swap_id: swap.swap_id,
        send: (out.send || []).map((m) => m.type),
        actions: (out.actions || []).map((a) => a.action),
      });
      return;
    }

    swap.handover_snapshot = hv.snapshot();
    swap.phase = hv.phase;
    swap.updated_at = now;
    this._persistState(now);

    if (out.send && out.send.length > 0) {
      await this._sendHandoverMessages(out.send, now);
    }

    for (const item of out.actions || []) {
      const { action, args } = item;

      if (action === "start_run_folder") {
        const dir = args.session_dir || HV2.safeSessionDir(this.sessionsDir, swap.swap_id);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        swap.session_dir = dir;
        swap.swap_file = swap.swap_file || path.join(dir, `${swap.swap_id}.swap.json`);
        swap.bundle_file = swap.bundle_file || path.join(dir, `${swap.swap_id}.bundle.json`);
        this._persistState(now);
      } else if (action === "republish_offer_taken") {
        try {
          await this._republishOfferTaken(swap.quote_id, now);
        } catch (e) {
          await this._recordErrorAndCheckBreaker("quotes", e ? e.message : "republish_offer_taken failed", now);
        }
      } else if (action === "wallet_setup") {
        if (typeof this.adapters.walletSetup !== "function") continue;
        const helperName = args.role === "bob" ? "wallet_setup_bob" : "wallet_setup_alice";
        let res;
        try {
          res = await this.adapters.walletSetup(args, swap);
        } catch (e) {
          res = { failed: true, error: e ? e.message : "wallet_setup failed" };
        }
        const nextOut = hv.helperResult(helperName, res, now);
        await this.driveHandover(swap, hv, nextOut, now);
      } else if (action === "sign_message") {
        if (typeof this.adapters.signMessage !== "function") continue;
        let res;
        try {
          const sigOut = await this.adapters.signMessage(args, swap);
          const signature = typeof sigOut === "string" ? sigOut : sigOut && sigOut.signature;
          res = { purpose: args.purpose, signature };
        } catch (e) {
          res = { failed: true, error: e ? e.message : "sign_message failed" };
        }
        const nextOut = hv.helperResult("sign_message", res, now);
        await this.driveHandover(swap, hv, nextOut, now);
      } else if (action === "prepare_alice") {
        if (typeof this.adapters.prepareAlice !== "function") continue;
        let res;
        try {
          res = await this.adapters.prepareAlice(args, swap);
        } catch (e) {
          res = { failed: true, error: e ? e.message : "prepare_alice failed" };
        }
        if (res && !res.failed) {
          if (res.swap_file) swap.swap_file = res.swap_file;
          if (res.bundle_file) swap.bundle_file = res.bundle_file;
          if (typeof res.bundle_text === "string" && swap.bundle_file) {
            writeFileAtomic0600(swap.bundle_file, res.bundle_text, { exclusive: false });
          }
          const hl = res.hashlock ? normalizeHashlock(res.hashlock) : extractHashlockFromBundleText(res.bundle_text);
          if (hl) swap.hashlock = hl;
          const cr = res.contract_root || extractContractRootFromBundleText(res.bundle_text);
          if (cr) swap.contract_root = cr;
          // [C-4] Mark swap_file_ready ONLY after prepare_alice succeeds and writes swap_file.
          if (typeof swap.swap_file === "string" && swap.swap_file.length > 0) {
            swap.swap_file_ready = true;
          }
          this._persistState(now);
        }
        const nextOut = hv.helperResult("prepare_alice", res, now);
        await this.driveHandover(swap, hv, nextOut, now);
      } else if (action === "write_bundle_file") {
        const target =
          swap.bundle_file || (swap.session_dir ? path.join(swap.session_dir, `${swap.swap_id}.bundle.json`) : null);
        if (target && typeof args.text === "string") {
          writeFileAtomic0600(target, args.text, { exclusive: args.once === true });
          swap.bundle_file = target;
        }
        const hl = extractHashlockFromBundleText(args.text);
        if (hl) swap.hashlock = hl;
        const cr = extractContractRootFromBundleText(args.text);
        if (cr) swap.contract_root = cr;
        this._persistState(now);
      } else if (action === "read_tip") {
        if (typeof this.adapters.readTip !== "function") continue;
        try {
          const tip = await this.adapters.readTip(swap);
          const nextOut = hv.fact("tip", tip, now);
          await this.driveHandover(swap, hv, nextOut, now);
        } catch (e) {
          // a read: a node that is down or lags is a wait (the hand-over asks again), never a settlement fault
          if (isTransientReadError(e)) this._noteDegraded("settlement_read", e, now, swap.chain);
          else await this._recordErrorAndCheckBreaker("settlement", e ? e.message : "read_tip failed", now);
        }
      } else if (action === "join_bob") {
        if (typeof this.adapters.joinBob !== "function") continue;
        let res;
        try {
          res = await this.adapters.joinBob(args, swap);
        } catch (e) {
          res = { failed: true, exit_code: 1, error: e ? e.message : "join_bob failed" };
        }
        if (res && !res.failed) {
          if (res.swap_file) swap.swap_file = res.swap_file;
          // [C-4] Mark swap_file_ready ONLY after join_bob succeeds and writes swap_file.
          if (typeof swap.swap_file === "string" && swap.swap_file.length > 0) {
            swap.swap_file_ready = true;
          }
          this._persistState(now);
        }
        const nextOut = hv.helperResult("join_bob", res, now);
        await this.driveHandover(swap, hv, nextOut, now);

        if (hv.phase === "await_ready" && typeof this.adapters.checkBobReady === "function") {
          try {
            const ready = await this.adapters.checkBobReady(swap);
            if (ready && ready.depositCovered) {
              const o1 = hv.fact("bob_deposit_covered", true, now);
              await this.driveHandover(swap, hv, o1, now);
            }
            if (ready && ready.approvalInForce) {
              const o2 = hv.fact("bob_approval_in_force", true, now);
              await this.driveHandover(swap, hv, o2, now);
            }
          } catch (e) {
            if (isTransientReadError(e)) this._noteDegraded("settlement_read", e, now, swap.chain);
            else await this._recordErrorAndCheckBreaker("settlement", e ? e.message : "checkBobReady failed", now);
          }
        }
      } else if (action === "record_handover_check") {
        if (swap.role === "alice" && swap.handover_checked !== true) {
          swap.handover_checked = true;
          this._persistState(now);
        }
        if (swap.role === "alice" && !swap.funding_quarantined) {
          const hashlock = this._resolveSwapHashlock(swap, hv, null);
          try {
            // N-3: precheck -> fund -> commit tombstones only once the vault confirms a persisted pending_tx.
            await this._executeFreshFunding(swap, hv, hashlock, now);
          } catch (e) {
            // Fail closed exactly as before: a refused reservation (DOUBLE_FUND_BLOCKED, MISSING_HASHLOCK, caps) propagates.
            if (e instanceof ExecutorStateError) throw e;
            // F5: fund-htlc refused on a lagging node: nothing was sent; the settlement tick funds it once a fresh block lands
            if (isNodeLagError(e)) this._noteDegraded("funding", e, now, swap.chain);
            else await this._recordErrorAndCheckBreaker("settlement", e ? e.message : "fundHtlc failed", now);
          }
        }
      } else if (action === "board_stop") {
        swap.board_stopped = true;
        // Amendment F: only mark terminal if strictly nothing was ever funded! Once the handover reached "checked", or a funding
        // attempt is under way (the durable marker, N-3), a late cancel can never abort the swap.
        if (
          hv.stopped &&
          hv.stopped.nothingFunded === true &&
          !hv.snapshot().checkedReached &&
          !swap.funding_intent_recorded &&
          !swap.counter_lock_recorded &&
          !swap.funding_attempt_kind
        ) {
          swap.terminal_phase = "aborted";
          this._releaseReservationBestEffort(swap, "aborted");
          swap.pre_restart = false;
          swap.handover_snapshot = null;
          swap.order_snapshot = null;
          // [M-7] drop the finished HandoverV2 machine so it is not leaked for the life of the process.
          this._handovers.delete(swap.swap_id);
          // [M-3] close the quote entry so `_pruneState` can reclaim it.
          if (swap.quote_id && this.state.quoteMap[swap.quote_id] && this.state.quoteMap[swap.quote_id].status !== "closed") {
            this.state.quoteMap[swap.quote_id].status = "closed";
          }
          this.recoveryPending = this.hasActivePreRestartSwaps();
        }
        this._persistState(now);
      } else if (action === "revoke_unstarted_spends") {
        swap.unstarted_spends_revoked = true;
        this._persistState(now);
      } else if (action === "release_board") {
        swap.board_released = true;
        this._persistState(now);
      }
    }

    if (swap.terminal_phase === null) {
      swap.handover_snapshot = hv.snapshot();
      swap.phase = hv.phase;
    }
    swap.updated_at = now;
    this._persistState(now);
  }

  // ------------------------------------------------------------------ Active-Swap Settlement Ticking

  async _isVaultShardBusy(vaultPath) {
    if (!vaultPath) return { busy: false };
    for (const activeId of this._inFlightFunding) {
      const s = this.state && this.state.activeSwaps[activeId];
      if (s && s.vault_path === vaultPath) {
        return { busy: true, reason: "in_flight_same_vault" };
      }
    }
    if (typeof this.adapters.mmVaultStatus === "function") {
      const st = await this._vaultCall("mmVaultStatus", { vaultPath });
      this._lastVaultStatus = st;
      if (st && (st.busy_pending_tx === true || st.closed === true)) {
        return { busy: true, reason: st.closed ? "vault_closed" : "vault_busy_pending_tx", status: st };
      }
    }
    return { busy: false };
  }

  /**
   * N-3: one FRESH funding attempt, shared by the handover-check path and the settlement tick. Validates everything the old
   * `reserveFundingOnce` validated but writes nothing; the tombstones and the outflow cap are burnt only when the vault
   * confirms a persisted `pending_tx` (see `_applyFreshFundHtlcResult`). A clean refusal releases everything and backs off.
   */
  /**
   * True while the maker's Alice swap has not had Bob's valid `checked`: its settlement tick and a fresh funding wait. swap-cli's tick
   * (`--apply`) answers fund_noid, and records that intent, as soon as Alice's swap file exists, i.e. right after the bundle went out;
   * acting on it would let anyone lock the vault's NOID until the refund height by taking an offer and walking away after the bundle.
   * The record is `handover_checked` (false from the take, true at record_handover_check), else the hand-over's `checkedReached` (the
   * live machine, else its persisted snapshot). A swap made by a take whose snapshot is gone stays gated (fail closed); only a record
   * with neither the flag nor a snapshot (made outside handleGiftwrap: test seeds) is not gated.
   * v0.8.0 audit P2-3: a swap whose funding already went out or was attempted (an intent recorded, a funding txid, an attempt kind, a
   * counter lock) is never gated: that is past what the gate guards, and only its tick claims or refunds it. A build from before the gate
   * (53e4ff9) could fund with no `handover_checked` and a snapshot short of `checked`: gated, it would never be ticked again.
   */
  _awaitingHandoverCheck(swap, hv) {
    if (!swap || swap.role !== "alice" || swap.handover_checked === true) return false;
    if (swap.funding_intent_recorded || swap.funded_txid || swap.funding_attempt_kind || swap.counter_lock_recorded) return false;
    const live = hv || this._handovers.get(swap.swap_id) || null;
    const snap = live ? live.snapshot() : swap.handover_snapshot;
    if (snap && snap.checkedReached === true) return false;
    return swap.handover_checked === false || !!snap;
  }

  async _executeFreshFunding(swap, hv, hashlock, now) {
    // Clean-refusal back-off: a funding the vault refused before persisting anything is retried later, not every tick.
    if (Number.isSafeInteger(swap.funding_retry_after) && now < swap.funding_retry_after) {
      return { dispatched: "fund_noid_backoff", txid: null };
    }
    // A marker left by a crashed/unknown earlier attempt: ADOPT first, never send fresh over a funding that may be out.
    if (swap.funding_attempt_kind === "fund_htlc" && !this._inFlightFunding.has(swap.swap_id)) {
      this._inFlightFunding.add(swap.swap_id);
      let adopted;
      try {
        adopted = await this._adoptPersistedFunding(swap, hv, hashlock, now);
      } finally {
        this._inFlightFunding.delete(swap.swap_id);
      }
      if (adopted.adopted) return { dispatched: "fund_noid", txid: adopted.txid || null, status: adopted.status };
      if (!adopted.known) return { dispatched: "fund_noid_unreconciled", txid: null };
      this._endFundingAttempt(swap, now); // the vault provably holds nothing of this swap: a fresh attempt is allowed
    }
    // A fresh funding waits for Bob's signed `checked` (second line behind the tick gate; see _awaitingHandoverCheck).
    if (this._awaitingHandoverCheck(swap, hv)) return { dispatched: "awaiting_handover_check", txid: null };
    // [C-5] Check mm-vault shard busy_pending_tx BEFORE funding.
    const shardBusy = await this._isVaultShardBusy(swap.vault_path);
    if (shardBusy.busy) {
      return { dispatched: `deferred_${shardBusy.reason}`, txid: null };
    }
    this._precheckFunding(swap.swap_id, hashlock, "fund_htlc", now);
    if (typeof this.adapters.fundHtlc !== "function") return { dispatched: "fund_noid" };
    // [H-2] Amendment F is conservative and one-way: from here on a late `cancel` cannot abort this swap.
    this._markNothingFundedFalse(swap.swap_id, now);
    this._beginFundingAttempt(swap, "fund_htlc", now);
    this._inFlightFunding.add(swap.swap_id);
    try {
      let res;
      try {
        res = await this._vaultCall("fundHtlc", {
          swap,
          vaultPath: swap.vault_path,
          bundleFile: swap.bundle_file,
          sessionDir: swap.session_dir,
          hashlock,
          retryPending: false,
          live: this.live,
        });
      } catch (err) {
        // The CLI exited non-zero. It may have failed before OR after it persisted the transaction: ask the vault.
        const adopted = await this._adoptPersistedFunding(swap, hv, hashlock, now);
        if (adopted.adopted) {
          return { dispatched: "fund_noid", txid: adopted.txid, status: adopted.status };
        }
        if (adopted.known) {
          const refused = this._recordFundingRefusal(swap, err && err.message ? err.message : "fund-htlc failed", now);
          return { dispatched: "fund_noid_refused", txid: null, status: "refused_before_persist", ...refused };
        }
        throw err;
      }
      const applied = await this._applyFreshFundHtlcResult(swap, hv, hashlock, res, now);
      if (applied.status === "refused_before_persist" || applied.status === "not_sent") {
        const refused = this._recordFundingRefusal(swap, applied.reason || applied.status, now);
        return { dispatched: "fund_noid_refused", txid: null, status: applied.status, ...refused };
      }
      return { dispatched: "fund_noid", txid: applied.txid, status: applied.status };
    } finally {
      this._inFlightFunding.delete(swap.swap_id);
    }
  }

  /**
   * N-3: after a failed/unknown fresh fund-htlc, ask the vault with `--retry-pending` whether a transaction of THIS swap was
   * persisted. `{adopted:true}`: it was (tombstone committed, txid recorded). `{known:true}`: provably nothing persisted.
   * `{known:false}`: the question itself failed, the truth is unknown (the caller keeps the original error).
   */
  async _adoptPersistedFunding(swap, hv, hashlock, now) {
    if (typeof this.adapters.fundHtlc !== "function") return { adopted: false, known: false };
    let retryRes;
    try {
      retryRes = await this._vaultCall("fundHtlc", {
        swap,
        vaultPath: swap.vault_path,
        bundleFile: swap.bundle_file,
        sessionDir: swap.session_dir,
        hashlock,
        retryPending: true,
        live: this.live,
      });
    } catch {
      return { adopted: false, known: false };
    }
    // A refusal says NOTHING about whether a pending transaction exists on disk: the truth stays unknown.
    if (retryRes && retryRes.status === "refused_before_persist") return { adopted: false, known: false };
    const noPending =
      retryRes && (retryRes.status === "no_pending_tx" || retryRes.pending === false || retryRes.no_pending_tx === true);
    if (noPending) return { adopted: false, known: true };
    const applied = await this._applyRetryPendingResult(swap, hv, hashlock, retryRes, now);
    if (applied.ok) return { adopted: true, known: true, txid: applied.txid, status: applied.status };
    if (applied.reason === "maybe_sent") return { adopted: true, known: true, txid: null, status: "maybe_sent" };
    // A pending transaction exists but is not (provably) this swap's: leave everything as it is.
    return { adopted: false, known: false };
  }

  /** N-3: count a clean pre-persist refusal, back off, and park the swap when the vault keeps refusing it. */
  _recordFundingRefusal(swap, reason, now) {
    const count = (Number.isSafeInteger(swap.funding_refusal_count) ? swap.funding_refusal_count : 0) + 1;
    swap.funding_refusal_count = count;
    swap.funding_last_refusal = ob.sanitizeDisplayText(redactUrls(String(reason || "refused")), 380);
    swap.funding_retry_after = now + this.fundingRefusalRetryBaseS * Math.min(count, 20);
    swap.funding_attempt_kind = null;
    swap.funding_attempt_at = null;
    swap.updated_at = now;
    this._persistState(now);
    this.emit("funding-refused", { swap_id: swap.swap_id, count, reason: swap.funding_last_refusal });
    if (count >= this.fundingRefusalMax) {
      this._flagOperatorAttention(swap, "FUNDING_REFUSED", `the vault refused this funding ${count} times: ${swap.funding_last_refusal}`, now);
    }
    return { refusals: count, retry_after: swap.funding_retry_after };
  }

  /**
   * Interpret a FRESH `fund-htlc` answer. The tombstones and the outflow cap are burnt here, and only here, once the vault
   * confirms a persisted `pending_tx` (a sent or possibly-sent transaction): N-3. A clean refusal changes nothing.
   *
   * Outcomes: `refused_before_persist` | `dry_run` | `not_sent` | `maybe_sent` | `sent` | `unconfirmed` | `unknown`.
   */
  async _applyFreshFundHtlcResult(swap, hv, hashlock, fundRes, now) {
    const status = fundRes && typeof fundRes.status === "string" ? fundRes.status : null;
    const verdict =
      fundRes && isPlainObject(fundRes.submit) && typeof fundRes.submit.verdict === "string"
        ? fundRes.submit.verdict
        : null;
    const txid = fundRes && (fundRes.txid || fundRes.tx_id || fundRes.txHash);

    // [N-3] The CLI refused strictly before anything was persisted: nothing to book, nothing to burn.
    if (status === "refused_before_persist") {
      return {
        txid: null,
        status: "refused_before_persist",
        reason: ob.sanitizeDisplayText(redactUrls(String(fundRes.refused_reason || "refused")), 300),
      };
    }
    // [N-7] A dry run is never a funding, whatever else the object says.
    if (fundRes && (fundRes.dry_run === true || status === "dry_run")) {
      return { txid: null, status: "dry_run" };
    }
    // [C-5] On `maybe_sent`, NEVER record funded_txid or emit funding_sent: the vault holds a persisted pending_tx, so burn the
    // tombstone (a second funding must never go out) and defer to sync + retryPending.
    if (verdict === "maybe_sent") {
      this._commitFunding(swap.swap_id, hashlock, "fund_htlc", now, { txid: null });
      swap.funding_pending_reconciliation = true;
      swap.updated_at = now;
      this._persistState(now);
      return { txid: null, status: "maybe_sent" };
    }
    if (verdict === "not_sent" || (fundRes && (fundRes.ok === false || status === "rolled_back_not_sent"))) {
      // The CLI rolled `pending_tx` back (a typed NotSent on every endpoint): nothing left this machine.
      return { txid: null, status: verdict || status || "not_sent" };
    }
    if (typeof txid === "string" && txid.length > 0 && (verdict === "sent" || (verdict === null && !this._strictFundResults()))) {
      this._commitFunding(swap.swap_id, hashlock, "fund_htlc", now, { txid });
      this._recordFundingTxid(swap.swap_id, hashlock, "fund_htlc", txid, now);
      swap.funding_pending_reconciliation = false;
      if (hv) {
        const fOut = hv.fact("funding_sent", { txid }, now);
        await this.driveHandover(swap, hv, fOut, now);
      }
      return { txid, status: "sent" };
    }
    // [N-7] Real CLI mode: an answer with a txid but no submit verdict was not produced by a send. Never record it.
    if (typeof txid === "string" && txid.length > 0 && verdict === null) {
      return { txid: null, status: "unconfirmed" };
    }
    return { txid: null, status: "unknown" };
  }

  /** N-7: real CLI adapters must answer a send with `submit.verdict`; test doubles may stay lenient. */
  _strictFundResults() {
    return Boolean(this.adapters && this.adapters.realCli === true);
  }

  async _applyRetryPendingResult(swap, hv, hashlock, retryRes, now) {
    if (!retryRes || typeof retryRes !== "object") {
      return { ok: false, reason: "empty_response" };
    }
    // [N-7] A dry-run answer (or a refusal) is never a funding.
    if (retryRes.dry_run === true || retryRes.status === "dry_run") {
      return { ok: false, reason: "dry_run" };
    }
    if (retryRes.status === "refused_before_persist") {
      return { ok: false, reason: "refused_before_persist" };
    }
    // Wave 1 contract: status === "no_pending_tx" (pending: false)
    if (retryRes.status === "no_pending_tx" || retryRes.pending === false || retryRes.no_pending_tx === true) {
      swap.funding_pending_reconciliation = false;
      swap.updated_at = now;
      this._persistState(now);
      return { ok: false, reason: "no_pending_tx" };
    }
    // Wave 1 contract: status === "awaiting_finality" (already confirmed on-chain, never rebroadcasts)
    if (retryRes.status === "awaiting_finality") {
      const attr = this._verifyRetryPendingAttribution(swap, retryRes);
      if (!attr.ok) return { ok: false, reason: attr.reason };
      this._commitFunding(swap.swap_id, hashlock, "fund_htlc", now, { txid: attr.txid });
      this._recordFundingTxid(swap.swap_id, hashlock, "fund_htlc", attr.txid, now);
      swap.funding_pending_reconciliation = false;
      if (hv) {
        const fOut = hv.fact("funding_sent", { txid: attr.txid }, now);
        await this.driveHandover(swap, hv, fOut, now);
      }
      return { ok: true, txid: attr.txid, status: "awaiting_finality" };
    }
    const verdict =
      isPlainObject(retryRes.submit) && typeof retryRes.submit.verdict === "string"
        ? retryRes.submit.verdict
        : null;
    if (verdict === "maybe_sent") {
      swap.funding_pending_reconciliation = true;
      swap.updated_at = now;
      this._persistState(now);
      return { ok: false, reason: "maybe_sent" };
    }
    if (verdict === "not_sent") {
      return { ok: false, reason: "not_sent" };
    }
    // Real CLI mode: a resend must say how the nodes answered; an answer with no verdict was not produced by a send.
    if (verdict === null && this._strictFundResults()) {
      return { ok: false, reason: "no_submit_verdict" };
    }
    const attr = this._verifyRetryPendingAttribution(swap, retryRes);
    if (!attr.ok) return { ok: false, reason: attr.reason };
    this._commitFunding(swap.swap_id, hashlock, "fund_htlc", now, { txid: attr.txid });
    this._recordFundingTxid(swap.swap_id, hashlock, "fund_htlc", attr.txid, now);
    swap.funding_pending_reconciliation = false;
    if (hv) {
      const fOut = hv.fact("funding_sent", { txid: attr.txid }, now);
      await this.driveHandover(swap, hv, fOut, now);
    }
    return { ok: true, txid: attr.txid, status: "submitted" };
  }

  /** [P1-5] Counts one incoming wrap against the per-minute budget; false when over it. */
  _takeWrapBudget(ts) {
    const w = this._wrapWindow;
    if (!Number.isSafeInteger(ts) || ts - w.start >= 60 || ts < w.start) {
      w.start = Number.isSafeInteger(ts) ? ts : 0;
      w.count = 0;
    }
    w.count += 1;
    return w.count <= this.maxWrapsPerMinute;
  }

  /** [P1-5] Why live quoting cannot publish through the relay pool now, or null. */
  _relayProblem() {
    if (!this.live || !this.relay) return null;
    const configured = this.relay.relays instanceof Map ? this.relay.relays.size : null;
    if (configured !== null && configured < MIN_LIVE_RELAYS) return "relays_too_few";
    if (typeof this.relay.openCount === "function" && this.relay.openCount() === 0) return "relays_unreachable";
    return null;
  }

  /** [P1] Pause new work for `reason` (idempotent). Open quotes are withdrawn at once; active swaps keep running. */
  async pauseNewWork(reason, at) {
    if (typeof reason !== "string" || !/^[a-z0-9_-]{1,40}$/.test(reason)) throw new ExecutorStateError("INVALID_ARGS", "pause reason invalid");
    const fresh = !this._newWorkBlocks.has(reason);
    this._newWorkBlocks.add(reason);
    let withdrawn = [];
    if (fresh && this.started && this.state) {
      withdrawn = await this._withCycleLock(() => this._withdrawAllQuotesUnlocked(this.now(at), "paused"));
    }
    this.emit("new-work", { paused: true, reasons: [...this._newWorkBlocks].sort() });
    return { paused: [...this._newWorkBlocks].sort(), withdrawn };
  }

  /** [P1] Lift one pause reason. Quoting resumes at the next snapshot only when no reason is left. */
  resumeNewWork(reason) {
    this._newWorkBlocks.delete(reason);
    this.emit("new-work", { paused: this._newWorkBlocks.size > 0, reasons: [...this._newWorkBlocks].sort() });
    return { paused: [...this._newWorkBlocks].sort() };
  }

  newWorkPausedReasons() {
    return [...this._newWorkBlocks].sort();
  }

  /** [E3] Close a swap's reservation (best effort: _reconcileReservations retries anything left open). */
  _releaseReservationBestEffort(swap, terminalPhase) {
    if (!this.requireReservation || typeof this.adapters.releaseSwap !== "function" || !swap || !swap.swap_id) return;
    const outcome = reservationOutcome(terminalPhase);
    const gasWeiSpent = typeof swap.gas_wei_spent === "string" ? swap.gas_wei_spent : null;
    Promise.resolve()
      .then(() => this.adapters.releaseSwap({ swap, outcome, gasWeiSpent }))
      .catch((e) => this.emit("reservation-release-error", { swap_id: swap.swap_id, reason: redactUrls(e && e.message ? e.message : "release failed").slice(0, 300) }));
  }

  /**
   * v0.8.0 P1-5: adds what one of this swap's Ethereum transactions paid for gas (`gasCostWei` in an eth/scripts/live.js result) to
   * `swap.gas_wei_spent`. A result without a known cost adds nothing.
   */
  _addGasSpent(swap, res) {
    if (!swap || !res || typeof res !== "object") return;
    const c = res.gasCostWei;
    if (typeof c !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(c)) return;
    const prev = typeof swap.gas_wei_spent === "string" ? BigInt(swap.gas_wei_spent) : 0n;
    const sum = prev + BigInt(c);
    if (sum.toString().length <= 39) swap.gas_wei_spent = sum.toString();
  }

  /**
   * [E3] Every open reservation whose swap is finished (or no longer known) is released. A swap the state no longer holds is released as
   * "settled": its NOID still counts as outflow in the rolling window (the conservative choice).
   */
  async reconcileReservations() {
    if (!this.requireReservation || typeof this.adapters.ledgerStatus !== "function" || typeof this.adapters.releaseSwap !== "function") return { released: [] };
    const st = await this.adapters.ledgerStatus();
    const released = [];
    for (const r of Array.isArray(st && st.reservations) ? st.reservations : []) {
      if (!r || r.status !== "open" || typeof r.id !== "string") continue;
      const swap = this.state.activeSwaps[r.id];
      if (swap && swap.terminal_phase === null) continue;
      const outcome = swap ? reservationOutcome(swap.terminal_phase) : "settled";
      const gasWeiSpent = swap && typeof swap.gas_wei_spent === "string" ? swap.gas_wei_spent : null;
      await this.adapters.releaseSwap({ swap: { swap_id: r.id }, outcome, gasWeiSpent });
      released.push({ id: r.id, outcome });
    }
    return { released };
  }

  async _finalizeSwapTerminal(swap, terminalPhase, now) {
    swap.terminal_phase = terminalPhase;
    // the reservation is released once this swap's own transactions are done (the sweep below included), so the gas it reports is whole;
    // a throw on the way releases it all the same (and reconcileReservations() releases anything still open at the next start)
    try {
      await this._finalizeSwapTerminalSteps(swap, terminalPhase, now);
    } finally {
      this._releaseReservationBestEffort(swap, terminalPhase);
    }
  }

  async _finalizeSwapTerminalSteps(swap, terminalPhase, now) {
    swap.phase = terminalPhase;
    swap.pre_restart = false;
    swap.funding_pending_reconciliation = false;
    swap.needs_operator_attention = false;
    swap.operator_attention_parked = false;
    swap.updated_at = now;

    // [M-3] Transition quoteMap entry to "closed" on swap terminal so _pruneState reclaims it.
    if (swap.quote_id && this.state.quoteMap[swap.quote_id] && this.state.quoteMap[swap.quote_id].status !== "closed") {
      this.state.quoteMap[swap.quote_id].status = "closed";
    }

    const hv = this._handovers.get(swap.swap_id);
    if (hv && !hv.snapshot().finished && this.live) {
      const out = hv.finish(terminalPhase, now);
      await this.driveHandover(swap, hv, out, now);
    }

    // [M-8] Optional automated ETH ERC-20-before-ETH sweep after swap reaches terminal phase.
    if (
      this.live &&
      this.autoSweepEth &&
      isEvmChain(swap.chain) &&
      swap.swap_file_ready &&
      !swap.counter_swept &&
      typeof this.adapters.sweepCounter === "function"
    ) {
      try {
        const sweepRes = await this.enqueueEthTx(() => this.adapters.sweepCounter(swap));
        this._addGasSpent(swap, sweepRes);
        swap.counter_swept = true;
        const sweepTx = sweepRes && (sweepRes.txHash || sweepRes.ethTxHash || sweepRes.tokenTxHash || null);
        if (typeof sweepTx === "string" && sweepTx.length > 0) swap.counter_sweep_txid = sweepTx;
      } catch (e) {
        if (this.listenerCount("error") > 0) this.emit("error", e);
      }
    }

    // Strip heavy snapshots once terminal (compaction under 4 MiB cap).
    swap.handover_snapshot = null;
    swap.order_snapshot = null;
    this._handovers.delete(swap.swap_id);

    if (this.takerGuard) {
      this.takerGuard.completeSwap(swap.taker_pubkey, swap.swap_id);
    }
    if (
      swap.side === "buy-noid" &&
      this.buyCaps &&
      !swap.funding_intent_recorded &&
      !swap.counter_lock_recorded
    ) {
      this.buyCaps.release(swap.swap_id);
    }

    this.recoveryPending = this.hasActivePreRestartSwaps();
    this._persistState(now);
    this.emit("swap-terminal", { swap_id: swap.swap_id, terminal_phase: terminalPhase });
  }

  /**
   * Verify that a `retryPending` vault response belongs to `swap` when sharing a vault across
   * multiple swaps (checks `payout_recipient` against `swap.contract_root` and `payout_micronoid`
   * against `swap.fill_noid_micro`, and handles empty/no-pending responses cleanly).
   */
  _verifyRetryPendingAttribution(swap, retryRes) {
    if (!retryRes || typeof retryRes !== "object") return { ok: false, reason: "empty_response" };
    if (retryRes.pending === false || retryRes.no_pending_tx === true) {
      return { ok: false, reason: "no_pending_tx" };
    }
    const txid = retryRes.txid || retryRes.tx_id || retryRes.txHash;
    if (typeof txid !== "string" || txid.length === 0) {
      return { ok: false, reason: "missing_txid" };
    }
    if (
      typeof retryRes.payout_recipient === "string" &&
      retryRes.payout_recipient.length > 0 &&
      typeof swap.contract_root === "string" &&
      swap.contract_root.length > 0 &&
      retryRes.payout_recipient !== swap.contract_root
    ) {
      return { ok: false, reason: "payout_recipient_mismatch" };
    }
    if (retryRes.payout_micronoid !== undefined && retryRes.payout_micronoid !== null) {
      try {
        if (BigInt(retryRes.payout_micronoid) !== BigInt(swap.fill_noid_micro)) {
          return { ok: false, reason: "payout_amount_mismatch" };
        }
      } catch {
        return { ok: false, reason: "invalid_payout_amount" };
      }
    }
    return { ok: true, txid };
  }

  async _dispatchSettlementAction(swap, tickRes, now, dispatchOpts = {}) {
    const redispatch = dispatchOpts.redispatch === true;
    const action = normalizeActionName(tickRes && tickRes.action);
    const hv = this._handovers.get(swap.swap_id) || null;
    const hashlock = this._resolveSwapHashlock(swap, hv, tickRes);

    if (action === "wait" || action === "none") return { dispatched: null };

    if (action === "fund_noid") {
      if (!this.live) {
        this._logDryRun("would_fund_htlc", { swap_id: swap.swap_id, hashlock });
        return { dispatched: "would_fund_htlc" };
      }
      if (swap.funding_quarantined) {
        return { dispatched: "funding_quarantined" };
      }
      if (this._inFlightFunding.has(swap.swap_id)) {
        return { dispatched: "fund_noid_in_flight" };
      }
      if (swap.funding_intent_recorded) {
        if (!swap.funded_txid && typeof this.adapters.fundHtlc === "function") {
          this._inFlightFunding.add(swap.swap_id);
          try {
            const retryRes = await this._vaultCall("fundHtlc", {
              swap,
              vaultPath: swap.vault_path,
              bundleFile: swap.bundle_file,
              sessionDir: swap.session_dir,
              hashlock,
              retryPending: true,
              live: this.live,
            });
            const applied = await this._applyRetryPendingResult(swap, hv, hashlock, retryRes, now);
            if (applied.ok) {
              return { dispatched: "fund_noid_retry_pending", txid: applied.txid, status: applied.status };
            }
            return { dispatched: `fund_noid_retry_skipped:${applied.reason}`, txid: null };
          } finally {
            this._inFlightFunding.delete(swap.swap_id);
          }
        }
        return { dispatched: "fund_noid_already_recorded" };
      }
      return this._executeFreshFunding(swap, hv, hashlock, now);
    }

    if (action === "lock_eth" || action === "lock_sol" || action === "lock_btc") {
      if (!this.live) {
        this._logDryRun("would_lock_counter", { swap_id: swap.swap_id, chain: swap.chain, hashlock });
        return { dispatched: "would_lock_counter" };
      }
      if (swap.funding_quarantined) {
        return { dispatched: "funding_quarantined" };
      }
      if (this._inFlightFunding.has(swap.swap_id)) {
        return { dispatched: "lock_counter_already_recorded" };
      }
      // N-2: a recorded lock with a transaction hash is out; one without it is only retried by the held-intent reconciler.
      if (swap.counter_lock_recorded && (swap.counter_lock_txid || !redispatch)) {
        return { dispatched: "lock_counter_already_recorded" };
      }
      // A marker left by an unknown earlier attempt: only the held-intent reconciler (which checks the mempool first) may resend.
      if (swap.funding_attempt_kind === "lock_counter" && !redispatch) {
        return { dispatched: "lock_counter_unreconciled" };
      }
      // [C-2] Compute ETH lock precheck approval BEFORE anything is burnt so a failed
      // precheck / missing approval NEVER burns the anti-double-fund tombstone!
      let lockTickArg = tickRes;
      if (action === "lock_eth" && typeof this.adapters.prepareLockApproval === "function") {
        const approval = await this.adapters.prepareLockApproval(swap, tickRes, now);
        if (approval) {
          lockTickArg = { ...(isPlainObject(tickRes) ? tickRes : {}), ...approval };
        }
      }
      // N-3: validate only; the tombstone is committed when `live.js lock` reports a transaction hash.
      this._precheckFunding(swap.swap_id, hashlock, "lock_counter", now);
      // [E3] Re-check the reservation right before the counter-lock (throws -> nothing is sent).
      if (this.requireReservation) {
        if (typeof this.adapters.ledgerCheck !== "function") throw new ExecutorStateError("RESERVATION_REFUSED", "no reservation ledger configured");
        await this.adapters.ledgerCheck({ swap, quoteUnits: swap.locked_quote_units });
      }
      if (typeof this.adapters.lockCounter === "function") {
        this._markNothingFundedFalse(swap.swap_id, now);
        this._beginFundingAttempt(swap, "lock_counter", now);
        this._inFlightFunding.add(swap.swap_id);
        try {
          const invokeLock = () => this.adapters.lockCounter(swap, lockTickArg, now);
          let res;
          try {
            res = isEvmChain(swap.chain) ? await this.enqueueEthTx(invokeLock) : await invokeLock();
          } catch (err) {
            const sent = err && typeof err.sentTxHash === "string" && HEX64_0X_RE.test(err.sentTxHash) ? err.sentTxHash : null;
            if (sent) {
              // The transaction left the machine: book it (tombstone + hash) even though the receipt wait failed.
              this._commitFunding(swap.swap_id, hashlock, "lock_counter", now, { txid: sent });
              this._recordFundingTxid(swap.swap_id, hashlock, "lock_counter", sent, now);
            } else if (isEvmChain(swap.chain) && typeof this.adapters.cancelIntent === "function") {
              // N-2: no hash, no tombstone: a definite pre-send failure. Drop the intent so the engine can decide again
              // (swap-cli refuses when the chain or a mempool shows the send, or when the intent is too young).
              const c = await this._cancelHeldIntentBestEffort(swap, "lock_eth", now);
              if (c && c.cancelled) this._endFundingAttempt(swap, now); // definite pre-send failure, intent dropped
            }
            throw err;
          }
          if (isEvmChain(swap.chain)) this._addGasSpent(swap, res);
          const txid = res && (res.txid || res.txHash || res.signature);
          if (txid) {
            this._commitFunding(swap.swap_id, hashlock, "lock_counter", now, { txid });
            this._recordFundingTxid(swap.swap_id, hashlock, "lock_counter", txid, now);
          } else if (!this._strictFundResults()) {
            // Test doubles that return no hash still book the lock (legacy contract).
            this._commitFunding(swap.swap_id, hashlock, "lock_counter", now, { txid: null });
          }
          return { dispatched: action, txid: txid || null };
        } finally {
          this._inFlightFunding.delete(swap.swap_id);
        }
      }
      return { dispatched: action };
    }

    if (action === "reveal_eth" || action === "reveal_sol" || action === "reveal_btc") {
      if (!this.live) {
        this._logDryRun("would_reveal_counter", { swap_id: swap.swap_id, chain: swap.chain });
        return { dispatched: "would_reveal_counter" };
      }
      if (typeof this.adapters.revealCounter === "function") {
        const revealOpts =
          action === "reveal_eth"
            ? {
                live: this.live,
                replace: Boolean(swap.reveal_tx_hash && !swap.reveal_reverted),
                replaceTx: swap.reveal_tx_hash || null,
              }
            : { live: this.live };
        const invokeRev = () => this.adapters.revealCounter(swap, tickRes, now, revealOpts);
        try {
          const res = isEvmChain(swap.chain) ? await this.enqueueEthTx(invokeRev) : await invokeRev();
          if (isEvmChain(swap.chain)) this._addGasSpent(swap, res);
          if (res && typeof res === "object") {
            const txHash = res.txHash || res.sentTxHash || null;
            if (typeof txHash === "string" && HEX64_0X_RE.test(txHash)) {
              if (swap.reveal_tx_hash !== txHash) swap.reveal_sent_at = now;
              swap.reveal_tx_hash = txHash;
            }
            if (res.reverted === true && res.secretPublic === true) {
              swap.reveal_reverted = true;
            }
            swap.updated_at = now;
            this._persistState(now);
          }
          return { dispatched: action, res };
        } catch (err) {
          // [C-3] Persist broadcast txHash even if receipt wait timed out so next tick can --replace!
          if (err && typeof err.sentTxHash === "string" && HEX64_0X_RE.test(err.sentTxHash)) {
            if (swap.reveal_tx_hash !== err.sentTxHash) swap.reveal_sent_at = now;
            swap.reveal_tx_hash = err.sentTxHash;
            swap.updated_at = now;
            this._persistState(now);
          }
          throw err;
        }
      }
      return { dispatched: action };
    }

    if (action === "claim_noid") {
      if (!this.live) {
        this._logDryRun("would_claim_noid", { swap_id: swap.swap_id });
        return { dispatched: "would_claim_noid" };
      }
      if (typeof this.adapters.claimNoid === "function") {
        const res = await this.adapters.claimNoid(swap, tickRes, now);
        return { dispatched: action, res };
      }
      return { dispatched: action };
    }

    if (action === "refund_noid") {
      if (!this.live) {
        this._logDryRun("would_refund_noid", { swap_id: swap.swap_id });
        return { dispatched: "would_refund_noid" };
      }
      if (typeof this.adapters.refundNoid === "function") {
        const res = await this.adapters.refundNoid(swap, tickRes, now);
        // N-12: an HTLC funded from an mm-vault pays its refund to the COLD recovery key. The executor cannot (and must not)
        // move it: park the swap for a human, loudly, and stop it from holding an active-swap slot or being re-dispatched.
        if (res && (res.cold_recovery_required === true || res.status === "cold_recovery_required")) {
          this._flagOperatorAttention(
            swap,
            "COLD_RECOVERY_REQUIRED",
            ob.sanitizeDisplayText(String(res.message || "the NOID refund pays the cold recovery key; recover it by hand"), 240),
            now,
            { park: true },
          );
          return { dispatched: "cold_recovery_required", res };
        }
        return { dispatched: action, res };
      }
      return { dispatched: action };
    }

    if (action === "refund_eth" || action === "refund_sol" || action === "refund_btc") {
      if (!this.live) {
        this._logDryRun("would_refund_counter", { swap_id: swap.swap_id, chain: swap.chain });
        return { dispatched: "would_refund_counter" };
      }
      if (typeof this.adapters.refundCounter === "function") {
        const invokeRef = () => this.adapters.refundCounter(swap, tickRes, now);
        const res = isEvmChain(swap.chain) ? await this.enqueueEthTx(invokeRef) : await invokeRef();
        if (isEvmChain(swap.chain)) {
          this._addGasSpent(swap, res);
          this._persistState(now);
        }
        return { dispatched: action, res };
      }
      return { dispatched: action };
    }

    if (action === "close_sol") {
      if (!this.live) {
        this._logDryRun("would_close_sol", { swap_id: swap.swap_id });
        return { dispatched: "would_close_sol" };
      }
      if (typeof this.adapters.closeSol === "function") {
        const res = await this.adapters.closeSol(swap, tickRes, now);
        return { dispatched: action, res };
      }
      return { dispatched: action };
    }

    return { dispatched: null };
  }

  // ------------------------------------------------------------------ N-2: held intents + reveal fee-bump loop

  _bookResolvedFunding(swap, hv, tickRes, now) {
    if (!this.live) return;
    const blk = tickRes && tickRes.intent;
    if (!isPlainObject(blk) || blk.status !== "resolved" || !isPlainObject(blk.intent)) return;
    const kind = blk.intent.action === "fund_noid" ? "fund_htlc" : blk.intent.action === "lock_eth" ? "lock_counter" : null;
    if (!kind) return;
    const hashlock = this._resolveSwapHashlock(swap, hv, tickRes);
    if (!hashlock) return;
    if (this.state.fundedSwapIds[swap.swap_id]) {
      this._endFundingAttempt(swap, now);
      return;
    }
    this._commitFunding(swap.swap_id, hashlock, kind, now, { txid: null });
  }

  /** `{kind, params, decided_at}` of the intent a tick reports as `held`, else null. */
  _heldIntentOf(tickRes) {
    const blk = tickRes && tickRes.intent;
    if (!isPlainObject(blk) || blk.status !== "held" || !isPlainObject(blk.intent)) return null;
    const inner = blk.intent;
    if (typeof inner.action !== "string" || !Number.isSafeInteger(inner.decided_at)) return null;
    return { kind: inner.action, params: isPlainObject(inner.params) ? inner.params : {}, decided_at: inner.decided_at };
  }

  /** Best-effort `swap-cli intent --cancel`: swap-cli refuses whenever the send could be out; a refusal is only noted. */
  async _cancelHeldIntentBestEffort(swap, kind, now, opts = {}) {
    if (typeof this.adapters.cancelIntent !== "function") return { cancelled: false, refused: true, message: "no cancelIntent adapter" };
    try {
      const res = await this.adapters.cancelIntent(swap, now, opts);
      if (res && res.cancelled) {
        swap.held_intent_key = null;
        swap.held_intent_attempts = 0;
        swap.updated_at = now;
        this._persistState(now);
        this.emit("intent-cancelled", { swap_id: swap.swap_id, kind });
      }
      return res || { cancelled: false, refused: true };
    } catch (e) {
      return { cancelled: false, refused: true, message: redactUrls(e && e.message ? e.message : "cancel failed") };
    }
  }

  /**
   * N-2: `swap-cli tick` turns a pending (held) intent into `wait` until the chain shows its effect. If the executor died
   * between `tick --apply` and the send, or the send failed before it left the machine, that `wait` lasts for ever. This
   * runs on EVERY tick that reports a held intent and acts on it, whatever the printed action says:
   *   - effect already sent (a recorded txid / persisted vault pending_tx): nothing to do but wait;
   *   - effect absent: after a grace period, re-dispatch the held action idempotently (a bounded number of times);
   *   - a definite pre-send failure (the vault holds nothing; a lock without a hash): `swap-cli intent --cancel`;
   *   - attempts exhausted: park the swap for an operator.
   */
  async _reconcileHeldIntent(swap, tickRes, hv, now) {
    if (!this.live) return { dispatched: null };
    const held = this._heldIntentOf(tickRes);
    if (!held) {
      if (swap.held_intent_key) {
        swap.held_intent_key = null;
        swap.held_intent_attempts = 0;
      }
      return { dispatched: null };
    }
    const key = `${held.kind}:${held.decided_at}`;
    if (swap.held_intent_key !== key) {
      swap.held_intent_key = key;
      swap.held_intent_attempts = 0;
      swap.held_intent_last_attempt_at = null;
    }
    const attempts = Number.isSafeInteger(swap.held_intent_attempts) ? swap.held_intent_attempts : 0;
    const lastAt = Number.isSafeInteger(swap.held_intent_last_attempt_at) ? swap.held_intent_last_attempt_at : held.decided_at;
    const due = now - Math.max(held.decided_at, lastAt) >= this.intentRedispatchGraceS;
    const hashlock = this._resolveSwapHashlock(swap, hv, tickRes);
    const synth = { ...(isPlainObject(tickRes) ? tickRes : {}), action: { action: held.kind, ...held.params } };
    const mark = () => {
      swap.held_intent_attempts = attempts + 1;
      swap.held_intent_last_attempt_at = now;
      swap.updated_at = now;
      this._persistState(now);
    };
    const exhausted = () => {
      this._flagOperatorAttention(
        swap,
        "HELD_INTENT_STUCK",
        `${held.kind} intent (decided at ${held.decided_at}) is still held after ${attempts} re-dispatches; look at the wallet and the chain`,
        now,
      );
      return { dispatched: `held_intent_stuck:${held.kind}` };
    };

    if (held.kind === "fund_noid") {
      if (swap.funded_txid) return { dispatched: "held_fund_in_flight" };
      if (this._inFlightFunding.has(swap.swap_id) || swap.funding_quarantined || typeof this.adapters.fundHtlc !== "function") {
        return { dispatched: null };
      }
      if (!due) return { dispatched: null };
      if (attempts >= this.intentRedispatchMax) return exhausted();
      swap.held_intent_last_attempt_at = now; // rate-limit; adopting/cancelling is not a re-dispatch, so it is not counted
      this._inFlightFunding.add(swap.swap_id);
      let adopted;
      try {
        adopted = await this._adoptPersistedFunding(swap, hv, hashlock, now);
      } finally {
        this._inFlightFunding.delete(swap.swap_id);
      }
      if (adopted.adopted) return { dispatched: "held_fund_adopted", txid: adopted.txid || null };
      if (!adopted.known) return { dispatched: null };
      // The vault holds nothing of this swap (`no_pending_tx`, just answered by `fund-htlc --retry-pending`): a definite
      // pre-send state. `--i-checked-the-wallet` is the operator's word about the wallet, and the daemon gives it ONLY for a
      // vault-backed fund_noid, ONLY after a LIVE `mm-vault sync` (never the offline cached status) has just reconciled the
      // shard against the chain and shows it idle (no pending_tx, not closed). Otherwise the intent is left held.
      let idle = false;
      if (swap.vault_path && typeof this.adapters.mmVaultSync === "function") {
        try {
          const st = await this._vaultCall("mmVaultSync", { vaultPath: swap.vault_path });
          this._lastVaultStatus = st;
          this._lastVaultSyncAt = now;
          idle = isPlainObject(st) && st.ok === true && st.busy_pending_tx === false && st.closed !== true;
        } catch {
          idle = false;
        }
      }
      if (!idle) return { dispatched: "held_fund_vault_not_idle" };
      const c = await this._cancelHeldIntentBestEffort(swap, "fund_noid", now, { walletChecked: true });
      return { dispatched: c.cancelled ? "held_fund_cancelled" : "held_fund_cancel_refused", reason: c.message || null };
    }

    if (held.kind === "lock_eth") {
      if (!isEvmChain(swap.chain)) return { dispatched: null };
      if (swap.counter_lock_txid) return { dispatched: "held_lock_in_flight" };
      if (this._inFlightFunding.has(swap.swap_id) || swap.funding_quarantined) return { dispatched: null };
      if (!due) return { dispatched: null };
      if (attempts >= this.intentRedispatchMax) return exhausted();
      // Effect absent on chain (the tick says held). Is something of ours waiting in the mempool? Then do NOT send again.
      if (typeof this.adapters.ethSignerPending === "function") {
        const sp = await this.adapters.ethSignerPending(swap);
        if (sp && sp.pending === true) return { dispatched: "held_lock_signer_pending" };
      }
      mark();
      return this._dispatchSettlementAction(swap, synth, now, { redispatch: true });
    }

    if (held.kind === "reveal_eth") {
      // The reveal is chased by `_maybeBumpReveal`; only a reveal that was NEVER sent is re-dispatched here.
      if (swap.reveal_tx_hash) return { dispatched: "held_reveal_in_flight" };
      if (!due) return { dispatched: null };
      if (attempts >= this.intentRedispatchMax) return exhausted();
      if (tickRes && tickRes.reveal_cutoff_passed === true) {
        return exhausted();
      }
      mark();
      return this._dispatchSettlementAction(swap, synth, now, { redispatch: true });
    }

    if (held.kind === "refund_eth" || held.kind === "refund_noid") {
      if (!due) return { dispatched: null };
      if (attempts >= this.intentRedispatchMax) return exhausted();
      mark();
      return this._dispatchSettlementAction(swap, synth, now, { redispatch: true });
    }
    return { dispatched: null };
  }

  /**
   * N-2: automated `revealCounter --replace` fee-bump loop. A reveal sent with too low a fee can sit in the mempool past
   * `T_reveal`; the engine then reports `wait` (the intent is held), which used to be the end of it. Driven by the age of
   * `swap.reveal_tx_hash` and the window `T_reveal - DE` (the held intent's `late_cutoff`), on EVERY tick, whatever `tick`
   * says. `live.js claim --replace` refuses a transaction that is already mined, which ends the loop on its own.
   */
  async _maybeBumpReveal(swap, tickRes, now) {
    if (!this.live || !isEvmChain(swap.chain) || swap.role !== "alice") return null;
    if (!swap.reveal_tx_hash || swap.reveal_reverted === true || swap.terminal_phase !== null) return null;
    if (typeof this.adapters.revealCounter !== "function") return null;
    const blk = tickRes && tickRes.intent;
    // The effect is seen (resolved) or nothing of the reveal is pending any more: nothing to bump.
    if (isPlainObject(blk) && blk.status === "resolved" && isPlainObject(blk.intent) && blk.intent.action === "reveal_eth") return null;
    const held = this._heldIntentOf(tickRes);
    const pendingSignal = (held && held.kind === "reveal_eth") || (tickRes && tickRes.reveal_maybe_pending === true);
    if (!pendingSignal) return null;
    const bumps = Number.isSafeInteger(swap.reveal_bump_count) ? swap.reveal_bump_count : 0;
    const sentAt = Number.isSafeInteger(swap.reveal_sent_at) ? swap.reveal_sent_at : null;
    if (sentAt === null) {
      // Pre-existing state without a send time: start the clock now, bump on a later tick.
      swap.reveal_sent_at = now;
      this._persistState(now);
      return null;
    }
    const lateCutoff =
      held && held.kind === "reveal_eth" && Number.isSafeInteger(held.params.late_cutoff) ? held.params.late_cutoff : null;
    if (lateCutoff !== null && now >= lateCutoff) {
      this._flagOperatorAttention(
        swap,
        "REVEAL_WINDOW_CLOSED",
        `the reveal ${swap.reveal_tx_hash} is still unmined after T_reveal - DE (${lateCutoff}); it can no longer be replaced`,
        now,
      );
      return { bumped: false, reason: "window_closed" };
    }
    if (now - sentAt < this.revealBumpAfterS) return null;
    if (bumps >= this.revealBumpMax) {
      this._flagOperatorAttention(swap, "REVEAL_BUMPS_EXHAUSTED", `${bumps} fee bumps of ${swap.reveal_tx_hash} did not get it mined`, now);
      return { bumped: false, reason: "bumps_exhausted" };
    }
    const invoke = () =>
      this.adapters.revealCounter(swap, tickRes, now, {
        live: this.live,
        replace: true,
        replaceTx: swap.reveal_tx_hash,
        feeEscalation: bumps + 1,
      });
    try {
      const res = await this.enqueueEthTx(invoke);
      this._addGasSpent(swap, res);
      const txHash = res && (res.txHash || res.sentTxHash);
      swap.reveal_bump_count = bumps + 1;
      swap.reveal_sent_at = now;
      if (typeof txHash === "string" && HEX64_0X_RE.test(txHash)) swap.reveal_tx_hash = txHash;
      if (res && res.reverted === true && res.secretPublic === true) swap.reveal_reverted = true;
      swap.updated_at = now;
      this._persistState(now);
      this.emit("reveal-bumped", { swap_id: swap.swap_id, tx_hash: swap.reveal_tx_hash, bumps: swap.reveal_bump_count });
      return { bumped: true, tx_hash: swap.reveal_tx_hash };
    } catch (err) {
      if (err && typeof err.sentTxHash === "string" && HEX64_0X_RE.test(err.sentTxHash)) {
        swap.reveal_tx_hash = err.sentTxHash;
        swap.reveal_bump_count = bumps + 1;
        swap.reveal_sent_at = now;
        swap.updated_at = now;
        this._persistState(now);
      }
      // Already mined / nothing to replace: the loop is over, not an error.
      const msg = String(err && err.message ? err.message : "");
      if (/already mined|nothing to replace/i.test(msg) || (err && /already mined|nothing to replace/i.test(String(err.stderr || "")))) {
        swap.reveal_sent_at = now; // re-arm the clock; the next tick sees the mined reveal and the loop ends by itself
        swap.updated_at = now;
        this._persistState(now);
        return { bumped: false, reason: "already_mined" };
      }
      throw err;
    }
  }

  async tickActiveSwaps(at) {
    this._ensureStarted();
    const ts = this.now(at);
    return this._withCycleLock(() => this._tickActiveSwapsUnlocked(ts));
  }

  /**
   * N-4: does this cycle need a vault sync? Always when swaps or a pending vault transaction are in flight, when no sync has
   * ever succeeded, or when the executor is degraded; otherwise only every `vaultIdleSyncIntervalS` seconds (a heartbeat).
   */
  _vaultSyncDue(ts) {
    if (this._lastVaultSyncAt === null) return true;
    if (this.degraded && this.degraded.subsystem.startsWith("vault_sync")) return true;
    if (this._lastVaultStatus && this._lastVaultStatus.busy_pending_tx === true) return true;
    for (const sw of Object.values(this.state.activeSwaps)) {
      if (sw && sw.terminal_phase === null && sw.operator_attention_parked !== true) return true;
    }
    return ts - this._lastVaultSyncAt >= this.vaultIdleSyncIntervalS;
  }

  async _tickActiveSwapsUnlocked(ts) {
    this._lagCycle = { noted: new Set(), clean: new Set(), evmTicked: new Set() };
    let out;
    try {
      out = await this._tickActiveSwapsCycleUnlocked(ts);
    } finally {
      const c = this._lagCycle;
      this._lagCycle = null;
      for (const key of c.clean) if (!c.noted.has(key)) this._clearNodeLag(key);
      // An Ethereum-type lag that nothing reads any more (its swap ended, was parked, or never reached the tick: a hand-over read that
      // lagged once) would hold offers and reach the 30-minute halt with no node behind it: it ends when no swap of that chain was ticked
      // and none saw it lag in this cycle. A real lag that holds offers is still the price engine's own (producer:evm).
      for (const key of [...this._nodeLags.keys()]) {
        if (!key.startsWith("engine:evm:") || c.noted.has(key)) continue;
        if (!c.evmTicked.has(key.slice("engine:evm:".length))) this._clearNodeLag(key);
      }
    }
    // F5: the 30-minute lag halt is checked here too, not only when the price engine polls: while draining (no producer) a node that stays
    // behind still stops the engine and raises the alert. Active swaps keep being ticked after a halt.
    if (this.live && (await this._haltOnPersistentLagUnlocked(ts))) out.nodeLagHalted = true;
    return out;
  }

  async _tickActiveSwapsCycleUnlocked(ts) {
    const swapIds = Object.keys(this.state.activeSwaps).sort();
    const results = [];
    let cycleErrors = 0;
    let tickedCount = 0;
    let syncedCleanly = false;

    // [C-5] Sync mm-vault at the start of every live settlement tick when vaultPath is configured. N-4: serialised behind the
    // vault mutex, throttled while idle, and a TRANSIENT failure (node unreachable, queued lock) is a degraded state, never a
    // count towards the permanent settlement breaker.
    // A sync would queue behind a proof-holding fund-htlc on the vault mutex and stall every other swap's reveal: skip it then.
    if (
      this.live &&
      this.vaultPath &&
      typeof this.adapters.mmVaultSync === "function" &&
      this._inFlightFunding.size === 0 &&
      this._vaultSyncDue(ts)
    ) {
      try {
        this._lastVaultStatus = await this._vaultCall("mmVaultSync", { vaultPath: this.vaultPath });
        this._lastVaultSyncAt = ts;
        syncedCleanly = true;
        this._clearDegraded("vault_sync");
        this._clearDegraded("vault_sync_startup");
        // F5: the vault sync reads the Parano1d node only: it ends a Parano1d lag, never an Ethereum, Base or Arbitrum one
        this._cleanNodeRead("engine:noid");
      } catch (e) {
        if (isTransientReadError(e)) {
          this._noteDegraded("vault_sync", e, ts);
        } else {
          cycleErrors += 1;
          await this._recordErrorAndCheckBreaker("settlement", e ? e.message : "mmVaultSync failed", ts);
        }
      }
    }

    for (const swapId of swapIds) {
      const swap = this.state.activeSwaps[swapId];
      if (!swap || swap.terminal_phase !== null) continue;
      // N-12: a swap parked for a human is not ticked; it re-announces itself from `_flagOperatorAttention` via the alert event.
      if (swap.needs_operator_attention === true) {
        this._reAlertOperatorAttention(swap, ts);
        if (swap.operator_attention_parked === true) continue;
      }
      tickedCount += 1;

      await this._withSwapLock(swapId, async () => {
        if (swap.terminal_phase !== null) return;
        try {
          // 1. Tick HandoverV2 timers if still active (live mode only).
          const hv = this._handovers.get(swapId);
          if (this.live && hv && !hv.stopped && !hv.snapshot().finished) {
            const tOut = hv.tick(ts);
            if (tOut.send.length > 0 || tOut.actions.length > 0 || tOut.stopped) {
              await this.driveHandover(swap, hv, tOut, ts);
            }
            if (swap.terminal_phase !== null) {
              results.push({ swap_id: swapId, terminal_phase: swap.terminal_phase });
              return;
            }
          }

          // 2. Crash-restart / maybe_sent pending fund-htlc reconciliation: NEVER call fresh
          // fund-htlc again, never overlap with an active in-flight funding call, and verify attribution!
          if (
            (swap.pre_restart || swap.funding_pending_reconciliation || swap.funding_attempt_kind === "fund_htlc") &&
            swap.role === "alice" &&
            (swap.funding_intent_recorded || swap.funding_attempt_kind === "fund_htlc") &&
            !swap.funded_txid &&
            !swap.funding_quarantined &&
            !this._inFlightFunding.has(swapId) &&
            this.live &&
            typeof this.adapters.fundHtlc === "function"
          ) {
            this._inFlightFunding.add(swapId);
            try {
              const retryRes = await this._vaultCall("fundHtlc", {
                swap,
                vaultPath: swap.vault_path,
                bundleFile: swap.bundle_file,
                sessionDir: swap.session_dir,
                hashlock: swap.hashlock,
                retryPending: true,
                live: this.live,
              });
              const applied = await this._applyRetryPendingResult(swap, hv, swap.hashlock, retryRes, ts);
              // The vault provably holds nothing of this swap (and no tombstone was ever burnt): the attempt never persisted.
              if (!applied.ok && applied.reason === "no_pending_tx" && !swap.funding_intent_recorded) {
                this._endFundingAttempt(swap, ts);
              }
            } finally {
              this._inFlightFunding.delete(swapId);
            }
          }

          // 3. Settlement engine tick — [C-4] strictly gated on `swap.swap_file_ready === true`!
          // Pre-file handover swaps (or silent takers) NEVER call `swap-cli tick` and NEVER halt the maker.
          if (!swap.swap_file_ready) {
            results.push({
              swap_id: swapId,
              phase: swap.phase,
              terminal_phase: null,
              dispatched: null,
              skipped: "awaiting_swap_file",
            });
            return;
          }

          // [v0.8.0] Alice's tick waits for Bob's signed `checked`: an applied tick in `created` records a fund_noid intent.
          if (this._awaitingHandoverCheck(swap, hv)) {
            results.push({ swap_id: swapId, phase: swap.phase, terminal_phase: null, dispatched: null, skipped: "awaiting_handover_check" });
            return;
          }

          if (typeof this.adapters.tickSwap === "function") {
            let tickRes;
            if (this._lagCycle && isEvmChain(swap.chain)) this._lagCycle.evmTicked.add(swap.chain);
            try {
              tickRes = await this.adapters.tickSwap(swap, ts, { live: this.live });
            } catch (te) {
              // N-4: a failed READ (node unreachable, timeout) skips this swap for this cycle; it is not a settlement fault.
              if (isTransientReadError(te)) {
                this._noteDegraded("tick", te, ts, swap.chain);
                results.push({ swap_id: swapId, skipped: "transient_read_error", error: redactUrls(te.message || "") });
                return;
              }
              throw te;
            }
            this._clearDegraded("tick");
            // F5: swap-cli's tick waits (it does not fail) when a node lags: "eth latest block time trails the clock ... the node lags".
            // That wait is a lag on record; a tick of an EVM swap with no lag in its answer is a clean read of that chain's node.
            const tickLag = tickLagReason(tickRes);
            if (tickLag) this._noteNodeLag(this._engineLagKey(tickLag, swap.chain), ob.sanitizeDisplayText(redactUrls(tickLag), 200), ts);
            const head = evmHeadLagOf(tickRes, swap);
            if (head) {
              const key = this._engineLagKey("eth latest block time trails", swap.chain);
              if (head.lag) this._noteNodeLag(key, head.lag, ts);
              else if (!(tickLag && lagKindOf(tickLag) === "evm")) this._cleanNodeRead(key);
            }
            const nextPhase = tickRes && (tickRes.phase ?? tickRes.phase_after ?? tickRes.next_phase);
            if (typeof nextPhase === "string" && nextPhase.length > 0 && this.live) {
              swap.phase = nextPhase;
              swap.updated_at = ts;
            }
            // The chain shows the effect of an intent whose confirmation we never booked (crash after the send): book it now.
            this._bookResolvedFunding(swap, hv, tickRes, ts);
            let dispatched = await this._dispatchSettlementAction(swap, tickRes, ts);
            // N-2: the engine reports `wait` while an intent is held. Reconcile it, whatever the printed action says.
            if (dispatched.dispatched === null && this.live) {
              const held = await this._reconcileHeldIntent(swap, tickRes, hv, ts);
              if (held && held.dispatched) dispatched = held;
            }
            // N-2: reveal fee-bump loop, on every tick.
            const bumped = await this._maybeBumpReveal(swap, tickRes, ts);
            if (bumped && bumped.bumped && !dispatched.dispatched) dispatched = { dispatched: "reveal_bumped", res: bumped };
            const terminal = mapTerminalPhase(nextPhase);
            if (terminal && this.live) {
              await this._finalizeSwapTerminal(swap, terminal, ts);
            } else {
              this._persistState(ts);
            }
            results.push({
              swap_id: swapId,
              phase: this.live ? swap.phase : nextPhase || swap.phase,
              terminal_phase: swap.terminal_phase,
              dispatched: dispatched.dispatched,
            });
          }
        } catch (e) {
          // [H-3] Quarantine DOUBLE_FUND_BLOCKED / MISSING_HASHLOCK on this swap, halt & withdraw quotes,
          // and CONTINUE ticking all remaining active swaps so urgent reveals/claims are never starved!
          if (e instanceof ExecutorStateError && (e.code === "DOUBLE_FUND_BLOCKED" || e.code === "MISSING_HASHLOCK")) {
            swap.funding_quarantined = true;
            swap.updated_at = ts;
            cycleErrors += 1;
            results.push({ swap_id: swapId, error: e.message, code: e.code, quarantined: true });
            await this._haltUnlocked(e.code, ts, [swapId]);
            return;
          }
          // F5: an action (fund-htlc, a claim) refused because a node lags sent nothing: the next tick tries again
          if (isNodeLagError(e)) {
            this._noteDegraded("settlement", e, ts, swap.chain);
            results.push({ swap_id: swapId, skipped: "node_lag", error: redactUrls(e.message || "") });
            return;
          }
          cycleErrors += 1;
          results.push({ swap_id: swapId, error: redactUrls(e ? e.message : "tick failed") });
          await this._recordErrorAndCheckBreaker("settlement", e ? e.message : "tick failed", ts);
        }
      });
    }

    // N-4: reset the settlement error counter on ANY clean signal (a vault sync that succeeded, or a swap that ticked with
    // no error), idle or not. Only an idle cycle that did nothing at all (throttled, no swaps) leaves it alone.
    if (cycleErrors === 0 && (tickedCount > 0 || syncedCleanly)) {
      this.state.consecutiveSettlementErrors = 0;
    }
    this.recoveryPending = this.hasActivePreRestartSwaps();
    this._persistState(ts);

    return {
      ok: cycleErrors === 0,
      errors: cycleErrors,
      tickedCount,
      halted: this.state.halted,
      recoveryPending: this.recoveryPending,
      degraded: this.degraded ? { ...this.degraded } : null,
      results,
    };
  }
}

/**
 * Operator flow behind `maker-executor-cli.js --ack-attention <swap-id>` (headless twin of
 * `MakerExecutor#acknowledgeOperatorAttention`, which needs a started executor): after a human recovered the funds of a PARKED
 * swap (`COLD_RECOVERY_REQUIRED`: the NOID refund pays the cold recovery key) close it as `recovered`.
 *
 * Takes the executor lock (a running daemon is never edited underneath; stop it first) and touches ONLY that one swap, the
 * quote it belonged to and the taker-guard slot it held. Funding tombstones, the outflow ledger, the halt latch and every other
 * swap stay exactly as they are. Refuses anything that is not parked: a flagged swap that is NOT parked is still being
 * claimed/refunded automatically, and closing it here would abandon that. Accepts the full swap id or a unique prefix of at
 * least 12 hex characters (what the alert prints).
 */
function acknowledgeParkedSwap(stateDir, swapIdOrPrefix, opts = {}) {
  const nowFn = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
  if (typeof swapIdOrPrefix !== "string" || !/^[0-9a-f]{12,64}$/.test(swapIdOrPrefix)) {
    throw new ExecutorStateError("INVALID_SWAP_ID", "swap id must be 12 to 64 lower-case hex characters");
  }
  const lock = acquireExecutorLock(stateDir, { allowStaleReclaim: opts.allowStaleReclaim === true, now: nowFn });
  try {
    const state = loadExecutorState(stateDir);
    const matches = Object.keys(state.activeSwaps).filter(
      (id) => id.startsWith(swapIdOrPrefix) && state.activeSwaps[id] && state.activeSwaps[id].terminal_phase === null,
    );
    if (matches.length === 0) {
      throw new ExecutorStateError("NO_SUCH_SWAP", "no active (non-terminal) swap matches that id");
    }
    if (matches.length > 1) {
      throw new ExecutorStateError("AMBIGUOUS_SWAP_ID", `${matches.length} active swaps match that prefix; give more characters`);
    }
    const swap = state.activeSwaps[matches[0]];
    if (swap.needs_operator_attention !== true || swap.operator_attention_parked !== true) {
      throw new ExecutorStateError(
        "NOT_PARKED",
        "that swap is not parked for an operator; it is still handled automatically and must not be closed by hand",
      );
    }
    if (swap.side === "buy-noid") {
      throw new ExecutorStateError("NOT_PARKED", "only cold-recovery (sell-noid) swaps can be acknowledged from the CLI");
    }

    const now = nowFn();
    const terminalPhase = "recovered";
    swap.terminal_phase = terminalPhase;
    swap.phase = terminalPhase;
    swap.pre_restart = false;
    swap.funding_pending_reconciliation = false;
    swap.needs_operator_attention = false;
    swap.operator_attention_parked = false;
    swap.updated_at = now;
    if (swap.quote_id && state.quoteMap[swap.quote_id] && state.quoteMap[swap.quote_id].status !== "closed") {
      state.quoteMap[swap.quote_id].status = "closed";
    }
    swap.handover_snapshot = null;
    swap.order_snapshot = null;

    // Release the taker-guard slot this swap held (same restore as start(): the guard lives in the state file).
    if (state.takerGuard) {
      const guard = new HV2.TakerGuard({ ...(isPlainObject(opts.takerGuardConfig) ? opts.takerGuardConfig : {}), state: state.takerGuard });
      guard.completeSwap(swap.taker_pubkey, swap.swap_id);
      state.takerGuard = guard.snapshot();
    }

    saveExecutorState(stateDir, state);
    return { swap_id: swap.swap_id, chain: swap.chain, terminal_phase: terminalPhase };
  } finally {
    lock.release();
  }
}

module.exports = {
  engineContractVersion,
  swapContractVersion,
  acknowledgeParkedSwap,
  PRESETS,
  REQUIRED_LIVE_ADAPTERS,
  DEFAULT_TIMEOUTS_MS,
  ALLOWED_CHILD_ENV_KEYS,
  ROLLING_HOUR_S,
  ROLLING_DAY_S,
  DEFAULT_MAX_CONCURRENT_SWAPS,
  DEFAULT_MAX_QUOTE_AGE_S,
  DEFAULT_MAX_CONSECUTIVE_ERRORS,
  ExecutorStateError,
  redactUrls,
  buildMinimalChildEnv,
  deriveEthLockApproval,
  normalizeActionName,
  mapTerminalPhase,
  extractHashlockFromBundleText,
  extractContractRootFromBundleText,
  writeFileAtomic0600,
  execFileRaw,
  createCliAdapters,
  MakerExecutor,
  // F5 / P2-1: which node a lag message is about, and what a tick's head times say (tests)
  lagKindOf,
  evmHeadLagOf,
};
