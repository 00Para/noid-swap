"use strict";
/*
 * Crash-Safe State Store & Single-Instance Lockfile for the Maker Executor Sidecar.
 *
 * Zero external dependencies: uses only Node.js built-ins.
 *
 * Security invariants:
 *   - Single-instance lockfile (`maker-executor.lock`) created atomically via `0600`
 *     temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`) -> `fsyncSync` -> `linkSync` -> unlink temp,
 *     preventing empty lockfiles on crash.
 *   - Stale-PID reclaim is serialized via an exclusive reclaim lock and verifies `dev`, `ino`,
 *     `nlink === 1`, `uid === geteuid()`, `(mode & 0o077) === 0`, and dead PID immediately
 *     before unlink; `release()` verifies `dev`, `ino`, `pid`, and ownership `nonce` before unlink.
 *   - State file (`maker-executor-state.json`) read with `O_RDONLY | O_NOFOLLOW`, regular-file,
 *     `nlink === 1`, `uid === geteuid()`, strict owner-only permissions (`(mode & 0o077) === 0`),
 *     4 MiB cap, and strict duplicate-key & prototype-pollution-safe JSON parsing.
 *   - State writes are compact and atomic: exclusive `0o600` temp file in the same directory ->
 *     `fsyncSync` -> `renameSync` -> best-effort directory fsync.
 *   - Anti-double-fund tombstones (`fundedSwapIds`, `fundedHashlocks`) are persisted
 *     permanently and strictly validated on every load/save.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const HV2 = require("./board/handover-v2");
const runlock = require("./runlock");

const STATE_SCHEMA = "no1d-maker-executor-state-v1";
const STATE_VERSION = 1;
const STATE_FILENAME = "maker-executor-state.json";
const LOCK_FILENAME = "maker-executor.lock";
const RECLAIM_LOCK_FILENAME = ".maker-executor.reclaim.lock";
const RECLAIM_LOCK_TTL_S = 60;
const ORPHAN_LOCK_TMP_RE = /^\.maker-executor\.lock\.[0-9]+\.[0-9a-f]+\.tmp$/;

const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_LOCK_BYTES = 4096;
const MAX_JSON_DEPTH = 16;
const MAX_PROCESSED_WRAP_IDS = 10_000;
const MAX_HALT_REASONS = 64;
const MAX_OUTFLOW_ENTRIES = 4096;
const MAX_QUOTE_EVENT_IDS = 20;
const MAX_TERMINAL_SWAPS_RETAINED = 64;
const CLOSED_QUOTE_RETENTION_S = 86_400 + 300;

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX64_0X_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX64_OPT0X_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,38}$/;
const QUOTE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SIDES = new Set(["buy-noid", "sell-noid"]);
const CHAINS = new Set(["eth", "base", "arbitrum", "sol", "btc"]);
/** The EVM chains: an EVM swap is run by eth/scripts/live.js on its profile, whichever of them it is on. */
const EVM_CHAINS = new Set(["eth", "base", "arbitrum"]);
const isEvmChain = (chain) => typeof chain === "string" && EVM_CHAINS.has(chain);

/**
 * [E2 / I1] The exhaustive market allowlist. It mirrors swap-cli's MakerChain (eth-mainnet, eth-sepolia, eth-rehearsal, base-mainnet,
 * base-sepolia, arbitrum-mainnet, arbitrum-sepolia, sol-mainnet, sol-devnet, sol-rehearsal = "localnet", btc-signet, btc-mainnet) and MakerAsset
 * per chain; a network with its own `assets` narrows them (USDT has a pinned token on Arbitrum One only). Every lookup refuses anything not
 * listed here: there is no fallback to a rehearsal profile or to chain id 31337.
 */
const MARKET_NETWORKS = Object.freeze({
  eth: Object.freeze({
    mainnet: Object.freeze({ profile: "production", chainId: 1 }),
    sepolia: Object.freeze({ profile: "sepolia", chainId: 11155111 }),
    rehearsal: Object.freeze({ profile: "rehearsal", chainId: 31337 }),
  }),
  base: Object.freeze({
    mainnet: Object.freeze({ profile: "base", chainId: 8453, assets: Object.freeze(["ETH", "USDC"]) }),
    sepolia: Object.freeze({ profile: "base-sepolia", chainId: 84532, assets: Object.freeze(["ETH", "USDC"]) }),
  }),
  arbitrum: Object.freeze({
    mainnet: Object.freeze({ profile: "arbitrum", chainId: 42161, assets: Object.freeze(["ETH", "USDC", "USDT"]) }),
    sepolia: Object.freeze({ profile: "arbitrum-sepolia", chainId: 421614, assets: Object.freeze(["ETH", "USDC"]) }),
  }),
  sol: Object.freeze({
    mainnet: Object.freeze({ profile: "sol-mainnet" }),
    devnet: Object.freeze({ profile: "sol-devnet" }),
    localnet: Object.freeze({ profile: "sol-rehearsal" }),
  }),
  btc: Object.freeze({
    mainnet: Object.freeze({}),
    signet: Object.freeze({}),
  }),
});
const MARKET_ASSETS = Object.freeze({
  eth: Object.freeze(["ETH", "USDC", "USDT"]),
  base: Object.freeze(["ETH", "USDC"]),
  arbitrum: Object.freeze(["ETH", "USDC", "USDT"]),
  sol: Object.freeze(["SOL", "USDC", "USDT"]),
  btc: Object.freeze(["BTC"]),
});

const own = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);

/** Problem text for a (chain, network, asset) triple, or null when it is on the allowlist. `asset` may be omitted (null/undefined) to check the network only. */
function marketProblem(chain, network, asset) {
  if (!own(MARKET_NETWORKS, chain)) return `unknown maker chain ${JSON.stringify(String(chain)).slice(0, 40)}`;
  if (!own(MARKET_NETWORKS[chain], network)) return `unknown ${chain} network ${JSON.stringify(String(network)).slice(0, 40)}`;
  if (asset === undefined || asset === null) return null;
  const assets = MARKET_NETWORKS[chain][network].assets || MARKET_ASSETS[chain];
  if (typeof asset !== "string" || !assets.includes(asset.toUpperCase())) return `unknown ${chain} asset ${JSON.stringify(String(asset)).slice(0, 40)}`;
  return null;
}

/** Throws ExecutorStateError("UNKNOWN_MARKET") unless the triple is on the allowlist; returns the network's spec ({ profile, chainId } for eth). */
function marketSpec(chain, network, asset) {
  const why = marketProblem(chain, network, asset);
  if (why) throw new ExecutorStateError("UNKNOWN_MARKET", why);
  return MARKET_NETWORKS[chain][network];
}
const QUOTE_STATUSES = new Set(["open", "taken", "closed"]);
const ROLES = new Set(["alice", "bob"]);
const TERMINAL_PHASES = new Set(["settled", "refunded", "recovered", "aborted"]);
const FUNDING_KINDS = new Set(["fund_htlc", "lock_counter"]);

const REQUIRED_ROOT_KEYS = new Set([
  "schema",
  "version",
  "quoteMap",
  "activeSwaps",
  "fundedSwapIds",
  "fundedHashlocks",
  "outflowLedger",
  "takerGuard",
  "buyCaps",
  "consecutiveErrors",
  "halted",
  "haltReasons",
  "processedWrapIds",
]);

const ROOT_KEYS = new Set([
  ...REQUIRED_ROOT_KEYS,
  "consecutiveQuoteErrors",
  "consecutiveSettlementErrors",
]);

const QUOTE_ENTRY_KEYS = new Set([
  "d",
  "side",
  "chain",
  "network",
  "asset",
  "contract_version",
  "noid_micro",
  "quote_units",
  "min_noid_micro",
  "maker_noid",
  "maker_quote_addr",
  "btc_pubkey",
  "btc_address",
  "gas_reserved_wei",
  "tier_index",
  "expires_at",
  "created_at",
  "last_created_at",
  "event_ids",
  "last_closed_event_id",
  "status",
  "snapshot_generated_at",
]);

