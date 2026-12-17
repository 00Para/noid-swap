#!/usr/bin/env node
"use strict";
/*
 * Thin CLI entrypoint for the No1d Swap Maker Executor sidecar.
 *
 * Zero external dependencies: uses only Node.js built-ins + `ui/app/lib/*`.
 *
 * Security invariants:
 *   - Fail-closed dry-run default (`live = false` unless `--live` is explicitly passed).
 *   - Strictly refuses secret-bearing CLI flags (`--secret`, `--passphrase`, `--private-key`,
 *     `--nostr-secret`, `--spending-secret`, `--key`, including `--flag=value` forms).
 *   - Reads Nostr maker signing key ONLY from a `0600` non-symlink, single-link, owner-owned
 *     file (`NO1D_MAKER_NOSTR_SECRET_FILE`) or an environment variable
 *     (`NO1D_MAKER_NOSTR_SECRET_ENV` / `NO1D_MAKER_NOSTR_SECRET`), always zeroing key buffers
 *     in `finally` and on startup/shutdown failures.
 *   - Config files enforce `O_NOFOLLOW`, regular file, `nlink === 1`, `uid === geteuid()`,
 *     `0600` (`(mode & 0o077) === 0`), and bounded chunked read.
 *   - `allowSimulatedQuotesInLive` is NEVER exposed on CLI or config files.
 *   - Polling uses a non-overlapping chained `setTimeout` scheduled only after each cycle ends.
 */

const fs = require("node:fs");
const path = require("node:path");

const note = require("./board/note");
const { RelayPool } = require("./board/relay");
const ob = require("./orderbook");
const { MakerExecutor, createCliAdapters, acknowledgeParkedSwap, PRESETS } = require("./maker-executor");
const { ExecutorStateError, strictParseStateJson, clearExecutorHalt } = require("./maker-executor-state");

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_KEYFILE_BYTES = 256;
const DEFAULT_POLL_MS = 5000;
const MIN_POLL_MS = 250;
const MAX_POLL_MS = 300_000;

const FORBIDDEN_SECRET_FLAGS = Object.freeze([
  "--secret",
  "--passphrase",
  "--private-key",
  "--nostr-secret",
  "--spending-secret",
  "--key",
  "--privkey",
  "--mnemonic",
  "--seed",
  "--nsec",
]);

const FORBIDDEN_SECRET_FLAG_SET = new Set(FORBIDDEN_SECRET_FLAGS);

const ALLOWED_CONFIG_KEYS = new Set([
  "quotesFile",
  "stateDir",
  "sessionsDir",
  "preset",
  "pollMs",
  "relays",
  "allowProduction",
  "allowStaleReclaim",
  "autoSweepEth",
  "vaultPath",
  "addresses",
  "limits",
  "takerGuardConfig",
  "buyCapConfig",
  "powBits",
  "minTakePowBits",
  "minWrapPowBits",
  "maxInFlightWraps",
  "maxDeclinesPerMinute",
  "acceptValidS",
  "hcLeadMax",
  "cli",
]);

// [LOW-2] Explicit allowlists for nested config objects (fail closed on unknown/typo keys).
const ALLOWED_CLI_KEYS = new Set([
  "swapCliBin",
  "nodeBin",
  "ethLiveScript",
  "solLiveScript",
  "noidRpc",
  "noidRpc2",
  "noidFixture",
  "noidFixture2",
  "submitRpcs",
  "ethRpc",
  "ethRpc2",
  "ethFixture",
  "ethFixture2",
  "ethFromBlock",
  "solRpc",
  "solRpc2",
  "solFixture",
  "solFixture2",
  "singleNodeOk",
  "requireDualNode",
  "allowZeroPeers",
  "allowTestnet",
  "allowPreV21",
  "allowPlainHttp",
  "transport",
  "curlPath",
  "rpcTimeoutS",
  "spendingWallet",
  "vaultPath",
  "passphraseEnvName",
  "feeEstimateMicronoid",
  "ethKeyFile",
  "solKeyFile",
  "ethMaxFeeGwei",
  "ethGasPriceGwei",
  "ethPriorityFeeGwei",
  "ethSweepTo",
  "ethMinGasReserveWei",
  "ethMarginS",
  "aliceNoid",
  "bobNoid",
  "bobSender",
  "ethAliceReceiver",
  "solAliceReceiver",
  "pinnedPrograms",
  "hCreate",
  "timeoutMs",
  "timeouts",
]);