const SWAP_ENTRY_KEYS = new Set([
  "swap_id",
  "order_d",
  "quote_id",
  "side",
  "chain",
  "network",
  "asset",
  "fill_noid_micro",
  "locked_quote_units",
  "taker_pubkey",
  "role",
  "phase",
  "terminal_phase",
  "handover_snapshot",
  "order_snapshot",
  "session_dir",
  "swap_file",
  "swap_file_ready",
  "bundle_file",
  "vault_path",
  "hashlock",
  "contract_root",
  "funding_intent_recorded",
  "funded_txid",
  "funding_quarantined",
  "funding_pending_reconciliation",
  "counter_lock_recorded",
  "counter_lock_txid",
  "eth_from_block",
  "reveal_tx_hash",
  "reveal_reverted",
  "reveal_reverted_seen",
  "reveal_resend_count",
  "counter_swept",
  "counter_sweep_txid",
  "board_stopped",
  "board_released",
  "unstarted_spends_revoked",
  // v0.8.0: false from the take until Bob's valid `checked` was recorded (record_handover_check); gates Alice's tick and funding
  "handover_checked",
  "created_at",
  "updated_at",
  "pre_restart",
  // N-2 (held intents + reveal fee-bump loop), N-3 (clean funding refusals) and N-12 (operator-attention queue).
  "reveal_sent_at",
  "reveal_bump_count",
  "held_intent_key",
  "held_intent_attempts",
  "held_intent_last_attempt_at",
  "funding_refusal_count",
  "funding_last_refusal",
  "funding_retry_after",
  // Expired pending fund_htlc retry tracking (only incremented after 18-block finality proof from mm-vault sync).
  "funding_expired_retries",
  "funding_last_expired_txid",
  "needs_operator_attention",
  "operator_attention_reason",
  "operator_attention_at",
  "operator_attention_alerted_at",
  "operator_attention_parked",
  // N-3: durable marker of a funding attempt that has started and is not yet confirmed or refused (crash-safe).
  "funding_attempt_kind",
  "funding_attempt_at",
  // v0.8.0 P1-5: what this swap's own Ethereum transactions paid for gas so far (decimal wei), released with its reservation.
  "gas_wei_spent",
]);

const FUNDED_SWAP_KEYS = new Set(["recorded_at", "kind", "txid", "hashlock"]);
const FUNDED_HASHLOCK_KEYS = new Set(["swap_id", "recorded_at", "kind", "txid"]);
const OUTFLOW_LEDGER_KEYS = new Set(["high_water_at", "entries"]);
const OUTFLOW_ENTRY_KEYS = new Set(["swap_id", "at", "side", "chain", "asset", "noid_micro", "quote_units"]);

class ExecutorStateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ExecutorStateError";
    this.code = code;
  }
}

function isPlainObject(v) {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype
  );
}

/*
 * [E5] Owner-only on every platform. POSIX: no group or other mode bits (`(mode & 0o077) === 0`) and the owner's uid. Windows: mode bits mean
 * nothing there, so the state folder's access list is checked instead (desktop/lib/winacl.js: the user, SYSTEM and Administrators only,
 * inheritance off) and the files in it inherit that list. The platform and the access-list functions can be injected for tests.
 */
let platformOverride = null;
let windowsAcl = null;
function currentPlatform() {
  return platformOverride || process.platform;
}
function winAcl() {
  if (!windowsAcl) windowsAcl = require("../../../desktop/lib/winacl"); // Windows only: never loaded on Linux/macOS (headless packaging)
  return windowsAcl;
}
/** For tests: `{ platform, acl: { checkOwnerOnly(dir) -> {ok, why}, makeOwnerOnlyDir(dir) } }`; call with no argument to reset. */
function configurePlatformForTests({ platform = null, acl = null } = {}) {
  platformOverride = platform;
  windowsAcl = acl;
}
/** True when a stat's mode allows only its owner (always true on Windows, where the folder access list decides). */
function modeIsOwnerOnly(st) {
  if (currentPlatform() === "win32") return true;
  return (st.mode & 0o077) === 0;
}
/** Windows: the folder's access list must be owner-only; throws INSECURE_PERMISSIONS otherwise. No-op elsewhere. */
function assertWindowsOwnerOnlyDir(dir) {
  if (currentPlatform() !== "win32") return;
  let res;
  try {
    res = winAcl().checkOwnerOnly(dir);
  } catch {
    res = { ok: false, why: "the folder's access list could not be read" };
  }
  if (!res || res.ok !== true) {
    throw new ExecutorStateError("INSECURE_PERMISSIONS", `stateDir must be owner-only (${(res && res.why) || "access list check failed"})`);
  }
}

function assertOwnerUid(st, label) {
  if (typeof process.geteuid === "function" && typeof st.uid === "number") {
    if (st.uid !== process.geteuid()) {
      throw new ExecutorStateError("INSECURE_OWNERSHIP", `${label} is not owned by the current user`);
    }
  }
}

/**
 * Normalize a 32-byte hashlock (64 hex chars, optional `0x` prefix) to lowercase 64-hex.
 * Returns `null` when `raw === null || raw === undefined`.
 */
function normalizeHashlock(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new ExecutorStateError("INVALID_HASHLOCK", "hashlock must be a 64-hex string");
  }
  const m = HEX64_OPT0X_RE.exec(raw.trim());
  if (!m) {
    throw new ExecutorStateError("INVALID_HASHLOCK", "hashlock must be 64 hex characters");
  }
  return m[1].toLowerCase();
}

/**
 * Strict JSON parser rejecting BOM, excessive depth (O(1) stack pre-scan), duplicate keys,
 * and prototype-pollution keys (`__proto__`, `constructor`, `prototype`) at any depth.
 */
function strictParseStateJson(text, maxBytes = MAX_STATE_BYTES) {
  if (typeof text !== "string") return { ok: false, code: "INVALID_JSON", reason: "payload must be a string" };
  if (text.length === 0) return { ok: false, code: "INVALID_JSON", reason: "empty JSON payload" };
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, code: "TOO_LARGE", reason: `JSON payload exceeds ${maxBytes} bytes` };
  }
  if (text.charCodeAt(0) === 0xfeff) return { ok: false, code: "BOM", reason: "UTF-8 BOM is forbidden" };

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k);
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (c === 0x5c) {
        esc = true;
      } else if (c === 0x22) {
        inStr = false;
      }
    } else if (c === 0x22) {
      inStr = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth > MAX_JSON_DEPTH) return { ok: false, code: "INVALID_JSON", reason: "JSON nesting depth exceeded" };
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
      if (depth < 0) return { ok: false, code: "INVALID_JSON", reason: "unbalanced JSON delimiters" };
    }
  }
  if (inStr || depth !== 0) return { ok: false, code: "INVALID_JSON", reason: "truncated or malformed JSON" };

  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const scanString = () => {
    if (text.charCodeAt(i) !== 0x22) return null;
    const start = i++;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x5c) {
        i += 2;
        if (i > len) return null;
      } else if (c === 0x22) {
        i++;
        try {
          return JSON.parse(text.slice(start, i));
        } catch {
          return null;
        }
      } else if (c < 0x20) {
        return null;
      } else {
        i++;
      }
    }
    return null;
  };
  const scanValue = (d) => {
    if (d > MAX_JSON_DEPTH) return { code: "INVALID_JSON", reason: "depth" };
    skipWs();
    if (i >= len) return { code: "INVALID_JSON", reason: "unexpected EOF" };
    const ch = text.charCodeAt(i);
    if (ch === 0x7b) {
      i++;
      skipWs();
      if (i < len && text.charCodeAt(i) === 0x7d) {
        i++;
        return null;
      }
      const seen = Object.create(null);
      for (;;) {
        skipWs();
        const key = scanString();
        if (typeof key !== "string") return { code: "INVALID_JSON", reason: "expected string key" };
        if (FORBIDDEN_PROTO_KEYS.has(key)) return { code: "PROTOTYPE_POLLUTION", reason: `forbidden key "${key}"` };
        if (seen[key]) return { code: "DUPLICATE_KEY", reason: `duplicate key "${key}"` };
        seen[key] = true;
        skipWs();
        if (i >= len || text.charCodeAt(i) !== 0x3a) return { code: "INVALID_JSON", reason: "expected colon" };
        i++;
        const err = scanValue(d + 1);
        if (err) return err;
        skipWs();
        if (i >= len) return { code: "INVALID_JSON", reason: "unterminated object" };
        const sep = text.charCodeAt(i);
        if (sep === 0x7d) {
          i++;
          return null;
        }
        if (sep !== 0x2c) return { code: "INVALID_JSON", reason: "expected comma or closing brace" };
        i++;
      }
    }
    if (ch === 0x5b) {
      i++;
      skipWs();
      if (i < len && text.charCodeAt(i) === 0x5d) {
        i++;
        return null;
      }
      for (;;) {
        const err = scanValue(d + 1);
        if (err) return err;
        skipWs();
        if (i >= len) return { code: "INVALID_JSON", reason: "unterminated array" };
        const sep = text.charCodeAt(i);
        if (sep === 0x5d) {
          i++;
          return null;
        }
        if (sep !== 0x2c) return { code: "INVALID_JSON", reason: "expected comma or closing bracket" };
        i++;
      }
    }
    if (ch === 0x22) {
      return scanString() === null ? { code: "INVALID_JSON", reason: "invalid string" } : null;
    }
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x7d ||
        c === 0x5d
      ) {
        break;
      }
      i++;
    }
    if (i === start) return { code: "INVALID_JSON", reason: "empty primitive" };
    try {
      JSON.parse(text.slice(start, i));
      return null;
    } catch {
      return { code: "INVALID_JSON", reason: "invalid primitive" };
    }
  };

  const err = scanValue(0);
  if (err) return { ok: false, code: err.code, reason: err.reason };
  skipWs();
  if (i !== len) return { ok: false, code: "INVALID_JSON", reason: "trailing garbage" };

  try {
    const value = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false, code: "INVALID_JSON", reason: "JSON parse failed" };
  }
}

function checkAllowedKeys(obj, allowed, label) {
  if (!isPlainObject(obj)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `${label} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    throw new ExecutorStateError("INVALID_SCHEMA", `${label} must not contain symbol keys`);
  }
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) {
      throw new ExecutorStateError("PROTOTYPE_POLLUTION", `${label} contains forbidden key "${k}"`);
    }
    if (!allowed.has(k)) {
      throw new ExecutorStateError("UNKNOWN_KEY", `${label} contains unexpected key "${k}"`);
    }
  }
}

function assertNonNegSafeInt(v, label) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw new ExecutorStateError("INVALID_SCHEMA", `${label} must be a non-negative safe integer`);
  }
}

function assertPositiveIntStr(v, label) {
  if (typeof v !== "string" || !POSITIVE_INT_RE.test(v)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `${label} must be a positive base-10 integer string`);
  }
}

function fsyncDirBestEffort(dir) {
  let dfd = null;
  try {
    dfd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(dfd);
  } catch {
    /* directory fsync is unsupported on some platforms/filesystems */
  } finally {
    if (dfd !== null) {
      try {
        fs.closeSync(dfd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Validate `stateDir` is not a symlink, is owned by current UID, and is not group/world-accessible
 * (creating with `0700` if absent).
 */
function ensureSafeStateDir(stateDir, { createIfMissing = true } = {}) {
  if (typeof stateDir !== "string" || stateDir.length === 0 || stateDir.includes("\0")) {
    throw new ExecutorStateError("INVALID_STATE_DIR", "stateDir must be a non-empty path without NUL bytes");
  }
  const resolved = path.resolve(stateDir);
  let exists = false;
  try {
    const st = fs.lstatSync(resolved);
    exists = true;
    if (st.isSymbolicLink()) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "stateDir must not be a symbolic link");
    }
    if (!st.isDirectory()) {
      throw new ExecutorStateError("INVALID_STATE_DIR", "stateDir is not a directory");
    }
    assertOwnerUid(st, "stateDir");
    if (!modeIsOwnerOnly(st)) {
      throw new ExecutorStateError("INSECURE_PERMISSIONS", "stateDir must be owner-only (mode 0700)");
    }
    assertWindowsOwnerOnlyDir(resolved);
  } catch (e) {
    if (e instanceof ExecutorStateError) throw e;
    if (!e || e.code !== "ENOENT") {
      throw new ExecutorStateError("INVALID_STATE_DIR", "cannot inspect stateDir");
    }
  }
  if (!exists) {
    if (!createIfMissing) return { exists: false, dir: resolved };
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    if (currentPlatform() === "win32") {
      try {
        winAcl().makeOwnerOnlyDir(resolved);
      } catch {
        throw new ExecutorStateError("INSECURE_PERMISSIONS", "stateDir could not be made owner-only");
      }
    }
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "stateDir must be a real directory");
    }
    try {
      fs.chmodSync(resolved, 0o700);
    } catch {
      /* best-effort */
    }
    const stAfter = fs.lstatSync(resolved);
    assertOwnerUid(stAfter, "stateDir");
    if (!modeIsOwnerOnly(stAfter)) {
      throw new ExecutorStateError("INSECURE_PERMISSIONS", "stateDir must be owner-only (mode 0700)");
    }
    assertWindowsOwnerOnlyDir(resolved);
  }
  return { exists: true, dir: resolved };
}

function readBoundedNoFollowWithStat(
  filePath,
  maxBytes,
  { checkStrictPerms = false, expectDev = null, expectIno = null, maxNlink = 1 } = {},
) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new ExecutorStateError("NOT_A_FILE", "target path is not a regular file");
    }
    if (typeof st.nlink === "number" && (st.nlink < 1 || st.nlink > maxNlink)) {
      throw new ExecutorStateError("HARDLINK_REFUSED", "file must have link count 1");
    }
    assertOwnerUid(st, "file");
    if (checkStrictPerms && !modeIsOwnerOnly(st)) {
      throw new ExecutorStateError("INSECURE_PERMISSIONS", "file must be owner-only (mode 0600)");
    }
    if (expectDev !== null && st.dev !== expectDev) {
      throw new ExecutorStateError("FILE_CHANGED", "file device changed during inspection");
    }
    if (expectIno !== null && st.ino !== expectIno) {
      throw new ExecutorStateError("FILE_CHANGED", "file inode changed during inspection");
    }
    if (st.size > maxBytes) {
      throw new ExecutorStateError("TOO_LARGE", `file exceeds ${maxBytes} bytes`);
    }
    const maxRead = maxBytes + 1;
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(65536, maxRead));
    while (total < maxRead) {
      const n = fs.readSync(fd, scratch, 0, Math.min(scratch.length, maxRead - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) {
      throw new ExecutorStateError("TOO_LARGE", `file exceeds ${maxBytes} bytes`);
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      throw new ExecutorStateError("BOM", "file must not contain a UTF-8 BOM");
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } catch {
      throw new ExecutorStateError("INVALID_UTF8", "file is not valid UTF-8");
    }
    return { text, stat: st };
  } catch (e) {
    if (e instanceof ExecutorStateError) throw e;
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "symbolic links are refused");
    }
    if (e && e.code === "ENOENT") {
      throw new ExecutorStateError("NOT_FOUND", "file not found");
    }
    throw new ExecutorStateError("READ_ERROR", `failed to read file (${e && e.code ? e.code : "io"})`);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function readBoundedNoFollow(filePath, maxBytes, opts = {}) {
  return readBoundedNoFollowWithStat(filePath, maxBytes, opts).text;
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

/**
 * [H-11] Read Linux kernel boot_id (`/proc/sys/kernel/random/boot_id`) so PID reuse after
 * a headless reboot never bricks stale lockfile recovery. Returns `null` on non-Linux hosts.
 */
function readLinuxBootId() {
  if (process.platform !== "linux") return null;
  try {
    const raw = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return raw.length > 0 && raw.length <= 128 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * [H-11] Read Linux process start time (field 22 of `/proc/<pid>/stat`) so PID reuse within
 * the same boot never falsely treats a dead lock holder as alive. Returns `null` on non-Linux
 * hosts or if `/proc/<pid>/stat` is unavailable.
 */
function readLinuxPidStartTime(pid) {
  if (process.platform !== "linux") return null;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 1).trim().split(/\s+/);
    // Field 3 (state) is index 0 -> field 22 (starttime) is index 19.
    const startTime = fields[19];
    return typeof startTime === "string" && /^[0-9]{1,30}$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

/**
 * [E4] The process start time on every platform: Linux keeps the bare `/proc/<pid>/stat` starttime (the form older lock files hold);
 * macOS and Windows use runlock.js `procStart` (`ps -o lstart=` / the PowerShell creation time), and this process's own value is read once
 * (`ownProcStart`). Returns null when it cannot be read: a holder whose start time is unreadable is kept as alive (fail closed).
 */
function readPidStartTime(pid) {
  if (process.platform === "linux") return readLinuxPidStartTime(pid);
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const v = pid === process.pid ? runlock.ownProcStart(pid) : runlock.procStart(pid);
  return typeof v === "string" && v.length > 0 && v.length <= 256 ? v : null;
}

/**
 * [E4] A boot identity: Linux `boot_id`; macOS `kern.bootsessionuuid`; null elsewhere (Windows: the creation time in the start time is
 * enough to tell a reused pid after a reboot).
 */
let darwinBootId;
function readBootId() {
  if (process.platform === "linux") return readLinuxBootId();
  if (process.platform !== "darwin") return null;
  if (darwinBootId === undefined) {
    darwinBootId = null;
    try {
      const r = require("node:child_process").spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5000 });
      const out = r && r.status === 0 ? String(r.stdout).trim() : "";
      if (/^[0-9A-Fa-f-]{8,64}$/.test(out)) darwinBootId = out;
    } catch {
      darwinBootId = null;
    }
  }
  return darwinBootId;
}

/**
 * [H-11] Determine whether a lock payload's holder process is still alive, accounting for
 * Linux `boot_id` changes across reboots and `/proc/<pid>/stat` `starttime` across PID reuse.
 */
function isLockHolderAlive(payload, { bootIdFn = readBootId, pidStartTimeFn = readPidStartTime, isPidAliveFn = isPidAlive } = {}) {
  if (!isPlainObject(payload) || typeof payload.pid !== "number" || !Number.isSafeInteger(payload.pid) || payload.pid <= 0) {
    return false;
  }
  const curBoot = typeof bootIdFn === "function" ? bootIdFn() : null;
  if (typeof payload.boot_id === "string" && payload.boot_id.length > 0 && typeof curBoot === "string" && curBoot.length > 0) {
    if (payload.boot_id !== curBoot) return false;
  }
  if (!isPidAliveFn(payload.pid)) return false;
  if (typeof payload.pid_starttime === "string" && payload.pid_starttime.length > 0 && typeof pidStartTimeFn === "function") {
    const curStart = pidStartTimeFn(payload.pid);
    if (typeof curStart === "string" && curStart.length > 0 && curStart !== payload.pid_starttime) {
      return false;
    }
  }
  return true;
}

function parseLockPayloadObject(text) {
  const parsed = strictParseStateJson(text, MAX_LOCK_BYTES);
  if (
    !parsed.ok ||
    !isPlainObject(parsed.value) ||
    typeof parsed.value.pid !== "number" ||
    !Number.isSafeInteger(parsed.value.pid) ||
    parsed.value.pid <= 0 ||
    typeof parsed.value.nonce !== "string" ||
    !HEX32_RE.test(parsed.value.nonce)
  ) {
    return null;
  }
  return parsed.value;
}

/**
 * [H-11] Acquire the short-lived `.maker-executor.reclaim.lock` with stale-reclaim recovery
 * so a crash while holding `.reclaim.lock` never permanently bricks daemon restarts.
 */
function acquireReclaimLock(dir, acquiredAt, holderIdentity, livenessOpts) {
  const reclaimLockPath = path.join(dir, RECLAIM_LOCK_FILENAME);
  const reclaimNonce = crypto.randomBytes(16).toString("hex");
  const reclaimPayload =
    JSON.stringify({
      pid: process.pid,
      nonce: reclaimNonce,
      acquired_at: acquiredAt,
      ...(holderIdentity.boot_id ? { boot_id: holderIdentity.boot_id } : {}),
      ...(holderIdentity.pid_starttime ? { pid_starttime: holderIdentity.pid_starttime } : {}),
    }) + "\n";

  const tryCreate = () => {
    let fd = null;
    try {
      fd = fs.openSync(
        reclaimLockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0),
        0o600,
      );
      fs.writeFileSync(fd, reclaimPayload, "utf8");
      fs.fsyncSync(fd);
      const st = fs.fstatSync(fd);
      fs.closeSync(fd);
      fd = null;
      return { dev: st.dev, ino: st.ino };
    } catch (e) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      throw e;
    }
  };

  try {
    return { path: reclaimLockPath, ...tryCreate() };
  } catch (e) {
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "reclaim lock path is a symbolic link");
    }
    if (!e || e.code !== "EEXIST") {
      throw new ExecutorStateError("LOCK_HELD", "stale lock reclaim already in progress");
    }
  }

  // Inspect existing reclaim lock and recover if stale (dead holder or expired TTL).
  let rStat;
  try {
    rStat = fs.lstatSync(reclaimLockPath);
  } catch {
    throw new ExecutorStateError("LOCK_HELD", "stale lock reclaim already in progress");
  }
  if (rStat.isSymbolicLink()) {
    throw new ExecutorStateError("SYMLINK_REFUSED", "reclaim lock path is a symbolic link");
  }
  if (!rStat.isFile() || (typeof rStat.nlink === "number" && rStat.nlink !== 1)) {
    throw new ExecutorStateError("LOCK_HELD", "reclaim lock is not a single-link regular file");
  }
  assertOwnerUid(rStat, "reclaim lock");
  if (!modeIsOwnerOnly(rStat)) {
    throw new ExecutorStateError("INSECURE_PERMISSIONS", "reclaim lock must be mode 0600");
  }

  let canReclaimStale = false;
  try {
    const { text } = readBoundedNoFollowWithStat(reclaimLockPath, MAX_LOCK_BYTES, {
      checkStrictPerms: true,
      expectDev: rStat.dev,
      expectIno: rStat.ino,
    });
    const obj = parseLockPayloadObject(text);
    if (obj) {
      if (!isLockHolderAlive(obj, livenessOpts)) {
        canReclaimStale = true;
      } else if (typeof obj.acquired_at === "number" && Number.isSafeInteger(obj.acquired_at) && acquiredAt - obj.acquired_at > RECLAIM_LOCK_TTL_S) {
        // Reclaim lock is strictly short-lived (a few milliseconds); >60s old with dead or wedged holder.
        canReclaimStale = !isLockHolderAlive(obj, livenessOpts);
      }
    } else {
      // Legacy plain-PID reclaim lock (`<pid>\n`) or truncated crash residue.
      const trimmed = text.trim();
      if (/^[1-9][0-9]{0,10}$/.test(trimmed)) {
        const legacyPid = Number(trimmed);
        if (!livenessOpts.isPidAliveFn(legacyPid)) canReclaimStale = true;
      } else {
        const mtimeS = Math.floor(rStat.mtimeMs / 1000);
        if (acquiredAt - mtimeS > RECLAIM_LOCK_TTL_S || Math.floor(Date.now() / 1000) - mtimeS > RECLAIM_LOCK_TTL_S) {
          canReclaimStale = true;
        }
      }
    }
  } catch {
    canReclaimStale = false;
  }

  if (!canReclaimStale) {
    throw new ExecutorStateError("LOCK_HELD", "stale lock reclaim already in progress");
  }

  const rStat2 = fs.lstatSync(reclaimLockPath);
  if (rStat2.isSymbolicLink() || !rStat2.isFile() || rStat2.dev !== rStat.dev || rStat2.ino !== rStat.ino) {
    throw new ExecutorStateError("LOCK_HELD", "reclaim lock changed during stale check");
  }
  try {
    fs.unlinkSync(reclaimLockPath);
  } catch {
    throw new ExecutorStateError("LOCK_HELD", "failed to clear stale reclaim lock");
  }
  try {
    return { path: reclaimLockPath, ...tryCreate() };
  } catch (e2) {
    if (e2 && (e2.code === "ELOOP" || e2.code === "EMLINK")) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "reclaim lock path is a symbolic link");
    }
    throw new ExecutorStateError("LOCK_HELD", "stale lock reclaim already in progress");
  }
}

/**
 * [H-11] If a crash occurred between `linkSync(tmp, lockPath)` and `unlinkSync(tmp)`, `lockPath`
 * has `nlink === 2` with one matching `.maker-executor.lock.<pid>.<hex>.tmp` sibling in `dir`.
 * Only cleans the orphan temp file if it shares `(dev, ino)` AND the lock holder is verified dead.
 */
function tryCleanupOrphanLockHardlink(dir, lockPath, st1, livenessOpts) {
  if (!st1.isFile() || st1.nlink !== 2) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const matches = [];
  for (const name of entries) {
    if (!ORPHAN_LOCK_TMP_RE.test(name)) continue;
    const candidate = path.join(dir, name);
    try {
      const cst = fs.lstatSync(candidate);
      if (
        !cst.isSymbolicLink() &&
        cst.isFile() &&
        cst.dev === st1.dev &&
        cst.ino === st1.ino &&
        modeIsOwnerOnly(cst)
      ) {
        assertOwnerUid(cst, "orphan lock temp");
        matches.push({ path: candidate, stat: cst });
      }
    } catch {
      /* skip non-matching or inaccessible entries */
    }
  }
  if (matches.length !== 1) return false;

  // Verify the lockfile payload is valid and belongs to a dead holder BEFORE unlinking orphan tmp.
  let readRes;
  try {
    readRes = readBoundedNoFollowWithStat(lockPath, MAX_LOCK_BYTES, {
      checkStrictPerms: true,
      expectDev: st1.dev,
      expectIno: st1.ino,
      maxNlink: 2,
    });
  } catch {
    return false;
  }
  const payload = parseLockPayloadObject(readRes.text);
  if (!payload || isLockHolderAlive(payload, livenessOpts)) {
    return false;
  }
  try {
    fs.unlinkSync(matches[0].path);
    fsyncDirBestEffort(dir);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Single-Instance Lockfile

/**
 * Acquire an exclusive, single-instance `0600` lockfile (`<stateDir>/maker-executor.lock`).
 * Created atomically via temp file + `fsyncSync` + `linkSync` so the lockfile is never empty.
 * Refuses symlinks, non-owner/loose permissions, and live locks fail-closed.
 * Explicit stale-PID reclaim is serialized via a stale-reclaimable reclaim lock, verifies
 * `dev` + `ino` + `nlink === 1` (recovering crash-orphan `nlink === 2` temp links from dead
 * holders) + `uid === geteuid()` + `0600` + dead holder (`boot_id` + `pid_starttime` on Linux, macOS and Windows: [E4])
 * immediately before unlink; `release()` verifies `dev`, `ino`, `pid`, and ownership `nonce`.
 */
function acquireExecutorLock(stateDir, opts = {}) {
  const { dir } = ensureSafeStateDir(stateDir, { createIfMissing: true });
  const lockPath = path.join(dir, LOCK_FILENAME);
  const nowFn = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
  const acquiredAt = nowFn();
  if (!Number.isSafeInteger(acquiredAt) || acquiredAt < 0) {
    throw new ExecutorStateError("INVALID_TIME", "lock timestamp must be a non-negative safe integer");
  }
  const bootIdFn = typeof opts.bootIdFn === "function" ? opts.bootIdFn : readBootId;
  const pidStartTimeFn = typeof opts.pidStartTimeFn === "function" ? opts.pidStartTimeFn : readPidStartTime;
  const isPidAliveFn = typeof opts.isPidAliveFn === "function" ? opts.isPidAliveFn : isPidAlive;
  const livenessOpts = { bootIdFn, pidStartTimeFn, isPidAliveFn };

  const curBootId = bootIdFn();
  const curStartTime = pidStartTimeFn(process.pid);
  const holderIdentity = {
    boot_id: typeof curBootId === "string" && curBootId.length > 0 ? curBootId : null,
    pid_starttime: typeof curStartTime === "string" && curStartTime.length > 0 ? curStartTime : null,
  };

  const nonce = crypto.randomBytes(16).toString("hex");
  const payload =
    JSON.stringify({
      pid: process.pid,
      nonce,
      acquired_at: acquiredAt,
      ...(holderIdentity.boot_id ? { boot_id: holderIdentity.boot_id } : {}),
      ...(holderIdentity.pid_starttime ? { pid_starttime: holderIdentity.pid_starttime } : {}),
    }) + "\n";

  // Pre-check symlink before attempting atomic link creation.
  try {
    const pre = fs.lstatSync(lockPath);
    if (pre.isSymbolicLink()) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "lockfile path must not be a symbolic link");
    }
  } catch (e) {
    if (e instanceof ExecutorStateError) throw e;
    if (!e || e.code !== "ENOENT") {
      throw new ExecutorStateError("LOCK_ERROR", "cannot inspect lockfile path");
    }
  }

  // Write payload to exclusive 0600 temp file, fsync, then claim via atomic hard link.
  const claimAtomic = () => {
    const tmpPath = path.join(dir, `.${LOCK_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    const flags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0);
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, flags, 0o600);
      fs.writeFileSync(fd, payload, "utf8");
      fs.fsyncSync(fd);
      const tmpStat = fs.fstatSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.linkSync(tmpPath, lockPath);
      fsyncDirBestEffort(dir);
      return { dev: tmpStat.dev, ino: tmpStat.ino };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
  };

  let lockIdentity = null;
  try {
    lockIdentity = claimAtomic();
  } catch (e) {
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "lockfile path must not be a symbolic link");
    }
    if (!e || e.code !== "EEXIST") {
      throw new ExecutorStateError("LOCK_ERROR", `cannot acquire lockfile (${e && e.code ? e.code : "io"})`);
    }
  }

  if (!lockIdentity) {
    let st;
    try {
      st = fs.lstatSync(lockPath);
    } catch {
      throw new ExecutorStateError("LOCK_HELD", "lockfile exists and could not be inspected");
    }
    if (st.isSymbolicLink()) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "existing lockfile is a symbolic link");
    }
    if (!st.isFile()) {
      throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
    }
    assertOwnerUid(st, "lockfile");
    if (!modeIsOwnerOnly(st)) {
      throw new ExecutorStateError("INSECURE_PERMISSIONS", "existing lockfile must be mode 0600");
    }
    if (opts.allowStaleReclaim !== true) {
      if (typeof st.nlink === "number" && st.nlink !== 1) {
        throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
      }
      throw new ExecutorStateError("LOCK_HELD", "another maker executor instance holds the lockfile");
    }
    if (typeof st.nlink === "number" && st.nlink !== 1 && st.nlink !== 2) {
      throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
    }

    // Serialize stale-PID reclaim across concurrent starters via a stale-reclaimable reclaim lock.
    const reclaimLock = acquireReclaimLock(dir, acquiredAt, holderIdentity, livenessOpts);

    try {
      let st1 = fs.lstatSync(lockPath);
      if (st1.isSymbolicLink()) {
        throw new ExecutorStateError("SYMLINK_REFUSED", "existing lockfile is a symbolic link");
      }
      if (!st1.isFile()) {
        throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
      }
      assertOwnerUid(st1, "lockfile");
      if (!modeIsOwnerOnly(st1)) {
        throw new ExecutorStateError("INSECURE_PERMISSIONS", "existing lockfile must be mode 0600");
      }
      // [H-11] Recover from crash between linkSync(tmp, lockPath) and unlinkSync(tmp).
      if (typeof st1.nlink === "number" && st1.nlink === 2) {
        const cleaned = tryCleanupOrphanLockHardlink(dir, lockPath, st1, livenessOpts);
        if (!cleaned) {
          throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
        }
        st1 = fs.lstatSync(lockPath);
      }
      if (!st1.isFile() || (typeof st1.nlink === "number" && st1.nlink !== 1)) {
        throw new ExecutorStateError("LOCK_HELD", "existing lockfile is not a single-link regular file");
      }
      let readRes;
      try {
        readRes = readBoundedNoFollowWithStat(lockPath, MAX_LOCK_BYTES, {
          checkStrictPerms: true,
          expectDev: st1.dev,
          expectIno: st1.ino,
        });
      } catch (err) {
        if (err instanceof ExecutorStateError && (err.code === "SYMLINK_REFUSED" || err.code === "INSECURE_PERMISSIONS" || err.code === "INSECURE_OWNERSHIP")) {
          throw err;
        }
        throw new ExecutorStateError("LOCK_HELD", "existing lockfile could not be verified as stale");
      }
      const parsedObj = parseLockPayloadObject(readRes.text);
      if (!parsedObj) {
        throw new ExecutorStateError("LOCK_HELD", "existing lockfile payload is malformed; refusing stale reclaim");
      }
      if (isLockHolderAlive(parsedObj, livenessOpts)) {
        throw new ExecutorStateError(
          "LOCK_HELD",
          `maker executor lockfile is held by live process ${parsedObj.pid}`,
        );
      }
      // Verify dev/ino unchanged immediately before unlink.
      const st2 = fs.lstatSync(lockPath);
      if (st2.isSymbolicLink() || !st2.isFile() || st2.dev !== st1.dev || st2.ino !== st1.ino) {
        throw new ExecutorStateError("LOCK_HELD", "lockfile changed before stale reclaim");
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        throw new ExecutorStateError("LOCK_HELD", "failed to unlink stale lockfile");
      }
      try {
        lockIdentity = claimAtomic();
      } catch (e2) {
        if (e2 && (e2.code === "ELOOP" || e2.code === "EMLINK")) {
          throw new ExecutorStateError("SYMLINK_REFUSED", "lockfile path must not be a symbolic link");
        }
        throw new ExecutorStateError("LOCK_HELD", "lost lockfile race during stale reclaim");
      }
    } finally {
      try {
        const rs = fs.lstatSync(reclaimLock.path);
        if (!rs.isSymbolicLink() && rs.isFile() && rs.dev === reclaimLock.dev && rs.ino === reclaimLock.ino) {
          fs.unlinkSync(reclaimLock.path);
        }
      } catch {
        /* ignore */
      }
    }
  }

  let released = false;
  function release() {
    if (released) return;
    released = true;
    try {
      const st = fs.lstatSync(lockPath);
      if (
        st.isSymbolicLink() ||
        !st.isFile() ||
        (typeof st.nlink === "number" && st.nlink !== 1) ||
        st.dev !== lockIdentity.dev ||
        st.ino !== lockIdentity.ino
      ) {
        return;
      }
      const { text } = readBoundedNoFollowWithStat(lockPath, MAX_LOCK_BYTES, {
        checkStrictPerms: true,
        expectDev: lockIdentity.dev,
        expectIno: lockIdentity.ino,
      });
      const parsed = strictParseStateJson(text, MAX_LOCK_BYTES);
      if (
        parsed.ok &&
        isPlainObject(parsed.value) &&
        parsed.value.nonce === nonce &&
        parsed.value.pid === process.pid
      ) {
        const stBefore = fs.lstatSync(lockPath);
        if (!stBefore.isSymbolicLink() && stBefore.dev === lockIdentity.dev && stBefore.ino === lockIdentity.ino) {
          fs.unlinkSync(lockPath);
          fsyncDirBestEffort(dir);
        }
      }
    } catch {
      /* never throw during shutdown cleanup; never unlink unowned lock */
    }
  }

  return { lockPath, nonce, pid: process.pid, acquiredAt, dev: lockIdentity.dev, ino: lockIdentity.ino, release };
}