const ALLOWED_CLI_TIMEOUT_KEYS = new Set(["read", "prove", "broadcast"]);

const ALLOWED_LIMITS_KEYS = new Set([
  "maxSwapNoidMicro",
  "maxSwapQuoteUnitsByAsset",
  "maxHourlyNoidOutflowMicro",
  "maxDailyNoidOutflowMicro",
  "maxHourlyQuoteOutflowByAsset",
  "maxDailyQuoteOutflowByAsset",
  "maxConcurrentSwaps",
  "maxOpenQuotes",
  "maxQuoteAgeS",
  "maxConsecutiveErrors",
]);

const ALLOWED_ADDRESSES_KEYS = new Set([
  "makerNoid",
  "noid",
  "ethAddress",
  "solAddress",
  "btcAddress",
  "btcPubkey",
  "quoteAddresses",
]);

// `maxInFlight` is the canonical key (it is the exact option name `TakerGuard` reads).
// `maxInFlightPerTaker` is a legacy alias that older templates used; it is normalized to
// `maxInFlight` at load time (setting both is rejected). Anything else is an unknown key.
const ALLOWED_TAKER_GUARD_KEYS = new Set([
  "maxInFlight",
  "maxInFlightPerTaker",
  "maxTakers",
  "cooldownScheduleS",
]);

const ALLOWED_BUY_CAP_KEYS = new Set([
  "maxSingleBuyNoidMicro",
  "maxDailyBuyNoidMicro",
  "windowS",
  "maxEntries",
]);

const USAGE = [
  "Usage: node ui/app/lib/maker-executor-cli.js [options]",
  "",
  "Options:",
  "  --config FILE                   JSON configuration file (mode 0600)",
  "  --quotes-file FILE              Path to swap-cli maker --quotes-out JSON",
  "  --state-dir DIR                 State & lockfile directory (created 0700)",
  "  --live                          Enable live signing/publishing/funding (default: dry-run)",
  "  --once                          Run one poll + settlement tick cycle and exit",
  "  --clear-halt                    Clear the halt latch + error counters in --state-dir and exit; keeps every",
  "                                  funding tombstone, the outflow ledger and quarantined swaps (needs the lock)",
  "  --ack-attention SWAP_ID         Close a swap PARKED for an operator (COLD_RECOVERY_REQUIRED) as `recovered`, after the",
  "                                  funds were recovered by hand, and exit. SWAP_ID: 12-64 lower-case hex (the alert prints 12).",
  "                                  Stop the daemon first (needs the lock). Refuses swaps that are not parked.",
  "  --preset standard|miner-auto-sell  Operating preset (default: standard)",
  "  --poll-ms N                     Poll interval in milliseconds (default: 5000)",
  "  --json                          Emit structured JSON output lines",
  "  --help                          Print this help text",
  "",
  "Stale lock: unlike the library default, this headless daemon RECLAIMS a lockfile whose holder is provably dead",
  "  (pid gone, or a different boot_id / process start time). A live holder is never reclaimed. Set",
  "  config.allowStaleReclaim = false to require manual removal of a stale lockfile instead.",
  "",
  "Secrets (NEVER passed on argv):",
  "  NO1D_MAKER_NOSTR_SECRET_FILE    Path to a 0600 non-symlink file with 64-hex secret",
  "  NO1D_MAKER_NOSTR_SECRET_ENV     Name of env var containing 64-hex secret",
].join("\n");

class CliArgError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CliArgError";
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