// ------------------------------------------------------------------ Schema & Validation

function createEmptyExecutorState() {
  return {
    schema: STATE_SCHEMA,
    version: STATE_VERSION,
    quoteMap: {},
    activeSwaps: {},
    fundedSwapIds: {},
    fundedHashlocks: {},
    outflowLedger: {
      high_water_at: 0,
      entries: [],
    },
    takerGuard: null,
    buyCaps: null,
    consecutiveErrors: 0,
    consecutiveQuoteErrors: 0,
    consecutiveSettlementErrors: 0,
    halted: false,
    haltReasons: [],
    processedWrapIds: [],
  };
}

function validateQuoteEntry(qid, entry) {
  if (!QUOTE_ID_RE.test(qid)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `invalid quote_id "${qid}"`);
  }
  checkAllowedKeys(entry, QUOTE_ENTRY_KEYS, `quoteMap[${qid}]`);
  if (typeof entry.d !== "string" || !HEX32_RE.test(entry.d)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].d must be 32 lowercase hex`);
  }
  if (!SIDES.has(entry.side)) throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].side invalid`);
  if (!CHAINS.has(entry.chain)) throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].chain invalid`);
  {
    const why = marketProblem(entry.chain, entry.network, entry.asset);
    if (why) throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}]: ${why}`);
  }
  if (!Number.isInteger(entry.contract_version) || entry.contract_version < 1 || entry.contract_version > 2) {
    throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].contract_version invalid`);
  }
  assertPositiveIntStr(entry.noid_micro, `quoteMap[${qid}].noid_micro`);
  assertPositiveIntStr(entry.quote_units, `quoteMap[${qid}].quote_units`);
  if (entry.min_noid_micro !== undefined && entry.min_noid_micro !== null) {
    assertPositiveIntStr(entry.min_noid_micro, `quoteMap[${qid}].min_noid_micro`);
  }
  if (entry.maker_noid !== undefined && entry.maker_noid !== null) {
    if (typeof entry.maker_noid !== "string" || entry.maker_noid.length === 0 || entry.maker_noid.length > 128) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].maker_noid invalid`);
    }
  }
  if (entry.maker_quote_addr !== undefined && entry.maker_quote_addr !== null) {
    if (
      typeof entry.maker_quote_addr !== "string" ||
      entry.maker_quote_addr.length === 0 ||
      entry.maker_quote_addr.length > 128
    ) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].maker_quote_addr invalid`);
    }
  }
  if (entry.btc_pubkey !== undefined && entry.btc_pubkey !== null) {
    if (typeof entry.btc_pubkey !== "string" || !/^(?:02|03)[0-9a-f]{64}$/.test(entry.btc_pubkey)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].btc_pubkey invalid`);
    }
  }
  if (entry.gas_reserved_wei !== undefined) {
    if (typeof entry.gas_reserved_wei !== "string" || !/^(0|[1-9][0-9]{0,29})$/.test(entry.gas_reserved_wei)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].gas_reserved_wei invalid`);
    }
  }
  if (entry.btc_address !== undefined && entry.btc_address !== null) {
    if (typeof entry.btc_address !== "string" || entry.btc_address.length === 0 || entry.btc_address.length > 128) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].btc_address invalid`);
    }
  }
  if (entry.tier_index !== undefined && entry.tier_index !== null) {
    if (!Number.isInteger(entry.tier_index) || entry.tier_index < 0 || entry.tier_index >= 32) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].tier_index invalid`);
    }
  }
  assertNonNegSafeInt(entry.expires_at, `quoteMap[${qid}].expires_at`);
  assertNonNegSafeInt(entry.created_at, `quoteMap[${qid}].created_at`);
  if (entry.last_created_at !== undefined) {
    assertNonNegSafeInt(entry.last_created_at, `quoteMap[${qid}].last_created_at`);
  }
  if (!Array.isArray(entry.event_ids) || entry.event_ids.length > MAX_QUOTE_EVENT_IDS) {
    throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].event_ids invalid`);
  }
  for (const id of entry.event_ids) {
    if (typeof id !== "string" || !HEX64_RE.test(id)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].event_ids contains invalid event id`);
    }
  }
  if (
    entry.last_closed_event_id !== undefined &&
    entry.last_closed_event_id !== null &&
    (typeof entry.last_closed_event_id !== "string" || !HEX64_RE.test(entry.last_closed_event_id))
  ) {
    throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].last_closed_event_id invalid`);
  }
  if (!QUOTE_STATUSES.has(entry.status)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `quoteMap[${qid}].status invalid`);
  }
  if (entry.snapshot_generated_at !== undefined && entry.snapshot_generated_at !== null) {
    assertNonNegSafeInt(entry.snapshot_generated_at, `quoteMap[${qid}].snapshot_generated_at`);
  }
}

function validateSwapEntry(swapId, entry) {
  if (!HEX64_RE.test(swapId)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `invalid activeSwaps key "${swapId}"`);
  }
  checkAllowedKeys(entry, SWAP_ENTRY_KEYS, `activeSwaps[${swapId}]`);
  if (entry.swap_id !== swapId) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].swap_id mismatch`);
  }
  if (typeof entry.order_d !== "string" || !HEX32_RE.test(entry.order_d)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].order_d invalid`);
  }
  if (typeof entry.quote_id !== "string" || !QUOTE_ID_RE.test(entry.quote_id)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].quote_id invalid`);
  }
  if (!SIDES.has(entry.side)) throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].side invalid`);
  if (!CHAINS.has(entry.chain)) throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].chain invalid`);
  {
    const why = marketProblem(entry.chain, entry.network, entry.asset);
    if (why) throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}]: ${why}`);
  }
  assertPositiveIntStr(entry.fill_noid_micro, `activeSwaps[${swapId}].fill_noid_micro`);
  assertPositiveIntStr(entry.locked_quote_units, `activeSwaps[${swapId}].locked_quote_units`);
  if (typeof entry.taker_pubkey !== "string" || !HEX64_RE.test(entry.taker_pubkey)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].taker_pubkey invalid`);
  }
  if (!ROLES.has(entry.role)) throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].role invalid`);
  if (typeof entry.phase !== "string" || entry.phase.length === 0 || entry.phase.length > 64) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].phase invalid`);
  }
  if (entry.terminal_phase !== null && !TERMINAL_PHASES.has(entry.terminal_phase)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].terminal_phase invalid`);
  }
  if (entry.handover_snapshot !== null) {
    if (!isPlainObject(entry.handover_snapshot)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].handover_snapshot invalid`);
    }
    try {
      HV2.validateHandoverState(entry.handover_snapshot, null, null);
    } catch (e) {
      throw new ExecutorStateError(
        "INVALID_SCHEMA",
        `activeSwaps[${swapId}].handover_snapshot failed validation: ${e ? e.message : "invalid"}`,
      );
    }
  }
  if (entry.order_snapshot !== undefined && entry.order_snapshot !== null && !isPlainObject(entry.order_snapshot)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].order_snapshot invalid`);
  }
  for (const pField of ["session_dir", "swap_file", "bundle_file", "vault_path"]) {
    const val = entry[pField];
    if (val !== null && val !== undefined && (typeof val !== "string" || val.includes("\0"))) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].${pField} invalid`);
    }
  }
  if (entry.swap_file_ready !== undefined && typeof entry.swap_file_ready !== "boolean") {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].swap_file_ready must be boolean`);
  }
  if (entry.hashlock !== null && entry.hashlock !== undefined) {
    normalizeHashlock(entry.hashlock);
  }
  if (entry.contract_root !== undefined && entry.contract_root !== null) {
    if (typeof entry.contract_root !== "string" || entry.contract_root.length === 0 || entry.contract_root.length > 128) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].contract_root invalid`);
    }
  }
  if (typeof entry.funding_intent_recorded !== "boolean") {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].funding_intent_recorded must be boolean`);
  }
  if (entry.funded_txid !== null && (typeof entry.funded_txid !== "string" || entry.funded_txid.length === 0)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].funded_txid invalid`);
  }
  if (typeof entry.counter_lock_recorded !== "boolean") {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].counter_lock_recorded must be boolean`);
  }
  if (
    entry.counter_lock_txid !== null &&
    (typeof entry.counter_lock_txid !== "string" || entry.counter_lock_txid.length === 0)
  ) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].counter_lock_txid invalid`);
  }
  if (entry.eth_from_block !== undefined && entry.eth_from_block !== null) {
    assertNonNegSafeInt(entry.eth_from_block, `activeSwaps[${swapId}].eth_from_block`);
  }
  if (entry.reveal_tx_hash !== undefined && entry.reveal_tx_hash !== null) {
    if (typeof entry.reveal_tx_hash !== "string" || !HEX64_0X_RE.test(entry.reveal_tx_hash)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].reveal_tx_hash invalid`);
    }
  }
  if (entry.counter_sweep_txid !== undefined && entry.counter_sweep_txid !== null) {
    if (typeof entry.counter_sweep_txid !== "string" || entry.counter_sweep_txid.length === 0) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].counter_sweep_txid invalid`);
    }
  }
  for (const bField of [
    "board_stopped",
    "board_released",
    "unstarted_spends_revoked",
    "handover_checked",
    "funding_quarantined",
    "funding_pending_reconciliation",
    "reveal_reverted",
    "reveal_reverted_seen",
    "counter_swept",
  ]) {
    if (entry[bField] !== undefined && typeof entry[bField] !== "boolean") {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].${bField} must be boolean`);
    }
  }
  for (const nField of [
    "reveal_sent_at",
    "reveal_bump_count",
    "reveal_resend_count",
    "held_intent_attempts",
    "held_intent_last_attempt_at",
    "funding_refusal_count",
    "funding_retry_after",
    "funding_expired_retries",
    "operator_attention_at",
    "operator_attention_alerted_at",
    "funding_attempt_at",
  ]) {
    if (entry[nField] !== undefined && entry[nField] !== null) {
      assertNonNegSafeInt(entry[nField], `activeSwaps[${swapId}].${nField}`);
    }
  }
  if (entry.funding_last_expired_txid !== undefined && entry.funding_last_expired_txid !== null) {
    if (typeof entry.funding_last_expired_txid !== "string" || !HEX64_RE.test(entry.funding_last_expired_txid)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].funding_last_expired_txid invalid`);
    }
  }
  if (entry.gas_wei_spent !== undefined && entry.gas_wei_spent !== null && (typeof entry.gas_wei_spent !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(entry.gas_wei_spent))) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].gas_wei_spent must be a decimal wei string`);
  }
  if (entry.funding_attempt_kind !== undefined && entry.funding_attempt_kind !== null && !FUNDING_KINDS.has(entry.funding_attempt_kind)) {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].funding_attempt_kind invalid`);
  }
  for (const tField of ["held_intent_key", "funding_last_refusal", "operator_attention_reason"]) {
    const v = entry[tField];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length > 400 || v.includes("\0"))) {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].${tField} invalid`);
    }
  }
  for (const bF of ["needs_operator_attention", "operator_attention_parked"]) {
    if (entry[bF] !== undefined && typeof entry[bF] !== "boolean") {
      throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].${bF} must be boolean`);
    }
  }
  assertNonNegSafeInt(entry.created_at, `activeSwaps[${swapId}].created_at`);
  assertNonNegSafeInt(entry.updated_at, `activeSwaps[${swapId}].updated_at`);
  if (typeof entry.pre_restart !== "boolean") {
    throw new ExecutorStateError("INVALID_SCHEMA", `activeSwaps[${swapId}].pre_restart must be boolean`);
  }
}

function validateExecutorState(raw) {
  checkAllowedKeys(raw, ROOT_KEYS, "executor state");
  for (const req of REQUIRED_ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, req)) {
      throw new ExecutorStateError("MISSING_KEY", `executor state missing required field "${req}"`);
    }
  }
  if (raw.schema !== STATE_SCHEMA) {
    throw new ExecutorStateError("INVALID_SCHEMA", `unexpected state schema "${String(raw.schema)}"`);
  }
  if (raw.version !== STATE_VERSION) {
    throw new ExecutorStateError("UNSUPPORTED_VERSION", `unexpected state version ${String(raw.version)}`);
  }

  if (!isPlainObject(raw.quoteMap)) throw new ExecutorStateError("INVALID_SCHEMA", "quoteMap must be a plain object");
  for (const qid of Object.getOwnPropertyNames(raw.quoteMap)) {
    if (FORBIDDEN_PROTO_KEYS.has(qid)) throw new ExecutorStateError("PROTOTYPE_POLLUTION", `forbidden quoteMap key "${qid}"`);
    validateQuoteEntry(qid, raw.quoteMap[qid]);
  }

  if (!isPlainObject(raw.activeSwaps)) {
    throw new ExecutorStateError("INVALID_SCHEMA", "activeSwaps must be a plain object");
  }
  for (const sid of Object.getOwnPropertyNames(raw.activeSwaps)) {
    if (FORBIDDEN_PROTO_KEYS.has(sid)) throw new ExecutorStateError("PROTOTYPE_POLLUTION", `forbidden activeSwaps key "${sid}"`);
    validateSwapEntry(sid, raw.activeSwaps[sid]);
  }

  if (!isPlainObject(raw.fundedSwapIds)) {
    throw new ExecutorStateError("INVALID_SCHEMA", "fundedSwapIds must be a plain object");
  }
  for (const sid of Object.getOwnPropertyNames(raw.fundedSwapIds)) {
    if (FORBIDDEN_PROTO_KEYS.has(sid) || !HEX64_RE.test(sid)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `invalid fundedSwapIds key "${sid}"`);
    }
    const rec = raw.fundedSwapIds[sid];
    checkAllowedKeys(rec, FUNDED_SWAP_KEYS, `fundedSwapIds[${sid}]`);
    assertNonNegSafeInt(rec.recorded_at, `fundedSwapIds[${sid}].recorded_at`);
    if (!FUNDING_KINDS.has(rec.kind)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `fundedSwapIds[${sid}].kind invalid`);
    }
    if (rec.txid !== null && (typeof rec.txid !== "string" || rec.txid.length === 0)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `fundedSwapIds[${sid}].txid invalid`);
    }
    if (rec.hashlock !== null && rec.hashlock !== undefined) {
      normalizeHashlock(rec.hashlock);
    }
  }

  if (!isPlainObject(raw.fundedHashlocks)) {
    throw new ExecutorStateError("INVALID_SCHEMA", "fundedHashlocks must be a plain object");
  }
  for (const hl of Object.getOwnPropertyNames(raw.fundedHashlocks)) {
    if (FORBIDDEN_PROTO_KEYS.has(hl) || !HEX64_RE.test(hl)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `invalid fundedHashlocks key "${hl}"`);
    }
    const rec = raw.fundedHashlocks[hl];
    checkAllowedKeys(rec, FUNDED_HASHLOCK_KEYS, `fundedHashlocks[${hl}]`);
    if (typeof rec.swap_id !== "string" || !HEX64_RE.test(rec.swap_id)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `fundedHashlocks[${hl}].swap_id invalid`);
    }
    assertNonNegSafeInt(rec.recorded_at, `fundedHashlocks[${hl}].recorded_at`);
    if (!FUNDING_KINDS.has(rec.kind)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `fundedHashlocks[${hl}].kind invalid`);
    }
    if (rec.txid !== null && (typeof rec.txid !== "string" || rec.txid.length === 0)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `fundedHashlocks[${hl}].txid invalid`);
    }
  }

  checkAllowedKeys(raw.outflowLedger, OUTFLOW_LEDGER_KEYS, "outflowLedger");
  assertNonNegSafeInt(raw.outflowLedger.high_water_at, "outflowLedger.high_water_at");
  if (!Array.isArray(raw.outflowLedger.entries) || raw.outflowLedger.entries.length > MAX_OUTFLOW_ENTRIES) {
    throw new ExecutorStateError("INVALID_SCHEMA", "outflowLedger.entries invalid or too large");
  }
  for (let idx = 0; idx < raw.outflowLedger.entries.length; idx++) {
    const e = raw.outflowLedger.entries[idx];
    checkAllowedKeys(e, OUTFLOW_ENTRY_KEYS, `outflowLedger.entries[${idx}]`);
    if (typeof e.swap_id !== "string" || !HEX64_RE.test(e.swap_id)) {
      throw new ExecutorStateError("INVALID_SCHEMA", `outflowLedger.entries[${idx}].swap_id invalid`);
    }
    assertNonNegSafeInt(e.at, `outflowLedger.entries[${idx}].at`);
    if (!SIDES.has(e.side)) throw new ExecutorStateError("INVALID_SCHEMA", `outflowLedger.entries[${idx}].side invalid`);
    if (!CHAINS.has(e.chain)) throw new ExecutorStateError("INVALID_SCHEMA", `outflowLedger.entries[${idx}].chain invalid`);
    if (typeof e.asset !== "string" || e.asset.length === 0) {
      throw new ExecutorStateError("INVALID_SCHEMA", `outflowLedger.entries[${idx}].asset invalid`);
    }
    assertPositiveIntStr(e.noid_micro, `outflowLedger.entries[${idx}].noid_micro`);
    assertPositiveIntStr(e.quote_units, `outflowLedger.entries[${idx}].quote_units`);
  }

  if (raw.takerGuard !== null && !isPlainObject(raw.takerGuard)) {
    throw new ExecutorStateError("INVALID_SCHEMA", "takerGuard must be null or plain object");
  }
  if (raw.buyCaps !== null && !isPlainObject(raw.buyCaps)) {
    throw new ExecutorStateError("INVALID_SCHEMA", "buyCaps must be null or plain object");
  }
  assertNonNegSafeInt(raw.consecutiveErrors, "consecutiveErrors");
  if (raw.consecutiveQuoteErrors !== undefined) {
    assertNonNegSafeInt(raw.consecutiveQuoteErrors, "consecutiveQuoteErrors");
  }
  if (raw.consecutiveSettlementErrors !== undefined) {
    assertNonNegSafeInt(raw.consecutiveSettlementErrors, "consecutiveSettlementErrors");
  }
  if (typeof raw.halted !== "boolean") {
    throw new ExecutorStateError("INVALID_SCHEMA", "halted must be boolean");
  }
  if (!Array.isArray(raw.haltReasons) || raw.haltReasons.length > MAX_HALT_REASONS) {
    throw new ExecutorStateError("INVALID_SCHEMA", "haltReasons invalid");
  }
  for (const r of raw.haltReasons) {
    if (typeof r !== "string" || r.length > 512) {
      throw new ExecutorStateError("INVALID_SCHEMA", "haltReasons entries must be short strings");
    }
  }
  if (!Array.isArray(raw.processedWrapIds) || raw.processedWrapIds.length > MAX_PROCESSED_WRAP_IDS) {
    throw new ExecutorStateError("INVALID_SCHEMA", "processedWrapIds invalid");
  }
  for (const wid of raw.processedWrapIds) {
    if (typeof wid !== "string" || !HEX64_RE.test(wid)) {
      throw new ExecutorStateError("INVALID_SCHEMA", "processedWrapIds must contain 64-hex event IDs");
    }
  }

  const cloned = JSON.parse(JSON.stringify(raw));
  if (cloned.consecutiveQuoteErrors === undefined) cloned.consecutiveQuoteErrors = 0;
  if (cloned.consecutiveSettlementErrors === undefined) cloned.consecutiveSettlementErrors = 0;
  return cloned;
}

// ------------------------------------------------------------------ Load & Atomic Save

function loadExecutorState(stateDir) {
  const { exists, dir } = ensureSafeStateDir(stateDir, { createIfMissing: false });
  if (!exists) return createEmptyExecutorState();
  const statePath = path.join(dir, STATE_FILENAME);
  let text;
  try {
    text = readBoundedNoFollow(statePath, MAX_STATE_BYTES, { checkStrictPerms: true });
  } catch (e) {
    if (e instanceof ExecutorStateError && e.code === "NOT_FOUND") {
      return createEmptyExecutorState();
    }
    throw e;
  }
  const parsed = strictParseStateJson(text, MAX_STATE_BYTES);
  if (!parsed.ok) {
    throw new ExecutorStateError(parsed.code || "INVALID_JSON", `state file JSON error: ${parsed.reason}`);
  }
  return validateExecutorState(parsed.value);
}

function saveExecutorState(stateDir, state) {
  const { dir } = ensureSafeStateDir(stateDir, { createIfMissing: true });
  const validated = validateExecutorState(state);
  // Compact JSON serialization (no 2-space pretty-print bloat under 4 MiB cap).
  const serialized = JSON.stringify(validated) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES) {
    throw new ExecutorStateError("TOO_LARGE", `serialized state exceeds ${MAX_STATE_BYTES} bytes`);
  }

  const statePath = path.join(dir, STATE_FILENAME);
  try {
    const existing = fs.lstatSync(statePath);
    if (existing.isSymbolicLink()) {
      throw new ExecutorStateError("SYMLINK_REFUSED", "state file path is a symbolic link");
    }
    if (!existing.isFile()) {
      throw new ExecutorStateError("NOT_A_FILE", "state file path is not a regular file");
    }
    assertOwnerUid(existing, "state file");
  } catch (e) {
    if (e instanceof ExecutorStateError) throw e;
    if (!e || e.code !== "ENOENT") {
      throw new ExecutorStateError("STATE_WRITE_FAILED", "cannot inspect existing state file");
    }
  }

  const tmpPath = path.join(
    dir,
    `.${STATE_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, statePath);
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
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    if (e instanceof ExecutorStateError) throw e;
    throw new ExecutorStateError("STATE_WRITE_FAILED", `failed to persist executor state (${e && e.code ? e.code : "io"})`);
  }
  return statePath;
}