function assertFileUid(st, code, label) {
  if (typeof process.geteuid === "function" && typeof st.uid === "number") {
    if (st.uid !== process.geteuid()) {
      throw new CliArgError(code, `${label} must be owned by the current user`);
    }
  }
}

function readStrictOwnerFile(filePath, maxBytes, errCodes, label) {
  let fd = null;
  const chunks = [];
  let scratch = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new CliArgError(errCodes.invalid, `${label} must be a regular file`);
    }
    if (typeof st.nlink === "number" && st.nlink !== 1) {
      throw new CliArgError(errCodes.invalid, `${label} must have link count 1`);
    }
    assertFileUid(st, errCodes.perms, label);
    // [E5] POSIX mode bits; on Windows the parent folder's access list (the file inherits it).
    if (!require("./maker-executor-state").modeIsOwnerOnly(st)) {
      throw new CliArgError(errCodes.perms, `${label} must be owner-only (mode 0600; no group/world access)`);
    }
    if (process.platform === "win32") {
      try {
        require("./maker-executor-state").ensureSafeStateDir(require("path").dirname(require("path").resolve(filePath)), { createIfMissing: false });
      } catch {
        throw new CliArgError(errCodes.perms, `${label} must sit in an owner-only folder (Windows access list)`);
      }
    }
    if (st.size === 0 || st.size > maxBytes) {
      throw new CliArgError(errCodes.invalid, `${label} size is out of bounds`);
    }
    const maxRead = maxBytes + 1;
    let total = 0;
    scratch = Buffer.allocUnsafe(Math.min(65536, maxRead));
    while (total < maxRead) {
      const n = fs.readSync(fd, scratch, 0, Math.min(scratch.length, maxRead - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total === 0 || total > maxBytes) {
      throw new CliArgError(errCodes.invalid, `${label} size exceeds limit`);
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return buf;
  } catch (e) {
    for (const c of chunks) c.fill(0);
    if (e instanceof CliArgError) throw e;
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) {
      throw new CliArgError("SYMLINK_REFUSED", `${label} must not be a symbolic link`);
    }
    throw new CliArgError(errCodes.invalid, `failed to read ${label} (${e && e.code ? e.code : "io"})`);
  } finally {
    if (scratch) scratch.fill(0);
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Strictly parse CLI arguments. Refuses secret-bearing flags and unknown flags fail-closed.
 * Defaults to `live: false` (dry-run).
 */
function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new CliArgError("INVALID_ARGV", "argv must be an array of strings");
  }
  const out = {
    config: null,
    quotesFile: null,
    stateDir: null,
    live: false,
    once: false,
    clearHalt: false,
    ackAttention: null,
    preset: "standard",
    pollMs: DEFAULT_POLL_MS,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    const eqIdx = raw.indexOf("=");
    const flagName = (eqIdx >= 0 ? raw.slice(0, eqIdx) : raw).toLowerCase();
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : null;

    if (FORBIDDEN_SECRET_FLAG_SET.has(flagName)) {
      throw new CliArgError(
        "FORBIDDEN_SECRET_FLAG",
        `Refusing secret-bearing CLI flag "${flagName}". Supply secrets via NO1D_MAKER_NOSTR_SECRET_FILE (0600) or NO1D_MAKER_NOSTR_SECRET_ENV.`,
      );
    }

    const needValue = (name) => {
      if (inlineVal !== null) {
        if (inlineVal.length === 0) throw new CliArgError("MISSING_VALUE", `${name} requires a non-empty value`);
        return inlineVal;
      }
      const next = argv[++i];
      if (next === undefined || String(next).startsWith("-")) {
        throw new CliArgError("MISSING_VALUE", `${name} requires a value`);
      }
      return String(next);
    };

    switch (flagName) {
      case "--help":
      case "-h":
        if (inlineVal !== null) throw new CliArgError("UNEXPECTED_VALUE", `${flagName} takes no value`);
        out.help = true;
        break;
      case "--live":
        if (inlineVal !== null) throw new CliArgError("UNEXPECTED_VALUE", "--live takes no value");
        out.live = true;
        break;
      case "--once":
        if (inlineVal !== null) throw new CliArgError("UNEXPECTED_VALUE", "--once takes no value");
        out.once = true;
        break;
      case "--clear-halt":
        if (inlineVal !== null) throw new CliArgError("UNEXPECTED_VALUE", "--clear-halt takes no value");
        out.clearHalt = true;
        break;
      case "--json":
        if (inlineVal !== null) throw new CliArgError("UNEXPECTED_VALUE", "--json takes no value");
        out.json = true;
        break;
      case "--ack-attention": {
        const val = needValue("--ack-attention");
        if (!/^[0-9a-f]{12,64}$/.test(val)) {
          throw new CliArgError("INVALID_SWAP_ID", "--ack-attention needs a swap id: 12 to 64 lower-case hex characters");
        }
        out.ackAttention = val;
        break;
      }
      case "--config":
        out.config = needValue("--config");
        break;
      case "--quotes-file":
        out.quotesFile = needValue("--quotes-file");
        break;
      case "--state-dir":
        out.stateDir = needValue("--state-dir");
        break;
      case "--preset": {
        const val = needValue("--preset");
        if (!PRESETS.includes(val)) {
          throw new CliArgError("INVALID_PRESET", `--preset must be one of: ${PRESETS.join(", ")}`);
        }
        out.preset = val;
        break;
      }
      case "--poll-ms": {
        const val = needValue("--poll-ms");
        if (!/^[1-9][0-9]{0,8}$/.test(val)) {
          throw new CliArgError("INVALID_POLL_MS", "--poll-ms must be a positive integer");
        }
        const n = Number(val);
        if (!Number.isSafeInteger(n) || n < MIN_POLL_MS || n > MAX_POLL_MS) {
          throw new CliArgError("INVALID_POLL_MS", `--poll-ms must be between ${MIN_POLL_MS} and ${MAX_POLL_MS}`);
        }
        out.pollMs = n;
        break;
      }
      default:
        throw new CliArgError("UNKNOWN_FLAG", `Unknown CLI option "${raw}"`);
    }
  }

  return out;
}