/**
 * N-4: explicit operator flow behind `maker-executor-cli.js --clear-halt`. Takes the executor lock (so a running
 * daemon is never edited underneath), clears ONLY the halt latch and the consecutive-error counters, and keeps
 * everything that guards funds exactly as it was: the permanent anti-double-fund tombstones (`fundedSwapIds`,
 * `fundedHashlocks`), the outflow ledger, every active swap (including `funding_quarantined` ones, which stay
 * quarantined) and the processed-wrap set. Returns a summary; writes nothing when the executor is not halted.
 */
function clearExecutorHalt(stateDir, opts = {}) {
  const nowFn = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
  const lock = acquireExecutorLock(stateDir, {
    allowStaleReclaim: opts.allowStaleReclaim === true,
    now: nowFn,
  });
  try {
    const state = loadExecutorState(stateDir);
    const summary = {
      wasHalted: state.halted === true,
      previousReasons: [...state.haltReasons],
      tombstonedSwaps: Object.keys(state.fundedSwapIds).length,
      tombstonedHashlocks: Object.keys(state.fundedHashlocks).length,
      quarantinedSwaps: Object.values(state.activeSwaps).filter((s) => s && s.funding_quarantined === true).length,
      activeSwaps: Object.values(state.activeSwaps).filter((s) => s && s.terminal_phase === null).length,
      cleared: false,
    };
    if (!summary.wasHalted && state.consecutiveErrors === 0 && state.haltReasons.length === 0) {
      return summary;
    }
    state.halted = false;
    state.haltReasons = [];
    state.consecutiveErrors = 0;
    state.consecutiveQuoteErrors = 0;
    state.consecutiveSettlementErrors = 0;
    saveExecutorState(stateDir, state);
    summary.cleared = true;
    return summary;
  } finally {
    lock.release();
  }
}