/**
 * Load the maker Nostr secret key strictly from a `0600` non-symlink, single-link, owner-owned
 * keyfile (`NO1D_MAKER_NOSTR_SECRET_FILE`) or an environment variable
 * (`NO1D_MAKER_NOSTR_SECRET_ENV` or `NO1D_MAKER_NOSTR_SECRET`).
 * Returns a 32-byte Buffer (caller MUST zero on shutdown) or `null` when not configured.
 */
function loadNostrSecretFromEnvOrFile(env = process.env, { scrubEnv = env === process.env } = {}) {
  const filePath =
    env && typeof env.NO1D_MAKER_NOSTR_SECRET_FILE === "string"
      ? env.NO1D_MAKER_NOSTR_SECRET_FILE.trim()
      : "";

  if (filePath) {
    if (filePath.includes("\0")) {
      throw new CliArgError("INVALID_SECRET_FILE", "NO1D_MAKER_NOSTR_SECRET_FILE contains NUL byte");
    }
    let rawBuf = null;
    try {
      rawBuf = readStrictOwnerFile(
        filePath,
        MAX_KEYFILE_BYTES,
        { invalid: "INVALID_SECRET_FILE", perms: "INSECURE_SECRET_PERMISSIONS" },
        "Nostr secret keyfile",
      );
      const hex = rawBuf.toString("utf8").trim();
      return note.secretBytes(hex);
    } finally {
      if (rawBuf) rawBuf.fill(0);
    }
  }

  const envVarName =
    env && typeof env.NO1D_MAKER_NOSTR_SECRET_ENV === "string"
      ? env.NO1D_MAKER_NOSTR_SECRET_ENV.trim()
      : "";
  if (envVarName) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(envVarName)) {
      throw new CliArgError("INVALID_SECRET_ENV", "NO1D_MAKER_NOSTR_SECRET_ENV must be a valid env var identifier");
    }
    const val = typeof env[envVarName] === "string" ? env[envVarName].trim() : "";
    if (!val) {
      throw new CliArgError("MISSING_SECRET", `environment variable ${envVarName} is empty`);
    }
    try {
      return note.secretBytes(val);
    } finally {
      // [H-8] Immediately scrub secret from process.env after copying into owned Buffer.
      if (scrubEnv) {
        try {
          delete env[envVarName];
        } catch {
          /* ignore */
        }
      }
    }
  }

  const direct =
    env && typeof env.NO1D_MAKER_NOSTR_SECRET === "string" ? env.NO1D_MAKER_NOSTR_SECRET.trim() : "";
  if (direct) {
    try {
      return note.secretBytes(direct);
    } finally {
      if (scrubEnv) {
        try {
          delete env.NO1D_MAKER_NOSTR_SECRET;
        } catch {
          /* ignore */
        }
      }
    }
  }

  return null;
}

function validateNestedObjectKeys(obj, allowed, label) {
  if (!isPlainObject(obj)) {
    throw new CliArgError("INVALID_CONFIG_JSON", `config.${label} must be a plain object`);
  }
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(k)) {
      throw new CliArgError("UNKNOWN_CONFIG_KEY", `unexpected config field "${label}.${k}"`);
    }
  }
}

/**
 * Map the config-file spelling onto the options `TakerGuard` actually reads and range-check them
 * at load time, so a bad value fails the config instead of crashing later (or being ignored).
 */
function normalizeTakerGuardConfig(raw) {
  const out = { ...raw };
  if (out.maxInFlightPerTaker !== undefined) {
    if (out.maxInFlight !== undefined) {
      throw new CliArgError(
        "INVALID_CONFIG_JSON",
        'config.takerGuardConfig: set only "maxInFlight" ("maxInFlightPerTaker" is a legacy alias)',
      );
    }
    out.maxInFlight = out.maxInFlightPerTaker;
    delete out.maxInFlightPerTaker;
  }
  const checkInt = (key, lo, hi) => {
    if (out[key] === undefined) return;
    if (!Number.isSafeInteger(out[key]) || out[key] < lo || out[key] > hi) {
      throw new CliArgError(
        "INVALID_CONFIG_JSON",
        `config.takerGuardConfig.${key} must be an integer between ${lo} and ${hi}`,
      );
    }
  };
  checkInt("maxInFlight", 1, 64);
  checkInt("maxTakers", 1, 100_000);
  if (out.cooldownScheduleS !== undefined) {
    const a = out.cooldownScheduleS;
    if (!Array.isArray(a) || a.length === 0 || !a.every((x) => Number.isSafeInteger(x) && x > 0)) {
      throw new CliArgError(
        "INVALID_CONFIG_JSON",
        "config.takerGuardConfig.cooldownScheduleS must be a non-empty list of positive integers",
      );
    }
  }
  return out;
}

/**
 * Strictly load a JSON config file: enforces `O_NOFOLLOW`, regular file, `nlink === 1`,
 * `uid === geteuid()`, `0600` (`(mode & 0o077) === 0`), bounded chunked read, and strict
 * duplicate-key & nested allowlist validation.
 */