module.exports = {
  clearExecutorHalt,
  STATE_SCHEMA,
  STATE_VERSION,
  STATE_FILENAME,
  LOCK_FILENAME,
  RECLAIM_LOCK_FILENAME,
  RECLAIM_LOCK_TTL_S,
  MAX_STATE_BYTES,
  MAX_LOCK_BYTES,
  MAX_PROCESSED_WRAP_IDS,
  MAX_HALT_REASONS,
  MAX_OUTFLOW_ENTRIES,
  MAX_QUOTE_EVENT_IDS,
  MAX_TERMINAL_SWAPS_RETAINED,
  CLOSED_QUOTE_RETENTION_S,
  ExecutorStateError,
  MARKET_NETWORKS,
  MARKET_ASSETS,
  EVM_CHAINS,
  isEvmChain,
  marketProblem,
  marketSpec,
  normalizeHashlock,
  strictParseStateJson,
  fsyncDirBestEffort,
  ensureSafeStateDir,
  readBoundedNoFollow,
  isPidAlive,
  readLinuxBootId,
  readLinuxPidStartTime,
  readBootId,
  readPidStartTime,
  modeIsOwnerOnly,
  configurePlatformForTests,
  isLockHolderAlive,
  acquireExecutorLock,
  createEmptyExecutorState,
  validateExecutorState,
  loadExecutorState,
  saveExecutorState,
};