function loadConfigFile(configPath) {
  if (typeof configPath !== "string" || !configPath || configPath.includes("\0")) {
    throw new CliArgError("INVALID_CONFIG_PATH", "config path must be a non-empty string");
  }
  const buf = readStrictOwnerFile(
    configPath,
    MAX_CONFIG_BYTES,
    { invalid: "INVALID_CONFIG_FILE", perms: "INSECURE_CONFIG_PERMISSIONS" },
    "config file",
  );
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new CliArgError("INVALID_CONFIG_JSON", "config file is not valid UTF-8");
  }
  const parsed = strictParseStateJson(text, MAX_CONFIG_BYTES);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    throw new CliArgError("INVALID_CONFIG_JSON", `invalid config JSON: ${parsed.reason || "expected object"}`);
  }
  const cfg = parsed.value;
  for (const k of Object.getOwnPropertyNames(cfg)) {
    if (!ALLOWED_CONFIG_KEYS.has(k)) {
      throw new CliArgError("UNKNOWN_CONFIG_KEY", `unexpected config field "${k}"`);
    }
  }
  // [LOW-2] Validate all nested config objects against explicit key allowlists.
  if (cfg.cli !== undefined) {
    validateNestedObjectKeys(cfg.cli, ALLOWED_CLI_KEYS, "cli");
    if (cfg.cli.timeouts !== undefined) {
      validateNestedObjectKeys(cfg.cli.timeouts, ALLOWED_CLI_TIMEOUT_KEYS, "cli.timeouts");
    }
  }
  if (cfg.limits !== undefined) {
    validateNestedObjectKeys(cfg.limits, ALLOWED_LIMITS_KEYS, "limits");
  }
  if (cfg.addresses !== undefined) {
    validateNestedObjectKeys(cfg.addresses, ALLOWED_ADDRESSES_KEYS, "addresses");
    if (cfg.addresses.quoteAddresses !== undefined && !isPlainObject(cfg.addresses.quoteAddresses)) {
      throw new CliArgError("INVALID_CONFIG_JSON", "config.addresses.quoteAddresses must be a plain object");
    }
  }
  if (cfg.takerGuardConfig !== undefined) {
    validateNestedObjectKeys(cfg.takerGuardConfig, ALLOWED_TAKER_GUARD_KEYS, "takerGuardConfig");
    cfg.takerGuardConfig = normalizeTakerGuardConfig(cfg.takerGuardConfig);
  }
  if (cfg.buyCapConfig !== undefined) {
    validateNestedObjectKeys(cfg.buyCapConfig, ALLOWED_BUY_CAP_KEYS, "buyCapConfig");
  }
  return cfg;
}

async function runCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  const args = parseCliArgs(argv);

  if (args.help) {
    stdout.write(USAGE + "\n");
    return { code: 0, help: true };
  }

  const fileCfg = args.config ? loadConfigFile(args.config) : {};
  const stateDir = args.stateDir || fileCfg.stateDir;
  const quotesFile = args.quotesFile || fileCfg.quotesFile;
  const hasCliPreset = argv.some((a) => {
    const lower = String(a).toLowerCase();
    return lower === "--preset" || lower.startsWith("--preset=");
  });
  const hasCliPollMs = argv.some((a) => {
    const lower = String(a).toLowerCase();
    return lower === "--poll-ms" || lower.startsWith("--poll-ms=");
  });
  const preset = hasCliPreset ? args.preset : fileCfg.preset || args.preset;
  if (!PRESETS.includes(preset)) {
    throw new CliArgError("INVALID_PRESET", `preset must be one of: ${PRESETS.join(", ")}`);
  }
  const pollMs = hasCliPollMs ? args.pollMs : fileCfg.pollMs !== undefined ? fileCfg.pollMs : args.pollMs;
  if (!Number.isSafeInteger(pollMs) || pollMs < MIN_POLL_MS || pollMs > MAX_POLL_MS) {
    throw new CliArgError("INVALID_POLL_MS", `pollMs must be an integer between ${MIN_POLL_MS} and ${MAX_POLL_MS}`);
  }

  if (!stateDir) {
    throw new CliArgError("MISSING_STATE_DIR", "--state-dir (or config.stateDir) is required");
  }
  // N-9: a headless daemon has nobody to delete a stale lockfile after a crash or reboot. `acquireExecutorLock` only
  // reclaims when the recorded holder is PROVABLY dead (pid gone, boot_id changed, or process start time changed), so
  // the safe default for the CLI is to reclaim; `allowStaleReclaim: false` in the config opts out.
  const allowStaleReclaim = fileCfg.allowStaleReclaim !== false;

  if (args.ackAttention !== null) {
    // N-12: explicit operator flow for a parked (COLD_RECOVERY_REQUIRED) swap. Needs neither quotes nor secrets.
    if (args.live || args.once || args.clearHalt) {
      throw new CliArgError("INVALID_COMBINATION", "--ack-attention cannot be combined with --live, --once or --clear-halt");
    }
    const detail = acknowledgeParkedSwap(path.resolve(stateDir), args.ackAttention, {
      allowStaleReclaim,
      takerGuardConfig: fileCfg.takerGuardConfig,
    });
    const line = { event: "attention_acknowledged", detail };
    stdout.write(args.json ? JSON.stringify(line) + "\n" : `[maker-executor] attention_acknowledged: ${JSON.stringify(detail)}\n`);
    return { code: 0, ackAttention: detail };
  }
  if (args.clearHalt) {
    // N-4: explicit operator flow. Needs neither quotes nor secrets; takes the executor lock; preserves tombstones.
    if (args.live || args.once) {
      throw new CliArgError("INVALID_COMBINATION", "--clear-halt cannot be combined with --live or --once");
    }
    const summary = clearExecutorHalt(path.resolve(stateDir), { allowStaleReclaim });
    const line = { event: "halt_cleared", detail: summary };
    stdout.write(args.json ? JSON.stringify(line) + "\n" : `[maker-executor] halt_cleared: ${JSON.stringify(summary)}\n`);
    return { code: 0, clearHalt: summary };
  }
  if (!quotesFile) {
    throw new CliArgError("MISSING_QUOTES_FILE", "--quotes-file (or config.quotesFile) is required");
  }

  let secretBuf = null;
  try {
    secretBuf = loadNostrSecretFromEnvOrFile(env, { scrubEnv: true });
  } catch (e) {
    if (args.live) throw e;
    secretBuf = null;
  }

  if (args.live && !secretBuf) {
    throw new CliArgError(
      "SECRET_REQUIRED",
      "--live requires NO1D_MAKER_NOSTR_SECRET_FILE (0600) or NO1D_MAKER_NOSTR_SECRET_ENV",
    );
  }

  let pool = null;
  let executor = null;
  try {
    if (args.live) {
      const urls = Array.isArray(fileCfg.relays) && fileCfg.relays.length > 0 ? fileCfg.relays : [...ob.RELAYS];
      pool = new RelayPool({ urls, fetchInfo: null });
    }

    const effectiveVaultPath =
      (fileCfg.cli && fileCfg.cli.vaultPath) || fileCfg.vaultPath || null;
    const adapters = createCliAdapters({
      ...(fileCfg.cli || {}),
      vaultPath: effectiveVaultPath,
      addresses: fileCfg.addresses || {},
      live: args.live,
    });
    // [H-10] In --live mode, never fall back to uncapped default limits; require explicit caps.
    const limits = isPlainObject(fileCfg.limits)
      ? fileCfg.limits
      : args.live
        ? {}
        : { maxSwapNoidMicro: "100000000" };

    executor = new MakerExecutor({
      live: args.live,
      preset,
      stateDir: path.resolve(stateDir),
      sessionsDir: fileCfg.sessionsDir ? path.resolve(fileCfg.sessionsDir) : undefined,
      quotesFile: path.resolve(quotesFile),
      nostrSecret: secretBuf,
      addresses: fileCfg.addresses || {},
      limits,
      takerGuardConfig: fileCfg.takerGuardConfig,
      buyCapConfig: fileCfg.buyCapConfig,
      allowProduction: fileCfg.allowProduction === true,
      allowStaleReclaim,
      autoSweepEth: fileCfg.autoSweepEth === true,
      vaultPath: effectiveVaultPath,
      powBits: fileCfg.powBits,
      minTakePowBits: fileCfg.minTakePowBits,
      minWrapPowBits: fileCfg.minWrapPowBits,
      maxInFlightWraps: fileCfg.maxInFlightWraps,
      maxDeclinesPerMinute: fileCfg.maxDeclinesPerMinute,
      acceptValidS: fileCfg.acceptValidS,
      hcLeadMax: fileCfg.hcLeadMax,
      relay: pool,
      adapters,
      // NEVER allow simulated quotes in live mode via CLI.
      allowSimulatedQuotesInLive: false,
    });
  } finally {
    // Always zero local secretBuf even if construction throws.
    if (secretBuf) secretBuf.fill(0);
  }

  // Register sanitized error listener before start() so async relay handler errors never crash uncaught.
  executor.on("error", (err) => {
    const safeMsg = ob.sanitizeDisplayText(err && err.message ? String(err.message) : "executor error", 200);
    stderr.write(`executor error: ${safeMsg}\n`);
  });

  const emitLine = (obj) => {
    if (args.json) {
      stdout.write(JSON.stringify(obj) + "\n");
    } else {
      stdout.write(`[maker-executor ${executor.mode}] ${obj.event}: ${JSON.stringify(obj.detail || {})}\n`);
    }
  };

  try {
    if (pool) pool.start();
    await executor.start();
  } catch (e) {
    try {
      await executor.stop({ withdrawQuotes: false });
    } catch {
      /* ignore */
    }
    if (pool) pool.stop();
    throw e;
  }

  emitLine({ event: "started", detail: executor.status() });

  const runCycle = async () => {
    const tickRes = await executor.tickActiveSwaps();
    const pollRes = await executor.pollQuotes();
    emitLine({ event: "cycle", detail: { tick: tickRes, poll: pollRes } });
    return { tick: tickRes, poll: pollRes };
  };

  if (args.once) {
    try {
      const res = await runCycle();
      return { code: 0, ...res };
    } finally {
      await executor.stop({ withdrawQuotes: false });
      if (pool) pool.stop();
    }
  }

  let shuttingDown = false;
  let timer = null;
  let inFlightCycle = null;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    emitLine({ event: "shutdown", detail: { signal } });
    if (inFlightCycle) {
      try {
        await inFlightCycle;
      } catch {
        /* ignore */
      }
    }
    try {
      await executor.stop({ withdrawQuotes: args.live });
    } catch (e) {
      stderr.write(`shutdown error: ${ob.sanitizeDisplayText(e ? e.message : "unknown", 200)}\n`);
    } finally {
      if (pool) pool.stop();
    }
  };

  return new Promise((resolve) => {
    const onSignal = (sig) => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      shutdown(sig).then(() => resolve({ code: 0, signal: sig }));
    };
    const onSigInt = () => onSignal("SIGINT");
    const onSigTerm = () => onSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    // Non-overlapping chained setTimeout: next cycle is scheduled ONLY after current cycle completes.
    const scheduleNext = () => {
      if (shuttingDown) return;
      timer = setTimeout(loopStep, pollMs);
    };
    const loopStep = () => {
      if (shuttingDown) return;
      timer = null;
      inFlightCycle = runCycle()
        .catch((err) => {
          stderr.write(`cycle error: ${ob.sanitizeDisplayText(err ? err.message : "unknown", 200)}\n`);
        })
        .finally(() => {
          inFlightCycle = null;
          scheduleNext();
        });
    };
    loopStep();
  });
}

if (require.main === module) {
  runCli().then(
    (res) => process.exit(res && typeof res.code === "number" ? res.code : 0),
    (err) => {
      const code = err instanceof CliArgError || err instanceof ExecutorStateError ? err.code : "ERROR";
      process.stderr.write(`error [${code}]: ${err ? err.message : "unknown"}\n`);
      process.exit(1);
    },
  );
}

module.exports = {
  USAGE,
  FORBIDDEN_SECRET_FLAGS,
  CliArgError,
  parseCliArgs,
  loadNostrSecretFromEnvOrFile,
  loadConfigFile,
  runCli,
};
