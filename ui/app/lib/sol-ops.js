"use strict";
/*
 * Solana (`SOL`, SPL `USDC`, SPL `USDT`) swap operations & CLI/live orchestration backend.
 *
 * Strictly zero-secret-leakage and fail-closed:
 *   - `sol-mainnet` ALWAYS fails closed while `SOL_PINNED_PROGRAMS.mainnet === null` (caller
 *     `programId` overrides never bypass this check).
 *   - `sol-devnet` and `sol-rehearsal` ONLY allow `sol` and `usdc` (never `usdt`).
 *   - Custom mints and Token-2022 (`TokenzQd...`) are rejected.
 *   - Swap paths are strictly contained inside `realpath(solDir)` via `containSolSwapPath`
 *     with `lstatSync` symlink refusal and strict filename regex.
 *   - `.sol.json` reads return only allowlisted public metadata (never `sealed_secret`,
 *     `revealed_secret_hex`, `sol_key.sealed`, or `opening_hex`), verified via `secrets.redactDeep`.
 *   - Zero secrets in `argv`, zero `shell: true`, passphrase passed ONLY via child `env.SWAP_PASSPHRASE`
 *     to `swap-cli` (never to `live.js`).
 *   - `live.js claim` uses `0700` temp dir + `0600` temp file piped from `swap-cli sol secret`
 *     Buffer chunks (never JS strings) + `live.js claim --key-stdin --secret-file`, with
 *     zero-byte overwrite + `fsyncSync` + `unlinkSync` + `rmdirSync` in `finally`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");

const secrets = require("./secrets");
const solInvitation = require("./sol-invitation");
const NR = require("./noidremote");
const qr = require("./qr");
const { decodeBech32m } = require("./bech32");
const { HttpJsonRpc } = require("./rpc");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

// UI default ONLY for `sol-devnet`. NEVER override `SOL_PINNED_PROGRAMS.mainnet === null`.
const DEVNET_SUGGESTED_PROGRAM_ID = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";

const SOL_PROFILES = Object.freeze(["sol-devnet", "sol-rehearsal", "sol-mainnet"]);
const SOL_VERDICT_MAX_AGE_SECS = 120;
const VERDICT_MAX_FUTURE_SKEW_SECS = 60;
const SOL_PROFILE_MAX_LOCK_SECS = Object.freeze({
  "sol-mainnet": 5_400,
  "sol-devnet": 2_100,
  "sol-rehearsal": 1_500,
});
const SOL_PROFILE_MAX_BUNDLE_WINDOW_SECS = Object.freeze({
  "sol-mainnet": 7_200,
  "sol-devnet": 3_000,
  "sol-rehearsal": 2_100,
});
const SOL_PROFILE_I1_PARAMS = Object.freeze({
  "sol-mainnet": Object.freeze({ tauFastS: 20, deltaDetectS: 120, twoPAuthS: 40, bPost: 254 }),
  "sol-devnet": Object.freeze({ tauFastS: 20, deltaDetectS: 60, twoPAuthS: 40, bPost: 34 }),
  "sol-rehearsal": Object.freeze({ tauFastS: 20, deltaDetectS: 60, twoPAuthS: 40, bPost: 34 }),
});
const SOL_ASSETS = Object.freeze(["sol", "usdc", "usdt"]);
const SOL_HTLC_ACTIONS = Object.freeze(["lock", "claim", "refund", "close"]);
const SOL_ALL_ACTIONS = Object.freeze([
  "lock",
  "claim",
  "refund",
  "close",
  "claim_noid",
  "fund_noid",
  "refund_noid",
  "sweep_noid",
]);
const SOL_CONFIRM_KINDS = Object.freeze([
  "lock",
  "claim",
  "refund",
  "refund_close",
  "close",
  "claim_noid",
  "fund_noid",
  "refund_noid",
  "sweep_noid",
]);
const SOL_INTENT_KINDS = Object.freeze(["lock_sol", "reveal_sol", "refund_sol", "close_sol"]);
const ACTION_TO_INTENT_KIND = Object.freeze({
  lock: "lock_sol",
  claim: "reveal_sol",
  refund: "refund_sol",
  close: "close_sol",
});
const MAX_I64 = (1n << 63n) - 1n;
const SOL_PHASES = Object.freeze([
  "created",
  "noid_funded",
  "sol_locked",
  "sol_claimed",
  "settled",
  "refunded",
  "aborted",
  "lost",
]);
const SOL_PHASE_SET = new Set(SOL_PHASES);
const SOL_TERMINAL_PHASES = new Set(["settled", "refunded", "aborted", "lost"]);
const SOL_IN_CONTRACT = Object.freeze({
  alice: new Set(["noid_funded", "sol_locked", "sol_claimed"]),
  bob: new Set(["sol_locked", "sol_claimed"]),
});
const SOL_NOID_BLOCK_S = 30;
const AT_STAKE_MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const SWAP_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.sol\.json$/;
/** The sealed key file of a posted offer, inside its own folder. Never deleted or replaced by the program. */
const OFFER_KEY_FILE = "sol-key.json";
const SWAP_ID_STEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX32_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;
const UINT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const POS_UINT_RE = /^[1-9][0-9]{0,29}$/;
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

const MAX_SWAP_FILE_BYTES = 1048576;
const MAX_SOL_SWAPS = 250;
const MAX_CHILD_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_SECRET_FILE_BYTES = 512;
const DEFAULT_FEE_ESTIMATE_MICRONOID = "10000";
const DEFAULT_COMMITMENTS = new Set(["processed", "confirmed", "finalized"]);

const SAFE_ENV_KEYS = Object.freeze([
  "PATH",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
]);

// Solana mainnet, like Ethereum mainnet (programsettings.js, decision D4): two public endpoints from two operators
// (the Solana Foundation and PublicNode), so the second-endpoint rule holds without a person typing any address.
// Both answered getGenesisHash with the pinned mainnet genesis hash when this was set (2026-12-03). The Solana
// verifier still checks the genesis hash of each one; these are only what the panel fills in when it is empty.
const SOL_MAINNET_DEFAULT_RPCS = Object.freeze(["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]);

const PROFILE_META = Object.freeze({
  "sol-devnet": Object.freeze({
    profile: "sol-devnet",
    network: "devnet",
    cluster: "devnet",
    confirmLabel: "DEVNET",
    requiresDualRpc: true,
    allowSingleRpcOverride: true,
  }),
  "sol-rehearsal": Object.freeze({
    profile: "sol-rehearsal",
    network: "localnet",
    cluster: "devnet",
    confirmLabel: "REHEARSAL",
    requiresDualRpc: false,
    allowSingleRpcOverride: true,
  }),
  "sol-mainnet": Object.freeze({
    profile: "sol-mainnet",
    network: "mainnet",
    cluster: "mainnet-beta",
    confirmLabel: "MAINNET",
    requiresDualRpc: true,
    allowSingleRpcOverride: false,
  }),
});

// ------------------------------------------------------------------ Error & String Scrubbing Helpers

function solError(message, extra = {}) {
  const err = new Error(scrubUrlCreds(String(message || "Solana operation failed")));
  Object.assign(err, extra);
  return err;
}

/**
 * Remove ASCII control characters (`\x00-\x1f`, `\x7f`) and Unicode bidirectional
 * override characters (`U+202A..U+202E`, `U+2066..U+2069`) from untrusted strings.
 * @param {unknown} str
 * @returns {string}
 */
function stripControlChars(str) {
  if (str === null || str === undefined) return "";
  return String(str).replace(/[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/g, "");
}

function stripControlCharsKeepNewlines(str) {
  if (str === null || str === undefined) return "";
  return String(str).replace(/[\x00-\x09\x0b-\x1f\x7f\u202A-\u202E\u2066-\u2069]/g, "");
}

function redactOneUrl(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.protocol}//${u.host}`;
  } catch {
    return "<redacted-url>";
  }
}

const SCHEME_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const FULL_SCHEME_URL_START_RE = /^[a-z][a-z0-9+.-]*:\/\/\S/i;
const QUERY_SECRET_RE = /([?&](?:api[-_]?key|apikey|key|token|secret|auth|password|pass|sig|access_token)=)[^&\s"'<>#]+/gi;
const USERINFO_RE = /\b([A-Za-z0-9._~-]+):([^@\s/"'<>]+)@([A-Za-z0-9.-]+)/g;
const LABELED_SECRET_KV_RE = /("(?:seedHex|seed_hex|secret|preimage|revealed_secret_hex|revealedSecret|passphrase|password|sealed_secret|opening_hex|sealed|private_key|privkey)"\s*:\s*)"[^"]*"/gi;
const ENV_PASSPHRASE_RE = /\bSWAP_PASSPHRASE\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n"'`]+)/g;
const PROGRAM_DATA_RE = /Program data:\s*\S+/gi;
const KEYPAIR_ARRAY_RE = /\[\s*(?:\d{1,3}\s*,\s*){31,63}\d{1,3}\s*\]/g;
const HEX_SECRET_RE = /\b(?:0x)?[0-9a-fA-F]{64,}\b/g;
const LOCAL_OS_PATH_SEG =
  "(?:Application Support|No1d Swap|Program Files \\(x86\\)|Program Files|[^\\s\"'<>:),;\\\\/]+(?: (?=[^\\s\"'<>:),;\\\\/]+[\\\\/])[^\\s\"'<>:),;\\\\/]+)*)";
const LOCAL_OS_PATH_BODY = `${LOCAL_OS_PATH_SEG}(?:[\\\\/]${LOCAL_OS_PATH_SEG})*[\\\\/]?`;
const LOCAL_OS_PATH_RE = new RegExp(
  `(?:\\/(?:Users|home|tmp|var|private|opt|etc|Applications|Library|Volumes)\\/${LOCAL_OS_PATH_BODY}|(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/]${LOCAL_OS_PATH_BODY}|\\\\\\\\[A-Za-z0-9._-]+\\\\${LOCAL_OS_PATH_BODY})`,
  "g"
);

function scrubOsPaths(text) {
  if (typeof text !== "string" || !text) return typeof text === "string" ? text : String(text ?? "");
  return text.replace(LOCAL_OS_PATH_RE, "[redacted-path]");
}

/**
 * Strip `https://user:pass@host` credentials, non-root URL paths, query secrets (`?api-key=`,
 * `?token=`, `?key=`, etc.), keypair arrays, and hex secret strings from RPC/CLI stdout, stderr,
 * or error text. Runs URL scrubbing BEFORE `opts.secrets` replacement so inline `<redacted>`
 * tokens never truncate URL matching.
 * @param {unknown} text
 * @param {{ urls?: string[], secrets?: string[], allowHex?: Set<string>, keepNewlines?: boolean }} [opts]
 * @returns {string}
 */
function scrubUrlCreds(text, opts = {}) {
  let out = typeof text === "string" ? text : String(text ?? "");

  // Pass 1: scrub any scheme URL (`https://`, `http://`, `wss://`, etc.) FIRST (sol/src/rpc.js parity).
  out = out.replace(SCHEME_URL_RE, (match) => {
    const m = match.match(/^(.*?)([),.;]+)$/);
    if (m && FULL_SCHEME_URL_START_RE.test(m[1])) {
      return `${redactOneUrl(m[1])}${m[2]}`;
    }
    return redactOneUrl(match);
  });

  // Pass 2: scrub explicit `opts.urls` and their sensitive components (userinfo, query, non-root path)
  // BEFORE `opts.secrets` replacement.
  if (Array.isArray(opts.urls)) {
    const uniqueUrls = Array.from(new Set(opts.urls.filter((u) => typeof u === "string" && u.length >= 4)))
      .sort((a, b) => b.length - a.length);
    for (const raw of uniqueUrls) {
      out = out.split(raw).join(redactOneUrl(raw));
      try {
        const parsed = new URL(raw);
        if (parsed.username || parsed.password) {
          const ui = parsed.password ? `${parsed.username}:${parsed.password}@` : `${parsed.username}@`;
          if (ui.length >= 4) out = out.split(ui).join("<redacted>@");
        }
        if (parsed.search && parsed.search.length >= 4) {
          out = out.split(parsed.search).join("?<redacted>");
        }
        if (parsed.pathname && parsed.pathname !== "/") {
          const normPath = parsed.pathname.replace(/\/+$/, "");
          if (parsed.pathname.length >= 4) {
            out = out.split(parsed.pathname).join("/<redacted>");
          }
          if (normPath && normPath !== "/" && normPath !== parsed.pathname && normPath.length >= 4) {
            out = out.split(normPath).join("/<redacted>");
          }
        }
      } catch {
        // Already redacted verbatim above.
      }
    }
  }

  // Pass 3: scrub explicit secret values AFTER URLs so `<redacted>` never breaks URL boundaries.
  if (Array.isArray(opts.secrets)) {
    const uniqueSecrets = Array.from(new Set(opts.secrets.filter((s) => typeof s === "string" && s.length >= 4)))
      .sort((a, b) => b.length - a.length);
    for (const sec of uniqueSecrets) {
      out = out.split(sec).join("<redacted>");
    }
  }

  out = out.replace(USERINFO_RE, "<redacted>@$3");
  out = out.replace(QUERY_SECRET_RE, "$1<redacted>");
  out = out.replace(ENV_PASSPHRASE_RE, "SWAP_PASSPHRASE=<redacted>");
  out = out.replace(PROGRAM_DATA_RE, "Program data: <redacted>");
  out = out.replace(LABELED_SECRET_KV_RE, '$1"<redacted>"');
  out = out.replace(KEYPAIR_ARRAY_RE, "[<redacted-key-bytes>]");
  out = scrubOsPaths(out);

  const allow = opts.allowHex instanceof Set ? opts.allowHex : null;
  out = out.replace(HEX_SECRET_RE, (match) => {
    const norm = match.toLowerCase().replace(/^0x/, "");
    if (allow && (allow.has(norm) || allow.has(match.toLowerCase()))) return match;
    return "<redacted-hex>";
  });

  return opts.keepNewlines ? stripControlCharsKeepNewlines(out) : stripControlChars(out);
}

// ------------------------------------------------------------------ Path Containment

function assertPlainDirectory(dirPath, label, fsMod = fs) {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    throw solError(`${label} must be a valid directory path`, { status: 400 });
  }
  const resolved = path.resolve(dirPath);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch {
    throw solError(`${label} does not exist or cannot be inspected`, { status: 404 });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw solError(`${label} must be a non-symlink directory`, { status: 400 });
  }
  return fsMod.realpathSync(resolved);
}

function normalizeSwapFilename(idOrFile) {
  if (typeof idOrFile !== "string" || idOrFile.length === 0) {
    throw solError("Swap id/filename is required", { status: 400 });
  }
  if (idOrFile.includes("\0") || /[\x00-\x1f\x7f]/.test(idOrFile)) {
    throw solError("Swap id/filename contains invalid control or null bytes", { status: 400 });
  }
  if (idOrFile.includes("/") || idOrFile.includes("\\") || idOrFile.includes("..")) {
    throw solError("Swap id/filename must not contain path separators or '..'", { status: 400 });
  }

  let filename;
  if (idOrFile.endsWith(".sol.json")) {
    filename = idOrFile;
  } else if (idOrFile.toLowerCase().endsWith(".json")) {
    throw solError("Swap filename must end with .sol.json", { status: 400 });
  } else {
    if (!SWAP_ID_STEM_RE.test(idOrFile)) {
      throw solError("Swap id contains disallowed characters or length", { status: 400 });
    }
    filename = `${idOrFile}.sol.json`;
  }

  if (!SWAP_FILENAME_RE.test(filename) || path.basename(filename) !== filename) {
    throw solError("Swap filename does not match allowed *.sol.json pattern", { status: 400 });
  }
  return filename;
}

/**
 * Validate and contain a `.sol.json` swap identifier or filename strictly inside `realpath(solDir)`.
 * Refuses `..`, path separators, null bytes, non-`.sol.json` extensions, and symlinked `solDir` or target files.
 * @param {string} solDir
 * @param {string} idOrFile
 * @param {{ mustExist?: boolean, fs?: object }} [opts]
 * @returns {string}
 */
function containSolSwapPath(solDir, idOrFile, opts = {}) {
  const fsMod = (opts && opts.fs) || fs;
  const realDir = assertPlainDirectory(solDir, "solDir", fsMod);
  const filename = normalizeSwapFilename(idOrFile);

  const candidate = path.join(realDir, filename);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw solError("Swap path escapes solDir", { status: 400 });
  }

  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      if (opts.mustExist) {
        throw solError(`Solana swap file not found: ${filename}`, { status: 404 });
      }
      return candidate;
    }
    throw solError(`Cannot inspect swap file: ${filename}`, { status: 400 });
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw solError("Refusing symlink or non-regular file for Solana swap", { status: 400 });
  }
  if (st.size > MAX_SWAP_FILE_BYTES) {
    throw solError("Solana swap file exceeds maximum allowed size", { status: 400 });
  }
  const realTarget = fsMod.realpathSync(candidate);
  if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
    throw solError("Resolved swap path escapes solDir", { status: 400 });
  }
  return realTarget;
}

function containSiblingFile(realDir, stem, suffix, fsMod = fs) {
  if (!SWAP_ID_STEM_RE.test(stem) || stem.includes("..")) {
    throw solError("Invalid sibling file stem", { status: 400 });
  }
  const name = `${stem}${suffix}`;
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
    throw solError("Invalid sibling filename", { status: 400 });
  }
  const candidate = path.join(realDir, name);
  if (path.dirname(candidate) !== realDir) {
    throw solError("Sibling path escapes solDir", { status: 400 });
  }
  try {
    const st = fsMod.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw solError(`Refusing symlink or non-regular file: ${name}`, { status: 400 });
    }
    const realTarget = fsMod.realpathSync(candidate);
    if (path.dirname(realTarget) !== realDir) {
      throw solError("Resolved sibling path escapes solDir", { status: 400 });
    }
    return realTarget;
  } catch (e) {
    if (e && e.code === "ENOENT") return candidate;
    throw e;
  }
}

// ------------------------------------------------------------------ Exact BigInt Decimals & Warnings

/**
 * Parse a decimal amount string cleanly using exact BigInt arithmetic (never floating-point `Number`).
 * @param {string} str
 * @param {number} decimals
 * @returns {bigint}
 */
function parseDecimalToUnits(str, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer in 0..18, got ${String(decimals)}`);
  }
  if (typeof str !== "string") {
    throw solError("Amount must be a decimal string", { status: 400 });
  }
  const trimmed = str.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!DECIMAL_RE.test(trimmed)) {
    throw solError("Amount must be a non-negative base-10 decimal string", { status: 400 });
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) {
    throw solError(`Amount has too many fractional digits (max ${decimals})`, { status: 400 });
  }
  const scale = 10n ** BigInt(decimals);
  return BigInt(whole) * scale + BigInt(frac.padEnd(decimals, "0") || "0");
}

/**
 * Format whole base units (`bigint` or non-negative integer string) as an exact decimal string.
 * @param {bigint | string} units
 * @param {number} decimals
 * @returns {string}
 */
function formatUnits(units, decimals) {
  return solInvitation.formatSolUnits(units, decimals);
}

/**
 * Surface issuer freeze authority warning for SPL stablecoins (`USDC`/`USDT`) or `null` for `SOL`.
 * @param {string} asset
 * @returns {string | null}
 */
function issuerFreezeWarning(asset) {
  if (typeof asset !== "string") return null;
  return solInvitation.issuerFreezeWarning(asset.trim().toUpperCase());
}

// ------------------------------------------------------------------ Policy, Mainnet Gate & RPC Validation

function isMainnetLike(val) {
  const s = String(val || "").trim().toLowerCase();
  return s === "sol-mainnet" || s === "mainnet" || s === "mainnet-beta";
}

function assertKnownRpcProfile(val) {
  const s = String(val || "").trim().toLowerCase();
  if (s === "sol-mainnet" || s === "sol-devnet" || s === "sol-rehearsal" || s === "sol-localnet" || s === "localnet" || s === "devnet" || s === "mainnet" || s === "mainnet-beta") {
    return;
  }
  throw solError(`Invalid Solana profile "${stripControlChars(val)}"`, { status: 400 });
}

function assertMainnetFailClosed(profileOrNetwork) {
  if (isMainnetLike(profileOrNetwork) && solInvitation.SOL_PINNED_PROGRAMS.mainnet === null) {
    throw solError(
      "sol-mainnet is fail-closed: Solana Mainnet HTLC program ID is not pinned/audited yet.",
      { status: 409, code: "MAINNET_NOT_DEPLOYED" }
    );
  }
}

function profileMeta(profile) {
  if (typeof profile !== "string" || !Object.prototype.hasOwnProperty.call(PROFILE_META, profile)) {
    throw solError(`Invalid Solana profile "${stripControlChars(profile)}": expected ${SOL_PROFILES.join(", ")}`, {
      status: 400,
    });
  }
  return PROFILE_META[profile];
}

function normalizeAssetName(asset) {
  if (typeof asset !== "string") {
    throw solError(`Asset must be one of ${SOL_ASSETS.join(", ")}`, { status: 400 });
  }
  const lower = asset.trim().toLowerCase();
  if (!SOL_ASSETS.includes(lower)) {
    throw solError(`Unsupported asset "${stripControlChars(asset)}": expected ${SOL_ASSETS.join(", ")}`, {
      status: 400,
    });
  }
  return lower;
}

function validateProgramId(programId, profile, mint) {
  if (isMainnetLike(profile)) {
    assertMainnetFailClosed(profile);
  }
  let resolved = programId;
  if (resolved === undefined || resolved === null || resolved === "") {
    if (profile === "sol-devnet") {
      resolved = DEVNET_SUGGESTED_PROGRAM_ID;
    } else {
      throw solError(`programId is required for profile ${profile}`, { status: 400 });
    }
  }
  if (typeof resolved !== "string" || resolved.trim() !== resolved) {
    throw solError("programId must be a trimmed canonical Base58 pubkey", { status: 400 });
  }
  let bytes;
  try {
    bytes = solInvitation.decodePubkey(resolved);
  } catch (e) {
    throw solError(`Invalid programId: ${e.message}`, { status: 400 });
  }
  if (bytes.every((b) => b === 0)) {
    throw solError("programId must not be the all-zero System Program ID", { status: 400 });
  }
  if (solInvitation.isReservedSolanaPubkey(resolved)) {
    throw solError("programId cannot be a reserved Solana system, token, sysvar, or mint ID", { status: 400 });
  }
  if (mint && resolved === mint) {
    throw solError("programId must not equal the SPL token mint", { status: 400 });
  }
  const pinned = solInvitation.SOL_PINNED_PROGRAMS[profileMeta(profile).network];
  if (pinned !== null && resolved !== pinned) {
    throw solError(`programId does not match pinned ${profile} program ID`, { status: 400 });
  }
  return resolved;
}

function resolveSolPolicy({ profile, asset, programId, mint } = {}) {
  const meta = profileMeta(profile);
  assertMainnetFailClosed(meta.profile);

  const assetLower = normalizeAssetName(asset);
  const assetUpper = assetLower.toUpperCase();
  const netAssets = solInvitation.SOL_ASSET_SPECS[meta.network];
  if (!Object.prototype.hasOwnProperty.call(netAssets, assetUpper)) {
    throw solError(
      `${assetUpper} is not supported on ${meta.profile} (fail-closed: ${meta.profile} supports SOL and USDC only)`,
      { status: 400, code: "UNSUPPORTED_ASSET" }
    );
  }
  const assetSpec = netAssets[assetUpper];
  const networkSpec = solInvitation.SOL_NETWORK_SPECS[meta.network];

  if (mint !== undefined) {
    if (mint === solInvitation.SPL_TOKEN_2022_PROGRAM_ID_B58) {
      throw solError("Token-2022 mints/programs are forbidden", { status: 400 });
    }
    if (assetSpec.isNative) {
      if (mint !== null && mint !== solInvitation.NATIVE_SOL_MINT_B58) {
        throw solError("Custom mints are rejected for Native SOL", { status: 400 });
      }
    } else if (mint !== assetSpec.mint) {
      throw solError(
        `Custom or mismatched mint rejected: ${assetUpper} on ${meta.profile} requires ${assetSpec.mint}`,
        { status: 400 }
      );
    }
  }

  const resolvedProgramId = validateProgramId(programId, meta.profile, assetSpec.mint);
  return {
    ...meta,
    asset: assetLower,
    symbol: assetUpper,
    assetSpec,
    networkSpec,
    mint: assetSpec.isNative ? solInvitation.NATIVE_SOL_MINT_B58 : assetSpec.mint,
    programId: resolvedProgramId,
    freezeWarning: issuerFreezeWarning(assetUpper),
    stablecoinIssuerFreezeRisk: !assetSpec.isNative,
  };
}

function isRehearsalLike(val) {
  const s = String(val || "").trim().toLowerCase();
  return s === "sol-rehearsal" || s === "sol-localnet" || s === "localnet";
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function rpcDistinctKey(rawUrl) {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (isLoopbackHost(host)) {
    return `loopback:${port}`;
  }
  // Match swap-cli/src/main.rs:3130-3142: non-loopback RPCs must use distinct hostnames (ignoring port).
  return host;
}

function validateOneRpcUrl(raw, allowPlainHttp, opts = {}) {
  const mainnet = Boolean(opts && (opts.mainnet === true || isMainnetLike(opts.profile)));
  if (mainnet && allowPlainHttp === true) {
    throw solError("sol-mainnet forbids --allow-plain-http", { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : allowPlainHttp === true;
  if (typeof raw !== "string") {
    throw solError("RPC URL must be a string", { status: 400 });
  }
  if (/[\x00-\x1f\x7f]/.test(raw) || raw.trim() !== raw || raw.length === 0) {
    throw solError("RPC URL must not be empty or contain whitespace/control bytes", { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw solError("Invalid RPC URL", { status: 400 });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw solError("RPC URL must use https:// or loopback http://", { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw solError("RPC URL must not embed username/password credentials", { status: 400 });
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !effectiveAllowPlain) {
    throw solError(
      `Plain HTTP to non-loopback host ${parsed.host} is refused; use https://`,
      { status: 400 }
    );
  }
  return raw;
}

/**
 * Validate RPC endpoints and single-RPC policy across profiles.
 * - Mainnet forbids `allowSingleRpc` and `allowPlainHttp`, and requires >= 2 distinct RPC URLs.
 * - Devnet requires 2 distinct RPC URLs unless `allowSingleRpc === true` is explicitly requested.
 * - Rehearsal (`localnet`) permits a single local RPC URL.
 */
function isPrimaryRemoteNoid(urls) {
  return Array.isArray(urls) && urls.length > 0 && NR.isRemoteNoidUrl(urls[0]);
}

function isSolSwapPreLock(swap) {
  if (!swap || typeof swap !== "object") return false;
  if (swap.role === "alice") return swap.phase === "created";
  return swap.phase === "created" || swap.phase === "noid_funded";
}

function assertSolSwapWithinRemoteCaps(swap) {
  if (!swap || typeof swap !== "object") return;
  const meta = profileMeta(swap.profile);
  const netSpec = solInvitation.SOL_NETWORK_SPECS[meta.network];
  const assetUpper = normalizeAssetName(swap.asset).toUpperCase();
  const netAssets = solInvitation.SOL_ASSET_SPECS[meta.network];
  const assetSpec = netAssets && Object.prototype.hasOwnProperty.call(netAssets, assetUpper) ? netAssets[assetUpper] : null;
  if (!netSpec || !assetSpec) {
    throw solError("Refusing remote Parano1d execution: unknown Solana network or asset for remote cap check", {
      status: 400,
      code: "REMOTE_CAP_EXCEEDED",
    });
  }
  const noidStr = String(swap.amountMicronoid ?? "").trim();
  const solStr = String(swap.solAmountUnits ?? "").trim();
  if (!POS_UINT_RE.test(noidStr) || !POS_UINT_RE.test(solStr)) {
    throw solError("Refusing remote Parano1d execution: missing swap amounts for remote cap check", {
      status: 400,
      code: "REMOTE_CAP_EXCEEDED",
    });
  }
  const maxNoidRemote = NR.capped(netSpec.maxNoidMicro, "NOID", { decimals: 6 });
  if (maxNoidRemote === 0n || BigInt(noidStr) > maxNoidRemote) {
    const capLabel = NR.capTextFor("NOID") || "the remote cap";
    throw solError(
      `Swap amount ${noidStr} micro-NOID exceeds the remote Parano1d mode cap (${capLabel}; max ${maxNoidRemote} micro-NOID)`,
      { status: 400, code: "REMOTE_CAP_EXCEEDED" }
    );
  }
  const maxAssetRemote = NR.capped(assetSpec.maxBaseUnits, assetUpper, { decimals: assetSpec.decimals, chain: "sol" });
  if (maxAssetRemote === 0n || BigInt(solStr) > maxAssetRemote) {
    const capLabel = NR.capTextFor(assetUpper) || "the remote cap";
    throw solError(
      `Swap amount ${solStr} ${assetUpper} base units exceeds the remote Parano1d mode cap for ${assetUpper} (${capLabel}; max ${maxAssetRemote} base units)`,
      { status: 400, code: "REMOTE_CAP_EXCEEDED" }
    );
  }
}

function validateRpcList({ profile, rpc, rpc2, allowSingleRpc = false, allowPlainHttp = false, label = "Solana", remoteNoid = false }) {
  if (profile !== undefined && profile !== null) assertKnownRpcProfile(profile);
  const mainnet = isMainnetLike(profile);
  const rehearsal = isRehearsalLike(profile);
  if (mainnet && allowPlainHttp === true) {
    throw solError(`sol-mainnet forbids --allow-plain-http for ${label}`, { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : allowPlainHttp === true;
  const urls = [];
  if (Array.isArray(rpc)) {
    for (const item of rpc) {
      if (item !== undefined && item !== null && item !== "") {
        urls.push(validateOneRpcUrl(item, effectiveAllowPlain, { mainnet }));
      }
    }
  } else if (typeof rpc === "string" && rpc.length > 0) {
    urls.push(validateOneRpcUrl(rpc, effectiveAllowPlain, { mainnet }));
  }
  if (typeof rpc2 === "string" && rpc2.length > 0) {
    urls.push(validateOneRpcUrl(rpc2, effectiveAllowPlain, { mainnet }));
  }
  if (urls.length > 2) {
    throw solError(`At most 2 ${label} RPC URLs are supported`, { status: 400 });
  }
  const primaryRemoteNoid = label === "Parano1d" && (remoteNoid === true || isPrimaryRemoteNoid(urls));
  if (primaryRemoteNoid) {
    if (allowSingleRpc === true) {
      throw solError("Remote Parano1d mode forbids --allow-single-rpc (2 distinct public https:// Parano1d RPC URLs required)", { status: 400 });
    }
    const prob = NR.pairProblem(urls[0], urls[1]);
    if (prob) {
      throw solError(
        `Remote Parano1d mode requires at least 2 distinct public https:// Parano1d RPC URLs (${prob.key}: ${prob.why})`,
        { status: 400 }
      );
    }
    return { urls, allowSingleRpc: false, remoteNoid: true, noidRpc2IsRemote: true };
  }
  const secondaryRemoteNoid = label === "Parano1d" && urls.length === 2 && NR.isRemoteNoidUrl(urls[1]);
  if (secondaryRemoteNoid) {
    const secProb = NR.remoteUrlProblem(urls[1]);
    if (secProb) {
      throw solError(`Second Parano1d RPC URL rejected: ${secProb}`, { status: 400 });
    }
  }
  if (urls.length === 2 && rpcDistinctKey(urls[0]) === rpcDistinctKey(urls[1])) {
    throw solError(`${label} RPC endpoints must be distinct (got ${redactOneUrl(urls[0])})`, { status: 400 });
  }
  if (mainnet) {
    if (allowSingleRpc === true) {
      throw solError(`sol-mainnet forbids --allow-single-rpc for ${label}`, { status: 400 });
    }
    if (urls.length < 2) {
      throw solError(`sol-mainnet requires at least 2 distinct ${label} RPC URLs`, { status: 400 });
    }
    return { urls, allowSingleRpc: false, remoteNoid: false, noidRpc2IsRemote: secondaryRemoteNoid };
  }
  if (rehearsal) {
    if (urls.length < 1) {
      const msg =
        label === "Solana"
          ? "sol-rehearsal requires an explicit localnet RPC URL"
          : `sol-rehearsal requires an explicit localnet ${label} RPC URL`;
      throw solError(msg, { status: 400 });
    }
    return {
      urls,
      allowSingleRpc: allowSingleRpc === true || urls.length === 1,
      remoteNoid: false,
      noidRpc2IsRemote: secondaryRemoteNoid,
    };
  }
  if (allowSingleRpc !== true && urls.length < 2) {
    throw solError(
      `${profile || "sol-devnet"} requires at least 2 distinct ${label} RPC URLs unless allowSingleRpc is explicitly enabled`,
      { status: 400 }
    );
  }
  return {
    urls,
    allowSingleRpc: allowSingleRpc === true,
    remoteNoid: false,
    noidRpc2IsRemote: secondaryRemoteNoid,
  };
}

// ------------------------------------------------------------------ Typed Confirmations

function confirmClusterLabel(swap) {
  const profile =
    (swap && typeof swap.profile === "string" && swap.profile) ||
    (swap && swap.public && swap.public.sol && swap.public.sol.profile) ||
    null;
  if (profile && Object.prototype.hasOwnProperty.call(PROFILE_META, profile)) {
    return PROFILE_META[profile].confirmLabel;
  }
  const cluster = (swap && swap.cluster) || (swap && swap.network) || "devnet";
  const lower = String(cluster).trim().toLowerCase();
  if (lower === "mainnet" || lower === "mainnet-beta") return "MAINNET";
  if (lower === "localnet" || lower === "rehearsal") return "REHEARSAL";
  return "DEVNET";
}

function normalizeConfirmSwap(swap) {
  if (!swap || typeof swap !== "object") {
    throw solError("Swap summary is required for confirmation check", { status: 400 });
  }
  const pub = swap.public && typeof swap.public === "object" ? swap.public : null;
  const sol = pub && pub.sol && typeof pub.sol === "object" ? pub.sol : null;
  const asset = String(swap.asset || (sol && sol.asset) || "").trim().toLowerCase();
  if (!SOL_ASSETS.includes(asset)) {
    throw solError("Swap asset is invalid or missing", { status: 400 });
  }
  const decimals = asset === "sol" ? 9 : 6;
  const solUnits = swap.solAmountUnits !== undefined
    ? String(swap.solAmountUnits)
    : sol && sol.amount_units !== undefined
      ? String(sol.amount_units)
      : null;
  const noidMicro = swap.amountMicronoid !== undefined
    ? String(swap.amountMicronoid)
    : pub && pub.amount_micronoid !== undefined
      ? String(pub.amount_micronoid)
      : null;
  if (!solUnits || !UINT_RE.test(solUnits)) {
    throw solError("Swap Solana amount units are invalid or missing", { status: 400 });
  }
  if (!noidMicro || !UINT_RE.test(noidMicro)) {
    throw solError("Swap NOID amount micro-units are invalid or missing", { status: 400 });
  }
  return {
    assetUpper: asset.toUpperCase(),
    decimals,
    solUnits,
    noidMicro,
    clusterLabel: confirmClusterLabel(swap),
  };
}

/**
 * Deterministic canonical confirmation text required before broadcasting (`send: true`).
 * Format: `SEND <ACTION> <HUMAN_AMOUNT> <SYMBOL> ON <CLUSTER>` (e.g. `SEND LOCK 0.1 SOL ON DEVNET`).
 * @param {object} swap
 * @param {string} actionKind
 * @returns {string}
 */
function expectedConfirmText(swap, actionKind) {
  const kind = String(actionKind || "").trim().toLowerCase();
  if (!SOL_CONFIRM_KINDS.includes(kind)) {
    throw solError(`Unknown Solana action kind "${stripControlChars(actionKind)}"`, { status: 400 });
  }
  if (kind === "sweep_noid") {
    const payout =
      (swap && typeof swap.noidPayout === "string" && swap.noidPayout.trim()) ||
      (swap && swap.wallet && typeof swap.wallet.payout === "string" && swap.wallet.payout.trim()) ||
      "";
    if (payout.length < 16) {
      throw solError("Swap NOID payout address is required for sweep_noid confirmation", { status: 400 });
    }
    const shortTo = `${payout.slice(0, 6)}...${payout.slice(-6)}`;
    return `SWEEP NOID TO ${shortTo} ON ${confirmClusterLabel(swap)}`;
  }
  const norm = normalizeConfirmSwap(swap);
  if (kind === "claim_noid" || kind === "fund_noid" || kind === "refund_noid") {
    const noidHuman = formatUnits(norm.noidMicro, 6);
    return `SEND ${kind.toUpperCase()} ${noidHuman} NOID ON ${norm.clusterLabel}`;
  }
  const solHuman = formatUnits(norm.solUnits, norm.decimals);
  return `SEND ${kind.toUpperCase()} ${solHuman} ${norm.assetUpper} ON ${norm.clusterLabel}`;
}

/**
 * Deterministic confirmation text required before broadcasting a Solana sweep (`send: true`).
 * Format: `SWEEP <ASSET> TO <FIRST6>...<LAST6> ON <CLUSTER>` (binds asset, destination, and cluster).
 */
function expectedSweepConfirmText(swap, { asset, to }) {
  const a = String(asset || "sol").trim().toLowerCase();
  if (!SOL_ASSETS.includes(a)) {
    throw solError(`Unsupported sweep asset "${stripControlChars(asset)}"`, { status: 400 });
  }
  const dest = typeof to === "string" ? to.trim() : "";
  if (dest.length < 16) {
    throw solError("Destination Solana address is required for sweep confirmation", { status: 400 });
  }
  const shortTo = `${dest.slice(0, 6)}...${dest.slice(-6)}`;
  return `SWEEP ${a.toUpperCase()} TO ${shortTo} ON ${confirmClusterLabel(swap)}`;
}

/**
 * Verify exact typed confirmation text for live broadcasts (`send: true`).
 * @param {object} swap
 * @param {string} actionKind
 * @param {unknown} typedConfirm
 * @returns {{ ok: boolean, expected: string, why?: string }}
 */
function verifyTypedConfirm(swap, actionKind, typedConfirm) {
  const expected = expectedConfirmText(swap, actionKind);
  if (typeof typedConfirm !== "string" || /[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/.test(typedConfirm)) {
    return {
      ok: false,
      expected,
      why: `Confirmation text must exactly match: ${expected}`,
    };
  }
  if (typedConfirm.trim() !== expected) {
    return {
      ok: false,
      expected,
      why: `Confirmation text must exactly match: ${expected}`,
    };
  }
  return { ok: true, expected };
}

// ------------------------------------------------------------------ Public .sol.json Reader & Discovery

function sanitizeClientRSelftest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    passedAt: Number.isSafeInteger(raw.passed_at) ? raw.passed_at : null,
    authVersion: typeof raw.auth_version === "string" ? stripControlChars(raw.auth_version) : null,
    contractVersion: Number.isSafeInteger(raw.contract_version) ? raw.contract_version : null,
    callHeight: Number.isSafeInteger(raw.call_height) ? raw.call_height : null,
    proofMs: Number.isSafeInteger(raw.proof_ms) ? raw.proof_ms : null,
    buildId: typeof raw.build_id === "string" ? stripControlChars(raw.build_id) : null,
  };
}

function sanitizePendingIntent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    kind: typeof raw.kind === "string" ? stripControlChars(raw.kind) : null,
    lockIdHex: typeof raw.lock_id_hex === "string" ? stripControlChars(raw.lock_id_hex) : null,
    escrowPda: typeof raw.escrow_pda === "string" ? stripControlChars(raw.escrow_pda) : null,
    timelock: Number.isSafeInteger(raw.timelock) ? raw.timelock : null,
    createdAt: Number.isSafeInteger(raw.created_at) ? raw.created_at : null,
    txSignature: typeof raw.tx_signature === "string" ? stripControlChars(raw.tx_signature) : null,
  };
}

function buildFundNoidInfo(pub, noidAmount, maxFeeNoid, walletMeta = null) {
  const contractRoot = stripControlChars(pub.contract_root);
  const amountMicronoid = String(pub.amount_micronoid);
  const maxFeeMicronoid = String(pub.max_fee_micronoid);
  const managed = Boolean(walletMeta && walletMeta.hasNoidWallet === true && walletMeta.noidWalletAddress);
  return {
    managed,
    ...(managed
      ? {
          depositAddress: walletMeta.noidWalletAddress,
          payout: walletMeta.noidPayout || null,
        }
      : {}),
    contractRoot,
    amountMicronoid,
    amountNoid: noidAmount,
    maxFeeMicronoid,
    maxFeeNoid,
    lockByHeight: pub.lock_by_height,
    deadlineHeight: pub.deadline_height,
    instruction: managed
      ? `Deposit NOID to your swap wallet (${walletMeta.noidWalletAddress}), then fund the contract (${contractRoot}) with exact amount ${noidAmount} NOID (${amountMicronoid} micro-NOID) before lock-by height ${pub.lock_by_height}.`
      : `Fund Parano1d contract ${contractRoot} with exact amount ${noidAmount} NOID (${amountMicronoid} micro-NOID) before lock-by height ${pub.lock_by_height}.`,
  };
}

/**
 * Sanitize optional top-level `last_verdict` persisted by `swap-cli sol tick --write`.
 * Never exposes secrets; computes freshness against `nowSec`.
 */
function sanitizeLastVerdict(rawVerdict, nowSec = Math.floor(Date.now() / 1000)) {
  if (!rawVerdict || typeof rawVerdict !== "object" || Array.isArray(rawVerdict)) return null;
  const scrub = (text) => {
    const cleaned = stripControlChars(String(text || "")).trim();
    if (!cleaned) return "";
    return scrubUrlCreds(cleaned).slice(0, 500);
  };
  const action =
    typeof rawVerdict.action === "string" && rawVerdict.action.trim()
      ? stripControlChars(rawVerdict.action.trim()).slice(0, 64)
      : null;
  const reason =
    typeof rawVerdict.reason === "string" && rawVerdict.reason.trim()
      ? scrub(rawVerdict.reason)
      : null;
  const blockers = Array.isArray(rawVerdict.blockers)
    ? rawVerdict.blockers
        .filter((b) => typeof b === "string" && b.trim())
        .map((b) => scrub(b))
        .filter(Boolean)
        .slice(0, 32)
    : [];
  const noidTip =
    Number.isSafeInteger(rawVerdict.noid_tip) && rawVerdict.noid_tip >= 0 ? rawVerdict.noid_tip : null;
  const solTime =
    Number.isSafeInteger(rawVerdict.sol_time) && rawVerdict.sol_time > 0 ? rawVerdict.sol_time : null;
  const recommendedTimelock =
    Number.isSafeInteger(rawVerdict.recommended_timelock) && rawVerdict.recommended_timelock > 0
      ? rawVerdict.recommended_timelock
      : null;
  const checkedAt =
    typeof rawVerdict.checked_at === "number" &&
    Number.isFinite(rawVerdict.checked_at) &&
    Number.isSafeInteger(rawVerdict.checked_at) &&
    rawVerdict.checked_at > 0
      ? rawVerdict.checked_at
      : null;
  const ageSecs = checkedAt !== null && Number.isFinite(nowSec) ? nowSec - checkedAt : null;
  const fresh =
    checkedAt !== null &&
    ageSecs !== null &&
    ageSecs <= SOL_VERDICT_MAX_AGE_SECS &&
    checkedAt <= nowSec + VERDICT_MAX_FUTURE_SKEW_SECS;

  return {
    action,
    reason,
    blockers,
    noidTip,
    solTime,
    recommendedTimelock,
    checkedAt,
    ageSecs,
    fresh,
  };
}

/**
 * Fail-closed lock safety verdict gate (`P0-1`, Claude `03:C-1`, `03:M-1`).
 * Requires a fresh engine verdict with exact `expectedAction` (`"lock_sol"`) and zero blockers.
 */
function evaluateLockVerdict(lastVerdict, expectedAction = "lock_sol", opts = {}) {
  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);
  const maxAgeSecs = Number.isFinite(opts.maxAgeSecs) ? opts.maxAgeSecs : SOL_VERDICT_MAX_AGE_SECS;
  if (!lastVerdict || typeof lastVerdict !== "object") {
    return {
      ok: false,
      code: "VERDICT_MISSING",
      reason: "Safety verdict missing — refresh swap status (Tick --write) before locking on Solana.",
      blockers: [],
    };
  }
  const blockers = Array.isArray(lastVerdict.blockers) ? lastVerdict.blockers : [];
  if (lastVerdict.checkedAt === null || !Number.isFinite(lastVerdict.checkedAt)) {
    return {
      ok: false,
      code: "VERDICT_INVALID_TIME",
      reason: "Safety verdict is missing a valid checked_at timestamp — refresh swap status.",
      blockers,
    };
  }
  if (lastVerdict.checkedAt > nowSec + VERDICT_MAX_FUTURE_SKEW_SECS) {
    return {
      ok: false,
      code: "VERDICT_INVALID_TIME",
      reason: "Safety verdict timestamp is in the future — check your system clock and refresh swap status.",
      blockers,
    };
  }
  const ageSecs = nowSec - lastVerdict.checkedAt;
  if (ageSecs > maxAgeSecs) {
    return {
      ok: false,
      code: "VERDICT_STALE",
      reason: `Safety verdict is stale (${ageSecs}s old, max ${maxAgeSecs}s) — refresh swap status before locking on Solana.`,
      blockers,
      ageSecs,
    };
  }
  if (lastVerdict.action !== expectedAction || blockers.length > 0) {
    const parts = [];
    if (lastVerdict.reason) parts.push(lastVerdict.reason);
    for (const b of blockers) {
      if (!parts.includes(b)) parts.push(b);
    }
    const detail =
      parts.length > 0
        ? parts.join("; ")
        : `Engine safety verdict is "${lastVerdict.action || "unknown"}", not "${expectedAction}".`;
    return {
      ok: false,
      code: "VERDICT_BLOCKED",
      reason: `Refusing Solana lock: ${detail}`,
      blockers,
      action: lastVerdict.action || null,
    };
  }
  return { ok: true, code: "OK", reason: null, blockers: [], ageSecs };
}

/**
 * Enforce profile maximum refund window (at bundle import or lock time) and dynamic `(I1)` safety
 * when `deadlineHeight` and `noidTip` are known (P0-1, Claude `03:C-1`, `03:M-1`).
 */
function assertSafeSolTimelockWindow(profile, timelockSec, nowSec, opts = {}) {
  const mode = opts.mode || "lock";
  const tl = Number(timelockSec);
  if (!Number.isSafeInteger(tl) || tl <= 0) {
    throw solError("Invalid Solana refund timelock (must be a positive Unix timestamp in seconds)", {
      status: 400,
      code: "UNSAFE_TIMELOCK",
    });
  }
  const refNow = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  if (tl <= refNow) {
    throw solError(`Refusing Solana timelock ${tl}: refund time is not in the future (now ${refNow})`, {
      status: 400,
      code: "UNSAFE_TIMELOCK",
    });
  }
  const windowS = tl - refNow;
  const maxMap = mode === "bundle" ? SOL_PROFILE_MAX_BUNDLE_WINDOW_SECS : SOL_PROFILE_MAX_LOCK_SECS;
  const maxWindowS = Object.prototype.hasOwnProperty.call(maxMap, profile) ? maxMap[profile] : 5_400;
  if (windowS > maxWindowS) {
    throw solError(
      `Refusing unsafe Solana refund window (${windowS}s > ${profile} maximum ${maxWindowS}s): seller's refund timelock ${tl} is too far away`,
      { status: mode === "bundle" ? 400 : 409, code: "UNSAFE_TIMELOCK" }
    );
  }
  const deadlineHeight = Number.isSafeInteger(opts.deadlineHeight) ? opts.deadlineHeight : null;
  const noidTip = Number.isSafeInteger(opts.noidTip) ? opts.noidTip : null;
  const i1 = Object.prototype.hasOwnProperty.call(SOL_PROFILE_I1_PARAMS, profile)
    ? SOL_PROFILE_I1_PARAMS[profile]
    : null;
  if (i1 && deadlineHeight !== null && noidTip !== null) {
    const needed = Math.ceil((windowS + i1.deltaDetectS + i1.twoPAuthS) / i1.tauFastS) + i1.bPost;
    const available = Math.max(0, deadlineHeight - noidTip);
    if (available < needed) {
      throw solError(
        `(I1) Bob unsafe for timelock ${tl} (window ${windowS}s): Parano1d deadline slack ${available} blocks < required ${needed} blocks`,
        { status: 409, code: "BOB_UNSAFE" }
      );
    }
  }
}

function deriveNextAction(summary, opts = {}) {
  const {
    role,
    phase,
    noidFundedFinal,
    clientRSelftestPassed,
    observedLockId,
    pendingIntent,
    hasRevealedSecret,
    hasNoidWallet,
    noidWalletAddress,
    noidPayout,
    deadlineHeight,
    fundNoid,
    solAmount,
    symbol,
    noidAmount,
  } = summary;
  const noidTip = Number.isSafeInteger(opts.noidTip)
    ? opts.noidTip
    : Number.isSafeInteger(summary.noidTip)
      ? summary.noidTip
      : null;
  const refundReady =
    opts.refundReady === true ||
    opts.pastDeadline === true ||
    opts.tickAction === "refund_noid" ||
    summary.refundReady === true ||
    summary.pastDeadline === true ||
    summary.tickAction === "refund_noid" ||
    (noidTip !== null && Number.isSafeInteger(deadlineHeight) && noidTip + 1 >= deadlineHeight);

  if (SOL_TERMINAL_PHASES.has(phase)) {
    if (phase === "refunded" && role === "bob" && observedLockId) {
      return {
        kind: "close",
        label: "Close Solana escrow account",
        detail: "Your refund is confirmed. Close the Solana escrow account to reclaim your SOL rent deposit.",
        requiresSendConfirm: true,
      };
    }
    if (
      (phase === "settled" || phase === "refunded" || phase === "aborted") &&
      role === "alice" &&
      hasNoidWallet === true &&
      typeof noidPayout === "string" &&
      noidPayout.length > 0
    ) {
      return {
        kind: "sweep_noid",
        label: "Sweep remaining NOID to payout address",
        detail: `This swap is ${phase}. Sweep any remaining NOID from your managed swap wallet to ${noidPayout}.`,
        payout: noidPayout,
        requiresSendConfirm: true,
      };
    }
    const doneDetail = phase === "settled"
      ? "This swap is complete."
      : phase === "refunded"
        ? "This swap ended with a refund."
        : `This swap has ended (${phase}).`;
    return { kind: "done", label: `Swap ${phase}`, detail: doneDetail };
  }
  if (role === "alice") {
    if (phase === "created") {
      if (hasNoidWallet === true) {
        return {
          kind: "fund_noid",
          label: "Deposit NOID to your swap wallet, then fund the contract",
          detail: `Deposit at least ${noidAmount} NOID (plus a small funding fee) to ${noidWalletAddress}, then fund the swap contract (${fundNoid.contractRoot}).`,
          requiresSendConfirm: true,
          fundNoid,
        };
      }
      return {
        kind: "fund_noid",
        label: `Fund ${noidAmount} NOID`,
        detail: fundNoid.instruction,
        fundNoid,
      };
    }
    if (refundReady && (phase === "noid_funded" || phase === "sol_locked" || phase === "sol_claimed")) {
      const managedWallet = hasNoidWallet === true;
      return {
        kind: "refund_noid",
        label: "Refund NOID from swap contract",
        detail: managedWallet
          ? `Deadline height ${deadlineHeight} has been reached. Refund ${noidAmount} NOID from the swap contract back to your managed swap wallet.`
          : `Deadline height ${deadlineHeight} has been reached. Refund ${noidAmount} NOID from the swap contract using your configured Parano1d wallet.`,
        aliceRefundNoWallet: !managedWallet,
        requiresSendConfirm: true,
      };
    }
    if (phase === "noid_funded") {
      return {
        kind: "wait",
        label: noidFundedFinal ? "Waiting for counterparty's Solana lock" : "Waiting for NOID funding finality",
        detail: noidFundedFinal
          ? "Your NOID funding is final. Waiting for the counterparty to lock funds on Solana before the lock-by deadline."
          : "Your NOID funding was seen on Parano1d. Waiting for 18 blocks of finality before the counterparty locks on Solana.",
      };
    }
    if (phase === "sol_locked") {
      return {
        kind: "claim",
        label: `Reveal secret & claim ${solAmount} ${symbol}`,
        detail: pendingIntent && pendingIntent.kind === "reveal_sol"
          ? `Claim safety record saved for lock ${pendingIntent.lockIdHex}. Preview the claim or send it now to receive ${solAmount} ${symbol}.`
          : `Refresh swap status, then preview claiming ${solAmount} ${symbol}. Sending automatically saves a safety intent record before broadcasting on Solana.`,
        requiresSendConfirm: true,
      };
    }
    if (phase === "sol_claimed") {
      return {
        kind: "wait",
        label: "Solana claimed — waiting for NOID close",
        detail: "You revealed the secret and claimed on Solana. The counterparty can now claim the NOID before the deadline, or you can refund it from your Parano1d wallet after the deadline.",
      };
    }
  } else {
    if (phase === "created") {
      return clientRSelftestPassed
        ? {
            kind: "wait",
            label: "Waiting for counterparty's NOID funding",
            detail: "Security self-check passed. Check for updates once the counterparty has funded Parano1d.",
          }
        : {
            kind: "selftest",
            label: "Run security self-check",
            detail: "Run a quick local proof self-check before locking any funds on Solana.",
          };
    }
    if (phase === "noid_funded") {
      if (!clientRSelftestPassed) {
        return {
          kind: "selftest",
          label: "Run security self-check",
          detail: "Complete the quick local proof self-check before locking your funds on Solana.",
        };
      }
      if (!noidFundedFinal) {
        return {
          kind: "wait",
          label: "Waiting for 18-block NOID finality",
          detail: "Counterparty's NOID funding was seen on Parano1d. Wait for 18 blocks of finality before locking on Solana.",
        };
      }
      const lv =
        summary.lockVerdict ||
        evaluateLockVerdict(summary.lastVerdict, "lock_sol", {
          nowSec: Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000),
          maxAgeSecs: SOL_VERDICT_MAX_AGE_SECS,
        });
      if (!lv.ok) {
        return {
          kind: "wait",
          label: lv.code === "VERDICT_BLOCKED" ? "Lock blocked by safety check" : "Refresh status before locking",
          detail: lv.reason,
          blockers: lv.blockers || [],
          verdictCode: lv.code,
          verdictBlocked: lv.code === "VERDICT_BLOCKED",
        };
      }
      return {
        kind: "lock",
        label: `Lock ${solAmount} ${symbol}`,
        detail: pendingIntent && pendingIntent.kind === "lock_sol"
          ? `Lock safety record saved (${pendingIntent.lockIdHex}). Preview the lock or send it now to lock ${solAmount} ${symbol}.`
          : `Refresh swap status, then preview locking ${solAmount} ${symbol}. Sending automatically saves a safety intent record before broadcasting on Solana.`,
        requiresSendConfirm: true,
      };
    }
    if (phase === "sol_locked") {
      return {
        kind: "wait",
        label: "Solana locked — waiting for counterparty to claim",
        detail: "Your funds are locked on Solana. Waiting for the counterparty to reveal the secret and claim (or you can refund after the timelock expires).",
      };
    }
    if (phase === "sol_claimed") {
      return hasRevealedSecret
        ? {
            kind: "claim_noid",
            label: `Claim ${noidAmount} NOID`,
            detail: `Secret recovered from Solana. Preview and submit the Parano1d claim now to receive ${noidAmount} NOID.`,
            requiresSendConfirm: true,
          }
        : {
            kind: "tick",
            label: "Extract revealed secret",
            detail: "The counterparty claimed on Solana. Refresh and save swap state now to verify and record the revealed secret.",
          };
    }
  }
  return { kind: "wait", label: `Status: ${phase}`, detail: "Refresh swap status to check for on-chain updates." };
}

/**
 * Parse a `.sol.json` swap file and return a strictly allowlisted, sanitized public summary.
 * NEVER exposes `sealed_secret`, `revealed_secret_hex`, `sol_key.sealed`, `opening_hex`,
 * raw preimages, or private seeds.
 * @param {string} filePath
 * @param {{ fs?: object }} [opts]
 * @returns {object}
 */
function readSolSwapPublic(filePath, opts = {}) {
  const fsMod = (opts && opts.fs) || fs;
  if (typeof filePath !== "string" || filePath.trim() === "" || filePath.includes("\0")) {
    throw solError("Invalid swap file path", { status: 400 });
  }
  const resolved = path.resolve(filePath);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw solError(`Swap file not found: ${path.basename(resolved)}`, { status: 404 });
    }
    throw solError(`Unable to inspect swap file: ${path.basename(resolved)}`, { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw solError("Refusing symlink or non-regular swap file", { status: 400 });
  }
  if (st.size > MAX_SWAP_FILE_BYTES) {
    throw solError("Swap file exceeds maximum allowed size", { status: 400 });
  }

  let raw;
  try {
    raw = JSON.parse(fsMod.readFileSync(resolved, "utf8"));
  } catch {
    throw solError(`Invalid JSON in swap file ${path.basename(resolved)}`, { status: 400 });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw solError("Swap file root must be a JSON object", { status: 400 });
  }
  if (raw.version !== 1 || raw.chain !== "solana") {
    throw solError("Not a v1 Solana swap file", { status: 400 });
  }
  if (raw.role !== "alice" && raw.role !== "bob") {
    throw solError("Invalid swap role", { status: 400 });
  }
  if (typeof raw.phase !== "string" || !SOL_PHASE_SET.has(raw.phase)) {
    throw solError("Invalid swap phase", { status: 400 });
  }
  const pub = raw.public;
  if (!pub || typeof pub !== "object" || Array.isArray(pub)) {
    throw solError("Swap file missing public object", { status: 400 });
  }
  const sol = pub.sol;
  if (!sol || typeof sol !== "object" || Array.isArray(sol)) {
    throw solError("Swap file missing public.sol object", { status: 400 });
  }

  const meta = profileMeta(sol.profile);
  const assetLower = normalizeAssetName(sol.asset);
  const assetUpper = assetLower.toUpperCase();
  const decimals = assetLower === "sol" ? 9 : 6;
  const solUnits = String(sol.amount_units);
  const noidMicro = String(pub.amount_micronoid);
  const maxFeeMicro = String(pub.max_fee_micronoid);
  if (!UINT_RE.test(solUnits) || !UINT_RE.test(noidMicro) || !UINT_RE.test(maxFeeMicro)) {
    throw solError("Swap file has invalid integer amount fields", { status: 400 });
  }

  const file = path.basename(resolved);
  const id = file.endsWith(".sol.json") ? file.slice(0, -".sol.json".length) : file;
  const solAmount = formatUnits(solUnits, decimals);
  const noidAmount = formatUnits(noidMicro, 6);
  const maxFeeNoid = formatUnits(maxFeeMicro, 6);
  const rawWallet = raw.wallet && typeof raw.wallet === "object" && !Array.isArray(raw.wallet) ? raw.wallet : null;
  const hasNoidWallet = Boolean(rawWallet && typeof rawWallet.address === "string" && rawWallet.address.length > 0);
  const noidWalletAddress = hasNoidWallet ? stripControlChars(rawWallet.address) : null;
  if (noidWalletAddress !== null && !qr.isAllowedQrAddress(noidWalletAddress, "noid")) {
    throw solError("Swap file has invalid Parano1d wallet address", { status: 400 });
  }
  const noidPayout =
    hasNoidWallet && typeof rawWallet.payout === "string" && rawWallet.payout.length > 0
      ? stripControlChars(rawWallet.payout)
      : null;
  const aliceReceiver = stripControlChars(sol.alice_receiver);
  const bobSender = stripControlChars(sol.bob_sender);
  if (!qr.isAllowedQrAddress(aliceReceiver, "sol") || !qr.isAllowedQrAddress(bobSender, "sol")) {
    throw solError("Swap file has invalid Solana party address", { status: 400 });
  }
  const contractRoot = stripControlChars(pub.contract_root);
  if (!qr.isAllowedQrAddress(contractRoot, "noid")) {
    throw solError("Swap file has invalid Parano1d contract_root address", { status: 400 });
  }
  const solKeyPubkey =
    raw.sol_key && typeof raw.sol_key === "object" && typeof raw.sol_key.pubkey === "string"
      ? stripControlChars(raw.sol_key.pubkey)
      : null;
  if (solKeyPubkey !== null && !qr.isAllowedQrAddress(solKeyPubkey, "sol")) {
    throw solError("Swap file has invalid Solana key pubkey", { status: 400 });
  }
  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);
  const lastVerdict = sanitizeLastVerdict(raw.last_verdict, nowSec);
  const lockVerdict = evaluateLockVerdict(lastVerdict, "lock_sol", {
    nowSec,
    maxAgeSecs: SOL_VERDICT_MAX_AGE_SECS,
  });
  const fundNoid = buildFundNoidInfo(pub, noidAmount, maxFeeNoid, {
    hasNoidWallet,
    noidWalletAddress,
    noidPayout,
  });

  const summary = {
    id: stripControlChars(id),
    file: stripControlChars(file),
    version: 1,
    chain: "solana",
    role: raw.role,
    phase: raw.phase,
    isTerminal: SOL_TERMINAL_PHASES.has(raw.phase),
    createdAt: Number.isSafeInteger(raw.created_at) ? raw.created_at : null,
    profile: meta.profile,
    cluster: meta.cluster,
    network: meta.network,
    asset: assetLower,
    symbol: assetUpper,
    decimals,
    isNative: assetLower === "sol",
    mint: stripControlChars(sol.mint),
    programId: stripControlChars(sol.program_id),
    aliceReceiver,
    bobSender,
    timelock: Number.isSafeInteger(sol.timelock) ? sol.timelock : null,
    solAmountUnits: solUnits,
    solAmount,
    amountMicronoid: noidMicro,
    noidAmount,
    maxFeeMicronoid: maxFeeMicro,
    maxFeeNoid,
    contractVersion: pub.contract_version,
    contractRoot,
    claimAuthority: stripControlChars(pub.claim_authority),
    hashlock: stripControlChars(pub.hashlock),
    aliceNoid: stripControlChars(pub.alice_noid),
    bobNoid: stripControlChars(pub.bob_noid),
    hCreate: Number.isSafeInteger(pub.h_create) ? pub.h_create : null,
    deadlineHeight: Number.isSafeInteger(pub.deadline_height) ? pub.deadline_height : null,
    lockByHeight: Number.isSafeInteger(pub.lock_by_height) ? pub.lock_by_height : null,
    wAS: Number.isSafeInteger(pub.w_a_s) ? pub.w_a_s : null,
    observedLockId: typeof raw.observed_lock_id === "string" ? stripControlChars(raw.observed_lock_id) : null,
    observedTimelock: Number.isSafeInteger(raw.observed_timelock) ? raw.observed_timelock : null,
    observedEscrowPda: typeof raw.observed_escrow_pda === "string" ? stripControlChars(raw.observed_escrow_pda) : null,
    pendingIntent: sanitizePendingIntent(raw.pending_intent),
    noidFundedAtHeight: Number.isSafeInteger(raw.noid_funded_at_height) ? raw.noid_funded_at_height : null,
    noidFundedSlot: Array.isArray(raw.noid_funded_slot) && raw.noid_funded_slot.length === 2
      ? raw.noid_funded_slot.slice(0, 2)
      : null,
    noidFundedFinal: raw.noid_funded_final === true,
    lastVerdict,
    lockVerdict,
    clientRSelftestPassed: Boolean(raw.client_r_selftest),
    clientRSelftest: sanitizeClientRSelftest(raw.client_r_selftest),
    hasSealedSecret: Boolean(raw.sealed_secret),
    hasRevealedSecret: typeof raw.revealed_secret_hex === "string" && raw.revealed_secret_hex.length > 0,
    hasSolKey: Boolean(solKeyPubkey),
    solKeyPubkey,
    hasNoidWallet,
    noidWalletAddress,
    noidPayout,
    freezeWarning: issuerFreezeWarning(assetUpper),
    stablecoinIssuerFreezeRisk: assetLower !== "sol",
    mainnetBlocked: meta.profile === "sol-mainnet" && solInvitation.SOL_PINNED_PROGRAMS.mainnet === null,
    fundNoid,
  };

  summary.nextAction = deriveNextAction(summary, { ...opts, nowSec });
  summary.expectedConfirms = {
    lock: expectedConfirmText(summary, "lock"),
    claim: expectedConfirmText(summary, "claim"),
    refund: expectedConfirmText(summary, "refund"),
    refund_close: expectedConfirmText(summary, "refund_close"),
    close: expectedConfirmText(summary, "close"),
    claim_noid: expectedConfirmText(summary, "claim_noid"),
    fund_noid: expectedConfirmText(summary, "fund_noid"),
    refund_noid: expectedConfirmText(summary, "refund_noid"),
    ...(hasNoidWallet && noidPayout ? { sweep_noid: expectedConfirmText(summary, "sweep_noid") } : {}),
  };

  const redacted = secrets.redactDeep(summary);
  if (secrets.hasSecretField(redacted)) {
    throw solError("Internal guard: secret field detected in public swap projection", { status: 500 });
  }
  return redacted;
}

const SOL_SWAP_CACHE_MAX = MAX_SOL_SWAPS * 2;
const solSwapParseCaches = new WeakMap();

function getSolSwapParseCache(fsMod) {
  if (!fsMod || (typeof fsMod !== "object" && typeof fsMod !== "function")) return null;
  let m = solSwapParseCaches.get(fsMod);
  if (!m) {
    m = new Map();
    solSwapParseCaches.set(fsMod, m);
  }
  return m;
}

/**
 * Scan `solDir` (non-recursive, skipping symlinks) for `*.sol.json` swap files.
 * @param {string} solDir
 * @param {{ fs?: object }} [config]
 * @returns {{ swaps: object[], count: number, dir: string }}
 */
function listSolSwaps(solDir, config = {}) {
  const fsMod = (config && config.fs) || fs;
  const realDir = assertPlainDirectory(solDir, "solDir", fsMod);
  const entries = fsMod.readdirSync(realDir).sort();
  const parseCache = getSolSwapParseCache(fsMod);
  const swaps = [];
  let scanned = 0;
  for (const name of entries) {
    if (!SWAP_FILENAME_RE.test(name) || name.includes("..")) continue;
    if (++scanned > MAX_SOL_SWAPS) break;
    const candidate = path.join(realDir, name);
    if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
      continue;
    }
    let st;
    try {
      st = fsMod.lstatSync(candidate);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SWAP_FILE_BYTES) {
      continue;
    }
    let realTarget;
    try {
      realTarget = fsMod.realpathSync(candidate);
    } catch {
      continue;
    }
    if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
      continue;
    }
    const cacheable = parseCache && Number.isFinite(st.mtimeMs) && Number.isFinite(st.size);
    const cacheKey = cacheable ? `${st.mtimeMs}|${st.ctimeMs ?? ""}|${st.size}|${st.ino ?? ""}` : null;
    if (cacheable) {
      const hit = parseCache.get(realTarget);
      if (hit && hit.key === cacheKey) {
        swaps.push(structuredClone(hit.entry));
        continue;
      }
    }
    try {
      const summary = readSolSwapPublic(realTarget, { fs: fsMod });
      if (cacheable) {
        if (parseCache.size >= SOL_SWAP_CACHE_MAX) parseCache.delete(parseCache.keys().next().value);
        parseCache.set(realTarget, { key: cacheKey, entry: structuredClone(summary) });
      }
      swaps.push(summary);
    } catch (e) {
      const errEntry = {
        id: name.slice(0, -".sol.json".length),
        file: name,
        error: scrubUrlCreds((e && e.message) || "Unreadable swap file"),
      };
      if (cacheable) {
        if (parseCache.size >= SOL_SWAP_CACHE_MAX) parseCache.delete(parseCache.keys().next().value);
        parseCache.set(realTarget, { key: cacheKey, entry: structuredClone(errEntry) });
      }
      swaps.push(errEntry);
    }
  }
  swaps.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
  return { swaps, count: swaps.length, dir: realDir };
}

function fmtAtStakeTime(unix, nowMs) {
  const d = new Date(unix * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const same = new Date(nowMs).toDateString() === d.toDateString();
  return same ? `about ${hm}` : `about ${hm} on ${d.getDate()} ${AT_STAKE_MONTHS[d.getMonth()]}`;
}

/**
 * Project one sanitized public Solana swap summary into the fixed `AtStake` entry shape
 * consumed by `SwapSet.atStake()`, `desktop/lib/quit.js`, `tray.js`, `keepawake.js`, and `loginitem.js`.
 * Strictly public fields only — never includes paths, pubkeys, addresses, txids, or secret metadata.
 * @param {object} summary
 * @param {{ nowMs?: number, noidTip?: number|null, noidCheckedAtMs?: number|null }} [opts]
 * @returns {object|null}
 */
function solSwapToAtStake(summary, opts = {}) {
  if (!summary || typeof summary !== "object" || summary.error) return null;
  if (summary.role !== "alice" && summary.role !== "bob") return null;
  if (typeof summary.id !== "string" || !summary.id) return null;
  if (typeof summary.phase !== "string" || !SOL_PHASE_SET.has(summary.phase)) return null;

  const active = !SOL_TERMINAL_PHASES.has(summary.phase);
  const lockIntentInFlight = Boolean(
    summary.role === "bob" && summary.pendingIntent && summary.pendingIntent.kind === "lock_sol",
  );
  const inContract = active && (SOL_IN_CONTRACT[summary.role].has(summary.phase) || lockIntentInFlight);

  const asset = typeof summary.symbol === "string" && summary.symbol ? summary.symbol.toUpperCase() : (summary.isNative ? "SOL" : "USDC");
  const isNative = asset === "SOL";
  const coins = isNative
    ? {
        noid_micronoid: summary.role === "alice" ? summary.amountMicronoid : null,
        asset,
        sol_lamports: summary.role === "bob" ? summary.solAmountUnits : null,
      }
    : {
        noid_micronoid: summary.role === "alice" ? summary.amountMicronoid : null,
        asset,
        token_amount: summary.role === "bob" ? summary.solAmountUnits : null,
      };

  const nowMs = Number.isFinite(opts && opts.nowMs) ? opts.nowMs : Date.now();
  // Anchor Alice's ETA to nodecheck's checked_at (when it is a real epoch ms timestamp) so 3s ticks do not drift or defeat emitStake dedup.
  const aliceAnchorMs =
    Number.isFinite(opts && opts.noidCheckedAtMs) && opts.noidCheckedAtMs >= 1e11
      ? opts.noidCheckedAtMs
      : nowMs;
  let untilUnix = null;
  if (active) {
    if (summary.role === "bob") {
      if (Number.isSafeInteger(summary.observedTimelock) && summary.observedTimelock > 0) {
        untilUnix = summary.observedTimelock;
      } else if (Number.isSafeInteger(summary.timelock) && summary.timelock > 0) {
        untilUnix = summary.timelock;
      } else if (
        summary.pendingIntent &&
        Number.isSafeInteger(summary.pendingIntent.timelock) &&
        summary.pendingIntent.timelock > 0
      ) {
        untilUnix = summary.pendingIntent.timelock;
      }
    } else if (
      summary.role === "alice" &&
      Number.isSafeInteger(opts && opts.noidTip) &&
      Number.isSafeInteger(summary.deadlineHeight)
    ) {
      untilUnix = Math.floor(aliceAnchorMs / 1000) + Math.max(0, summary.deadlineHeight - opts.noidTip) * SOL_NOID_BLOCK_S;
    }
  }
  const untilText = untilUnix !== null ? fmtAtStakeTime(untilUnix, summary.role === "alice" ? aliceAnchorMs : nowMs) : null;
  const nextKind = summary.nextAction && typeof summary.nextAction.kind === "string" ? summary.nextAction.kind : null;
  const needsYou = active && nextKind !== null && nextKind !== "wait" && nextKind !== "done";

  return {
    swap_id: `sol:${summary.id}`,
    chain: "solana",
    role: summary.role,
    asset,
    phase: summary.phase,
    active,
    in_contract: inContract,
    coins,
    until_unix: untilUnix,
    until_text: untilText,
    needs_you: needsYou,
  };
}

/**
 * Derive strictly public `AtStake` entries for all readable `*.sol.json` files in `solDir`.
 * Fail-safe: never creates `solDir`, refuses symlinks and files > 1 MiB, ignores unreadable files, never throws.
 * @param {string|null|undefined} solDir
 * @param {{ fs?: object, nowMs?: number, noidTip?: number|null }} [opts]
 * @returns {object[]}
 */
function listSolAtStake(solDir, opts = {}) {
  if (typeof solDir !== "string" || solDir.trim() === "") return [];
  const fsMod = (opts && opts.fs) || fs;
  let listed;
  try {
    listed = listSolSwaps(solDir, { fs: fsMod });
  } catch {
    return [];
  }
  const out = [];
  for (const s of listed.swaps || []) {
    const entry = solSwapToAtStake(s, opts);
    if (entry) out.push(entry);
  }
  return out.sort((a, b) => (a.swap_id < b.swap_id ? -1 : a.swap_id > b.swap_id ? 1 : 0));
}

// ------------------------------------------------------------------ Invitation Helpers

/**
 * Parse and validate a `no1dinv1:` v3 Solana invitation code or JSON text.
 * @param {string} code
 * @returns {object}
 */
function parseSolInvitationInput(code) {
  const res = solInvitation.parseSolInvite(code);
  if (!res.ok) {
    return {
      ok: false,
      code: res.code,
      why: stripControlChars(res.why),
      mainnetBlocked: res.code === "MAINNET_NOT_DEPLOYED",
    };
  }
  const f = res.fields;
  return {
    ok: true,
    invite: res.invite,
    fields: f,
    canonicalJson: res.canonicalJson,
    canonicalCode: res.canonicalCode,
    profile: f.profile,
    network: f.network,
    cluster: f.cluster,
    asset: f.asset,
    freezeWarning: f.freeze_warning,
    stablecoinIssuerFreezeRisk: f.asset === "USDC" || f.asset === "USDT",
    mainnetBlocked: f.network === "mainnet" && solInvitation.SOL_PINNED_PROGRAMS.mainnet === null,
  };
}

function resolveProfileAndNetwork(params) {
  let network = params.network;
  if (params.profile !== undefined) {
    const mapped = profileMeta(params.profile).network;
    if (network !== undefined && network !== mapped) {
      throw solError(`profile "${params.profile}" disagrees with network "${network}"`, { status: 400 });
    }
    network = mapped;
  }
  if (!network || !Object.prototype.hasOwnProperty.call(solInvitation.SOL_NETWORK_SPECS, network)) {
    throw solError("Invalid or missing profile/network", { status: 400 });
  }
  return {
    network,
    profile: solInvitation.SOL_NETWORK_SPECS[network].profile,
  };
}

function resolveUnitString({ units, decimal, decimals, label }) {
  let fromUnits = null;
  if (units !== undefined && units !== null && units !== "") {
    const s = typeof units === "bigint" ? units.toString() : String(units).trim();
    if (!POS_UINT_RE.test(s)) {
      throw solError(`${label} must be a positive base-10 integer string`, { status: 400 });
    }
    fromUnits = BigInt(s);
  }
  let fromDec = null;
  if (decimal !== undefined && decimal !== null && decimal !== "") {
    fromDec = parseDecimalToUnits(String(decimal), decimals);
    if (fromDec <= 0n) {
      throw solError(`${label} must be strictly greater than zero`, { status: 400 });
    }
  }
  if (fromUnits !== null && fromDec !== null && fromUnits !== fromDec) {
    throw solError(`${label} raw units disagree with decimal amount`, { status: 400 });
  }
  const resolved = fromUnits !== null ? fromUnits : fromDec;
  if (resolved === null) {
    throw solError(`Missing ${label}`, { status: 400 });
  }
  return resolved.toString();
}

/**
 * Build and encode a canonical `no1dinv1:` v3 Solana invitation.
 * Fails closed if `profile === "sol-mainnet"` (or `network === "mainnet"`) while
 * `SOL_PINNED_PROGRAMS.mainnet === null`.
 * @param {object} params
 * @returns {object}
 */
function buildAndEncodeSolInvitation(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw solError("Invitation parameters must be a plain object", { status: 400 });
  }
  const { network, profile } = resolveProfileAndNetwork(params);
  assertMainnetFailClosed(network);

  const assetUpper = normalizeAssetName(params.asset).toUpperCase();
  const policy = resolveSolPolicy({
    profile,
    asset: assetUpper.toLowerCase(),
    programId: params.program !== undefined ? params.program : params.programId,
    mint: params.mint,
  });

  const noidMicronoid = resolveUnitString({
    units: params.noid_micronoid ?? params.noidMicronoid,
    decimal: params.noid_amount ?? params.noidAmount,
    decimals: 6,
    label: "noid_micronoid",
  });
  const solAmountUnits = resolveUnitString({
    units: params.sol_amount_units ?? params.solAmountUnits,
    decimal: params.sol_amount ?? params.solAmount,
    decimals: policy.assetSpec.decimals,
    label: "sol_amount_units",
  });

  const candidate = {
    network,
    asset: assetUpper,
    mint: policy.assetSpec.isNative ? null : policy.assetSpec.mint,
    program: policy.programId,
    contract_version: params.contract_version !== undefined ? params.contract_version : 2,
    noid_micronoid: noidMicronoid,
    sol_amount_units: solAmountUnits,
    bob_noid: params.bob_noid !== undefined ? params.bob_noid : params.bobNoid,
    bob_sol: params.bob_sol !== undefined ? params.bob_sol : params.bobSol,
  };

  let invite;
  let canonicalCode;
  try {
    invite = solInvitation.buildSolInvitation(candidate);
    canonicalCode = solInvitation.encodeSolInvite(invite);
  } catch (e) {
    throw solError((e && e.message) || "Invalid Solana invitation parameters", { status: 422 });
  }
  const parsed = parseSolInvitationInput(canonicalCode);
  return {
    ok: true,
    invite,
    code: canonicalCode,
    canonicalCode,
    canonicalJson: parsed.canonicalJson,
    fields: parsed.fields,
    profile: parsed.profile,
    network: parsed.network,
    cluster: parsed.cluster,
    asset: parsed.asset,
    freezeWarning: parsed.freezeWarning,
    stablecoinIssuerFreezeRisk: parsed.stablecoinIssuerFreezeRisk,
  };
}

// ------------------------------------------------------------------ Process & Tool Runners

function resolveDefaultSwapCli(fsMod = fs) {
  if (process.env.NO1D_DEV_SWAP_CLI) return process.env.NO1D_DEV_SWAP_CLI;
  const exe = process.platform === "win32" ? "swap-cli.exe" : "swap-cli";
  const rel = path.join(REPO_ROOT, "swap-cli", "target", "release", exe);
  if (fsMod.existsSync(rel)) return rel;
  const dbg = path.join(REPO_ROOT, "swap-cli", "target", "debug", exe);
  if (fsMod.existsSync(dbg)) return dbg;
  return rel;
}

function resolveToolPaths(deps = {}) {
  const fsMod = deps.fs || fs;
  return {
    nodePath: deps.nodePath || process.execPath,
    liveJsPath: deps.liveJsPath || path.join(REPO_ROOT, "sol", "scripts", "live.js"),
    swapCliPath: deps.swapCliPath || resolveDefaultSwapCli(fsMod),
    curlPath: deps.curlPath || (process.platform === "win32" ? null : "/usr/bin/curl"),
  };
}

function assertCleanArgv(args) {
  for (const a of args) {
    if (typeof a !== "string" || a.includes("\0")) {
      throw solError("Invalid CLI argument", { status: 400 });
    }
  }
  return args;
}

function buildChildEnv(toolKind, opts = {}) {
  if (toolKind === "liveJs" && opts.passphrase !== undefined) {
    throw new Error("Internal invariant: live.js must NEVER receive SWAP_PASSPHRASE");
  }
  const parent = opts.parentEnv || process.env;
  const env = {};
  for (const k of SAFE_ENV_KEYS) {
    if (typeof parent[k] === "string" && parent[k].length > 0) env[k] = parent[k];
  }
  if (typeof opts.noidSwapHome === "string" && opts.noidSwapHome.length > 0) {
    env.NOID_SWAP_HOME = opts.noidSwapHome;
  }
  if (toolKind === "liveJs" && (process.versions.electron || opts.electronRunAsNode)) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  if (toolKind === "swapCli" && typeof opts.passphrase === "string") {
    env.SWAP_PASSPHRASE = opts.passphrase;
  }
  return env;
}

async function resolvePassphrase(deps, ctx) {
  let pass;
  if (typeof deps.getPassphrase === "function") {
    pass = await deps.getPassphrase(ctx);
  } else if (typeof deps.passphrase === "string") {
    pass = deps.passphrase;
  }
  if (typeof pass !== "string" || pass.length < 12 || pass.includes("\0")) {
    throw solError(
      "Server passphrase store is locked or unavailable (< 12 chars). Unlock the vault or set SWAP_PASSPHRASE on the server process before signing or sealing Solana swaps.",
      { status: 409, code: "PASSPHRASE_UNAVAILABLE" }
    );
  }
  return pass;
}

function runSpawnCaptured(bin, args, { env, cwd, stdinBuf, timeoutMs = 120_000, killGraceMs, spawnFn = childProcess.spawn }) {
  assertCleanArgv(args);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(bin, args, {
        shell: false,
        windowsHide: true,
        env,
        cwd,
        stdio: [stdinBuf !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (e) {
      if (Buffer.isBuffer(stdinBuf)) stdinBuf.fill(0);
      resolve({ code: null, signal: null, error: e, timedOut: false, stdout: "", stderr: "" });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let wipeStdin = () => {};

    const effectiveKillGrace =
      typeof killGraceMs === "number" && killGraceMs >= 0
        ? killGraceMs
        : Math.min(5_000, Math.max(50, timeoutMs));

    const finish = (code, signal, error = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      wipeStdin();
      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);
      const stdout = outBuf.toString("utf8");
      const stderr = errBuf.toString("utf8");
      outBuf.fill(0);
      errBuf.fill(0);
      for (const c of outChunks) if (Buffer.isBuffer(c)) c.fill(0);
      for (const c of errChunks) if (Buffer.isBuffer(c)) c.fill(0);
      resolve({ code: timedOut ? null : code, signal, error, timedOut, stdout, stderr });
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          killTimer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            finish(null, "SIGKILL", null);
          }, effectiveKillGrace);
          if (typeof killTimer.unref === "function") killTimer.unref();
        }, timeoutMs)
      : null;
    if (timer && typeof timer.unref === "function") timer.unref();

    if (child.stdout) {
      child.stdout.on("data", (c) => {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        if (outLen < MAX_CHILD_OUTPUT_BYTES) {
          outChunks.push(b);
          outLen += b.length;
        }
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (c) => {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        if (errLen < MAX_CHILD_OUTPUT_BYTES) {
          errChunks.push(b);
          errLen += b.length;
        }
      });
    }
    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (stdinBuf !== undefined) {
        const buf = Buffer.isBuffer(stdinBuf) ? stdinBuf : Buffer.from(String(stdinBuf), "utf8");
        let wiped = false;
        const wipe = () => {
          if (wiped) return;
          wiped = true;
          buf.fill(0);
        };
        wipeStdin = wipe;
        child.stdin.once("close", wipe);
        child.stdin.once("error", wipe);
        try {
          child.stdin.end(buf, wipe);
        } catch {
          wipe();
        }
      }
    }

    let exitInfo = null;
    let streamsOpen = (child.stdout ? 1 : 0) + (child.stderr ? 1 : 0);
    const maybeFinish = () => {
      if (exitInfo && streamsOpen <= 0) {
        finish(exitInfo.code, exitInfo.signal);
      }
    };
    if (child.stdout) child.stdout.once("close", () => { streamsOpen--; maybeFinish(); });
    if (child.stderr) child.stderr.once("close", () => { streamsOpen--; maybeFinish(); });
    child.once("error", (e) => finish(null, null, e));
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      maybeFinish();
    });
    child.once("close", (code, signal) => {
      if (!exitInfo) exitInfo = { code, signal };
      maybeFinish();
    });
  });
}

function runExecFileCaptured(bin, args, { env, cwd, timeoutMs = 120_000, execFileFn }) {
  assertCleanArgv(args);
  return new Promise((resolve) => {
    execFileFn(
      bin,
      args,
      { env, cwd, timeout: timeoutMs, maxBuffer: MAX_CHILD_OUTPUT_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, signal: null, error: null, timedOut: false, stdout: String(stdout || ""), stderr: String(stderr || "") });
          return;
        }
        const code = typeof error.code === "number" ? error.code : null;
        resolve({
          code,
          signal: error.signal || null,
          error: code === null ? error : null,
          timedOut: Boolean(error.killed && error.signal === "SIGTERM"),
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

async function execTool(bin, args, opts = {}, deps = {}) {
  const toolKind = opts.toolKind || "liveJs";
  const env = opts.env || buildChildEnv(toolKind, {
    ...opts,
    electronRunAsNode: opts.electronRunAsNode !== undefined ? opts.electronRunAsNode : Boolean(deps.electronRunAsNode),
  });
  const effectiveTimeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : deps.timeoutMs;
  try {
    if (opts.stdinBuf === undefined && typeof deps.execFile === "function") {
      return await runExecFileCaptured(bin, args, {
        env,
        cwd: opts.cwd,
        timeoutMs: effectiveTimeoutMs,
        execFileFn: deps.execFile,
      });
    }
    return await runSpawnCaptured(bin, args, {
      env,
      cwd: opts.cwd,
      stdinBuf: opts.stdinBuf,
      timeoutMs: effectiveTimeoutMs,
      killGraceMs: deps.killGraceMs,
      spawnFn: deps.spawn || childProcess.spawn,
    });
  } finally {
    if (env && Object.prototype.hasOwnProperty.call(env, "SWAP_PASSPHRASE")) {
      delete env.SWAP_PASSPHRASE;
    }
  }
}

function parseJsonToolOutput(res, label, scrubOpts = {}) {
  if (res.error) {
    throw solError(`${label} could not be started: ${scrubUrlCreds(res.error.message || res.error, scrubOpts)}`, {
      status: 500,
    });
  }
  if (res.timedOut) {
    throw solError(`${label} timed out`, { status: 504 });
  }
  if (res.code !== 0) {
    const detail = scrubUrlCreds(res.stderr || res.stdout || `exit ${res.code}`, scrubOpts);
    throw solError(`${label} failed (exit ${res.code}): ${detail}`, { status: 400 });
  }
  try {
    return JSON.parse(String(res.stdout || "").trim());
  } catch {
    throw solError(`${label} produced invalid JSON output`, { status: 500 });
  }
}

function buildLiveRpcFlags({ profile, rpc, rpc2, allowSingleRpc, allowPlainHttp, genesisHash, commitment }) {
  const { urls, allowSingleRpc: single } = validateRpcList({ profile, rpc, rpc2, allowSingleRpc, allowPlainHttp });
  if (isRehearsalLike(profile) && urls.length < 1) {
    throw solError("sol-rehearsal requires an explicit localnet RPC URL", { status: 400 });
  }
  const args = ["--cluster", profileMeta(profile).cluster];
  if (urls.length >= 1) args.push("--rpc", urls[0]);
  if (urls.length >= 2) args.push("--rpc-2", urls[1]);
  if (single && urls.length < 2 && !isMainnetLike(profile)) args.push("--allow-single-rpc");
  if (genesisHash !== undefined && genesisHash !== null && genesisHash !== "") {
    if (isMainnetLike(profile)) {
      throw solError("--genesis-hash is forbidden on sol-mainnet", { status: 400 });
    }
    solInvitation.decodePubkey(String(genesisHash));
    args.push("--genesis-hash", String(genesisHash));
  }
  if (commitment !== undefined && commitment !== null && commitment !== "") {
    const c = String(commitment).trim();
    if (!DEFAULT_COMMITMENTS.has(c)) {
      throw solError(`Invalid Solana commitment "${stripControlChars(c)}"`, { status: 400 });
    }
    if (isMainnetLike(profile) && c === "processed") {
      throw solError('--commitment processed is forbidden on sol-mainnet', { status: 400 });
    }
    args.push("--commitment", c);
  }
  return { args, urls };
}

function validateTransportFlags({ url, allowPlainHttp, curlPath }) {
  const args = [];
  if (typeof url === "string" && url.toLowerCase().startsWith("https://")) {
    args.push("--transport", "curl");
    if (curlPath) args.push("--curl-path", curlPath);
  } else if (typeof url === "string" && url.toLowerCase().startsWith("http://") && !isLoopbackHost(new URL(url).hostname)) {
    if (allowPlainHttp !== true) {
      throw solError("Plain HTTP to non-loopback RPC host is refused", { status: 400 });
    }
    args.push("--allow-plain-http");
  }
  return args;
}

// ------------------------------------------------------------------ Swap Creation & Keygen

function assertValidNoidAddress(addr, fieldName) {
  if (typeof addr !== "string") {
    throw solError(`${fieldName} must be an o1... Parano1d address`, { status: 400 });
  }
  const dec = decodeBech32m(addr, "o", 32);
  if (!dec.ok) {
    throw solError(`${fieldName} is invalid: ${dec.reason}`, { status: 400 });
  }
  if (dec.bytes.every((b) => b === 0)) {
    throw solError(`${fieldName} must not be the all-zero address`, { status: 400 });
  }
  return addr;
}

function validateSolPartyPubkey(pubkey, fieldName, policy) {
  if (typeof pubkey !== "string" || pubkey.trim() !== pubkey) {
    throw solError(`${fieldName} must be a trimmed canonical Base58 pubkey`, { status: 400 });
  }
  let bytes;
  try {
    bytes = solInvitation.decodePubkey(pubkey);
  } catch (e) {
    throw solError(`${fieldName} invalid: ${e.message}`, { status: 400 });
  }
  if (bytes.every((b) => b === 0) || solInvitation.isReservedSolanaPubkey(pubkey)) {
    throw solError(`${fieldName} cannot be zero or a reserved Solana pubkey`, { status: 400 });
  }
  if (!solInvitation.isOnEd25519Curve(bytes)) {
    throw solError(`${fieldName} must be an on-curve Ed25519 pubkey (off-curve PDAs cannot sign)`, { status: 400 });
  }
  if (pubkey === policy.programId || (!policy.assetSpec.isNative && pubkey === policy.mint)) {
    throw solError(`${fieldName} must not equal programId or token mint`, { status: 400 });
  }
  return pubkey;
}

/**
 * Generate an optional throwaway Solana keypair via `live.js keygen --stdout`,
 * seal it via `swap-cli sol solkey new --seed-stdin`, and create Alice or Bob's `.sol.json`.
 */
/**
 * Makes one Solana key with `live.js keygen --stdout` and seals it into OUTFILE with `swap-cli sol solkey new --out` under PASSPHRASE
 * (the passphrase goes by environment, the seed by stdin, never by argument). Returns the address. The seed is wiped from memory after the pipe.
 */
async function sealFreshSolKey({ outFile, cwd, passphrase, policy, deps, tools }) {
  const kgRes = await execTool(tools.nodePath, [tools.liveJsPath, "keygen", "--stdout"], { toolKind: "liveJs", cwd }, deps);
  let kgJson;
  let kgBuf;
  try {
    kgJson = parseJsonToolOutput(kgRes, "live.js keygen");
    if (!kgJson || typeof kgJson.address !== "string" || typeof kgJson.seedHex !== "string") {
      throw solError("live.js keygen returned unexpected shape", { status: 500 });
    }
    const pubkey = validateSolPartyPubkey(kgJson.address, "generated Solana pubkey", policy);
    kgBuf = Buffer.from(JSON.stringify({ address: kgJson.address, seedHex: kgJson.seedHex }) + "\n", "utf8");
    kgJson.seedHex = "";
    const skArgs = ["sol", "solkey", "new", "--out", outFile, "--pubkey", pubkey, "--seed-stdin", "--passphrase-env", "SWAP_PASSPHRASE"];
    if (deps.fastKdf === true) skArgs.push("--fast-kdf");
    const skRes = await execTool(tools.swapCliPath, skArgs, { toolKind: "swapCli", passphrase, noidSwapHome: deps.noidSwapHome, cwd, stdinBuf: kgBuf }, deps);
    parseJsonToolOutput(skRes, "swap-cli sol solkey new", { secrets: [passphrase] });
    return pubkey;
  } finally {
    if (kgBuf) kgBuf.fill(0);
    if (kgJson && typeof kgJson === "object") kgJson.seedHex = "";
  }
}

/**
 * The seller's key for a posted Solana offer (0.4.1): a fresh key sealed into OFFERDIR/sol-key.json under the vault passphrase of the swap name SWAPID, the name
 * the swap made from this offer will have, so that `new-bob --sol-key` opens it with the one passphrase it uses for the swap too. Mainnet only (the offer is).
 * Nothing is deleted here: if the seal fails after the key file may exist, the folder stays as it is. Returns { pubkey, keyFile }.
 */
async function makeOfferKey(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const solDir = params.solDir || deps.solDir;
  const offerDir = params.offerDir;
  const swapId = normalizeSwapFilename(params.swapId).slice(0, -".sol.json".length);
  if (typeof offerDir !== "string" || !path.isAbsolute(offerDir)) throw solError("offerDir must be an absolute folder", { status: 400 });
  assertPlainDirectory(offerDir, "offerDir", fsMod);
  const pinned = solInvitation.SOL_PINNED_PROGRAMS.mainnet;
  if (typeof pinned !== "string") throw solError("Solana mainnet is not available in this release", { status: 409, code: "MAINNET_NOT_DEPLOYED" });
  const policy = resolveSolPolicy({ profile: "sol-mainnet", asset: "sol", programId: pinned });
  assertMainnetFailClosed(policy.profile);
  if (typeof deps.beforeCreate === "function") {
    await deps.beforeCreate({ swapId, role: "bob", profile: policy.profile, asset: policy.asset, needsPassphrase: true });
  }
  if (typeof deps.ensureSolDir === "function") {
    await deps.ensureSolDir(solDir, { swapId, role: "bob", needsPassphrase: true });
  }
  const keyFile = path.join(offerDir, OFFER_KEY_FILE);
  if (fsMod.existsSync(keyFile)) throw solError("This offer already has a key; it is never replaced", { status: 409 });
  const passphrase = await resolvePassphrase(deps, { swapId, swapPath: keyFile, role: "bob", action: "offer-key" });
  const pubkey = await sealFreshSolKey({ outFile: keyFile, cwd: offerDir, passphrase, policy, deps, tools });
  return { pubkey, keyFile };
}

async function keygenAndCreateSwap(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const solDir = params.solDir || deps.solDir;
  const filename = normalizeSwapFilename(params.id);
  const stem = filename.slice(0, -".sol.json".length);

  const role = params.role;
  if (role !== "alice" && role !== "bob") {
    throw solError('role must be "alice" or "bob"', { status: 400 });
  }
  const policy = resolveSolPolicy({
    profile: params.profile,
    asset: params.asset,
    programId: params.programId,
  });

  const amountMicronoid = resolveUnitString({
    units: params.amountMicronoid,
    decimal: params.noidAmount,
    decimals: 6,
    label: "amount_micronoid",
  });
  const solAmountUnits = resolveUnitString({
    units: params.solAmountUnits,
    decimal: params.solAmount,
    decimals: policy.assetSpec.decimals,
    label: "sol_amount_units",
  });

  // Collect any Parano1d RPC inputs and enforce fail-closed remote Parano1d mode rules (pair, ack, and REMOTE_CAPS on both sides).
  const rawNoidUrls = [];
  if (Array.isArray(params.noidRpc)) {
    for (const item of params.noidRpc) {
      if (typeof item === "string" && item.trim()) rawNoidUrls.push(item.trim());
    }
  } else if (typeof params.noidRpc === "string" && params.noidRpc.trim()) {
    rawNoidUrls.push(params.noidRpc.trim());
  }
  if (typeof params.noidRpc2 === "string" && params.noidRpc2.trim()) {
    rawNoidUrls.push(params.noidRpc2.trim());
  }
  const isRemoteNoid = params.remoteNoid === true || isPrimaryRemoteNoid(rawNoidUrls);
  if (!isRemoteNoid && rawNoidUrls.length === 2 && NR.isRemoteNoidUrl(rawNoidUrls[1])) {
    const secProb = NR.remoteUrlProblem(rawNoidUrls[1]);
    if (secProb) {
      throw solError(`Second Parano1d RPC URL rejected: ${secProb}`, { status: 400 });
    }
  }
  if (isRemoteNoid) {
    const pairProb = NR.pairProblem(rawNoidUrls[0], rawNoidUrls[1]);
    if (pairProb) {
      throw solError(
        `Remote Parano1d mode requires 2 distinct public https:// Parano1d RPC URLs (${pairProb.key}: ${pairProb.why})`,
        { status: 400 }
      );
    }
    const remoteAck =
      params.remoteNoidAck === true ||
      params.noidRemoteAck === true ||
      (Array.isArray(params.statements) && params.statements.includes("remote_noid_nodes"));
    if (!remoteAck) {
      throw solError(
        "Remote Parano1d mode requires explicit remote_noid_nodes acknowledgment before creating a Solana swap",
        { status: 400, code: "REMOTE_NOID_ACK_REQUIRED" }
      );
    }
    const noidBig = BigInt(amountMicronoid);
    const maxNoidRemote = NR.capped(policy.networkSpec.maxNoidMicro, "NOID", { decimals: 6 });
    if (maxNoidRemote === 0n || noidBig > maxNoidRemote) {
      const capLabel = NR.capTextFor("NOID") || "the remote cap";
      throw solError(
        `amount_micronoid ${amountMicronoid} exceeds the remote Parano1d mode cap (${capLabel}; max ${maxNoidRemote} micro-NOID)`,
        { status: 400, code: "REMOTE_CAP_EXCEEDED" }
      );
    }
    const solAmtBig = BigInt(solAmountUnits);
    const maxAssetRemote = NR.capped(policy.assetSpec.maxBaseUnits, policy.symbol, {
      decimals: policy.assetSpec.decimals,
      chain: "sol",
    });
    if (maxAssetRemote === 0n || solAmtBig > maxAssetRemote) {
      const capLabel = NR.capTextFor(policy.symbol) || "the remote cap";
      throw solError(
        `sol_amount_units ${solAmountUnits} exceeds the remote Parano1d mode cap for ${policy.symbol} (${capLabel}; max ${maxAssetRemote} base units)`,
        { status: 400, code: "REMOTE_CAP_EXCEEDED" }
      );
    }
  }

  let timelockStr = null;
  if (params.timelock !== undefined && params.timelock !== null && params.timelock !== "") {
    timelockStr = String(params.timelock).trim();
    if (!POS_UINT_RE.test(timelockStr)) {
      throw solError("timelock must be a positive Unix timestamp integer", { status: 400 });
    }
  }

  const generateSolKey = Boolean(params.generateSolKey);
  const generateNoidWallet = params.generateNoidWallet === true;
  const hasNoidPayout = params.noidPayout !== undefined && params.noidPayout !== null && params.noidPayout !== "";
  if (role !== "alice" && (generateNoidWallet || hasNoidPayout)) {
    throw solError("Managed Parano1d swap wallet (generate_noid_wallet / noid_payout) is only supported for Alice", {
      status: 400,
    });
  }
  if (!generateNoidWallet && hasNoidPayout) {
    throw solError("noid_payout requires generate_noid_wallet=true", { status: 400 });
  }
  let validatedNoidPayout = null;
  if (generateNoidWallet) {
    validatedNoidPayout = assertValidNoidAddress(params.noidPayout, "noid_payout");
    const checkedBobNoid = assertValidNoidAddress(params.bobNoid, "bob_noid");
    if (validatedNoidPayout === checkedBobNoid) {
      throw solError("noid_payout must be distinct from bob_noid", { status: 400 });
    }
  }
  // A swap made from a posted offer: the key file the offer folder holds (see makeOfferKey). Only Bob's, never with a second key, and only a plain file of its own.
  let offerKey = null;
  if (params.offerKey !== undefined && params.offerKey !== null) {
    if (role !== "bob") throw solError("An offer's key belongs to the person who gives SOL or USDC", { status: 400 });
    if (generateSolKey) throw solError("A swap made from an offer uses the offer's key; it cannot also make a new one", { status: 400 });
    const ok = params.offerKey;
    if (typeof ok !== "object" || typeof ok.keyFile !== "string" || !path.isAbsolute(ok.keyFile) || path.basename(ok.keyFile) !== OFFER_KEY_FILE || typeof ok.pubkey !== "string") {
      throw solError("The offer's key is not usable", { status: 400 });
    }
    let kst;
    try {
      kst = fsMod.lstatSync(ok.keyFile);
    } catch {
      throw solError("The offer's key file is missing; the swap was not made", { status: 409 });
    }
    if (!kst.isFile() || kst.isSymbolicLink()) throw solError("The offer's key file is not a plain file; the swap was not made", { status: 409 });
    offerKey = { keyFile: ok.keyFile, pubkey: validateSolPartyPubkey(ok.pubkey, "offer key", policy) };
  }
  const needsPassphrase = role === "alice" || generateSolKey || offerKey !== null;

  if (typeof deps.beforeCreate === "function") {
    await deps.beforeCreate({ swapId: stem, role, profile: policy.profile, asset: policy.asset, needsPassphrase });
  }

  if (typeof deps.ensureSolDir === "function") {
    await deps.ensureSolDir(solDir, { swapId: stem, role, needsPassphrase });
  }

  const swapPath = containSolSwapPath(solDir, filename, { mustExist: false, fs: fsMod });
  if (fsMod.existsSync(swapPath)) {
    throw solError(`Swap file already exists: ${path.basename(swapPath)}`, { status: 409 });
  }
  const realDir = path.dirname(swapPath);

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(realDir, { swapId: stem, action: "create" });
  }

  const passphrase = needsPassphrase
    ? await resolvePassphrase(deps, { swapId: stem, swapPath, role, action: "create" })
    : undefined;

  let tmpSecDir = null;
  let tmpSolKeyFile = null;
  let tmpNoidWalletFile = null;
  let tmpBundleFile = null;
  let generatedPubkey = null;

  try {
    if (generateSolKey) {
      tmpSecDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-sol-create-"));
      if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpSecDir, 0o700);
      tmpSolKeyFile = path.join(tmpSecDir, "solkey.json");
      generatedPubkey = await sealFreshSolKey({ outFile: tmpSolKeyFile, cwd: realDir, passphrase, policy, deps, tools });
    } else if (offerKey) {
      // Bob's swap from a posted offer: the key was made and sealed when the offer was prepared (makeOfferKey), under the passphrase of this swap's name.
      // It is read by `new-bob --sol-key` and never written, moved or deleted here: it stays in its offer folder.
      generatedPubkey = offerKey.pubkey;
    }

    if (role === "alice") {
      const bobNoid = assertValidNoidAddress(params.bobNoid, "bob_noid");
      const aliceNoid = generateNoidWallet ? null : assertValidNoidAddress(params.aliceNoid, "alice_noid");
      if (generateNoidWallet) {
        if (!tmpSecDir) {
          tmpSecDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-sol-create-"));
          if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpSecDir, 0o700);
        }
        tmpNoidWalletFile = path.join(tmpSecDir, "noid-wallet.json");
        const wnArgs = ["wallet", "new", "--out", tmpNoidWalletFile, "--passphrase-env", "SWAP_PASSPHRASE"];
        if (deps.fastKdf === true) wnArgs.push("--fast-kdf");
        const wnRes = await execTool(
          tools.swapCliPath,
          wnArgs,
          { toolKind: "swapCli", passphrase, noidSwapHome: deps.noidSwapHome, cwd: realDir },
          deps
        );
        const wnOut = parseJsonToolOutput(wnRes, "swap-cli wallet new", { secrets: [passphrase] });
        if (!wnOut || typeof wnOut.address !== "string") {
          throw solError("swap-cli wallet new returned unexpected shape", { status: 500 });
        }
        const genNoidAddr = assertValidNoidAddress(wnOut.address, "generated NOID wallet address");
        if (genNoidAddr === validatedNoidPayout || genNoidAddr === bobNoid) {
          throw solError("Generated NOID wallet address collided with payout or counterparty address", { status: 500 });
        }
      }
      const aliceReceiverRaw = generatedPubkey || params.aliceReceiver;
      if (generatedPubkey && params.aliceReceiver && params.aliceReceiver !== generatedPubkey) {
        throw solError("alice_receiver disagrees with generated Solana keypair", { status: 400 });
      }
      const aliceReceiver = validateSolPartyPubkey(aliceReceiverRaw, "alice_receiver", policy);
      const bobSender = validateSolPartyPubkey(params.bobSender, "bob_sender", policy);
      if (aliceReceiver === bobSender) {
        throw solError("alice_receiver and bob_sender must be distinct Solana pubkeys", { status: 400 });
      }
      const feeEst = params.feeEstimate !== undefined && params.feeEstimate !== null
        ? String(params.feeEstimate).trim()
        : DEFAULT_FEE_ESTIMATE_MICRONOID;
      if (!UINT_RE.test(feeEst)) {
        throw solError("fee_estimate must be a non-negative integer", { status: 400 });
      }
      let hCreateRaw = params.hCreate;
      if ((hCreateRaw === undefined || hCreateRaw === null || hCreateRaw === "") && rawNoidUrls.length > 0) {
        const mainnet = isMainnetLike(policy.profile);
        if (mainnet && params.allowPlainHttp === true) {
          throw solError("sol-mainnet forbids --allow-plain-http", { status: 400 });
        }
        const useDual = isRemoteNoid || mainnet || rawNoidUrls.length > 1;
        if (useDual) {
          const pair = validateRpcList({
            profile: policy.profile,
            rpc: params.noidRpc,
            rpc2: params.noidRpc2,
            allowSingleRpc: false,
            allowPlainHttp: mainnet ? false : params.allowPlainHttp === true,
            label: "Parano1d",
            remoteNoid: isRemoteNoid,
          });
          if (pair.urls.length < 2) {
            throw solError(`${policy.profile} requires 2 distinct Parano1d RPC URLs to auto-fetch h_create`, {
              status: 400,
            });
          }
          const clients = pair.urls.map((u) => new HttpJsonRpc(u, "noid", { fetch: deps.fetch }));
          let tips;
          try {
            tips = await Promise.all(
              clients.map(async (client) => {
                const tip = await client.call("paranoid_blockCount", []);
                if (!Number.isSafeInteger(tip) || tip <= 0) {
                  throw new Error("invalid tip height from Parano1d RPC");
                }
                return tip;
              })
            );
          } catch (e) {
            throw solError(
              `Failed to query Parano1d tip height for h_create: ${scrubUrlCreds((e && e.message) || e, { urls: pair.urls })}`,
              { status: 502 }
            );
          }
          if (Math.abs(tips[0] - tips[1]) > 2) {
            throw solError(
              `Parano1d RPC tip heights diverge by more than 2 blocks (${tips[0]} vs ${tips[1]}); refusing to auto-fill h_create`,
              { status: 502, code: "RPC_TIP_DIVERGENCE" }
            );
          }
          hCreateRaw = String(Math.min(tips[0], tips[1]));
        } else {
          const cleanNoidRpc = validateOneRpcUrl(rawNoidUrls[0], params.allowPlainHttp === true, { mainnet: false });
          const client = new HttpJsonRpc(cleanNoidRpc, "noid", { fetch: deps.fetch });
          try {
            const tip = await client.call("paranoid_blockCount", []);
            if (!Number.isSafeInteger(tip) || tip <= 0) {
              throw new Error("invalid tip height from Parano1d RPC");
            }
            hCreateRaw = String(tip);
          } catch (e) {
            throw solError(
              `Failed to query Parano1d tip height for h_create: ${scrubUrlCreds((e && e.message) || e, { urls: [cleanNoidRpc] })}`,
              { status: 502 }
            );
          }
        }
      }
      const hCreate = String(hCreateRaw ?? "").trim();
      if (!POS_UINT_RE.test(hCreate)) {
        throw solError("h_create must be a positive Parano1d block height", { status: 400 });
      }

      const bundlePath = containSiblingFile(realDir, stem, ".bundle.json", fsMod);
      if (fsMod.existsSync(bundlePath)) {
        throw solError(`Bundle file already exists: ${path.basename(bundlePath)}`, { status: 409 });
      }

      const args = [
        "sol",
        "new-alice",
        "--out",
        swapPath,
        "--bundle",
        bundlePath,
        "--profile",
        policy.profile,
        "--asset",
        policy.asset,
        "--sol-amount-units",
        solAmountUnits,
        "--program-id",
        policy.programId,
        "--alice-receiver",
        aliceReceiver,
        "--bob-sender",
        bobSender,
        "--bob-noid",
        bobNoid,
        "--amount-micronoid",
        amountMicronoid,
        "--fee-estimate",
        feeEst,
        "--h-create",
        hCreate,
        "--passphrase-env",
        "SWAP_PASSPHRASE",
      ];
      if (generateNoidWallet) {
        args.push("--wallet", tmpNoidWalletFile, "--payout", validatedNoidPayout);
      } else {
        args.push("--alice-noid", aliceNoid);
      }
      if (timelockStr !== null) args.push("--timelock", timelockStr);
      if (tmpSolKeyFile) args.push("--sol-key", tmpSolKeyFile);
      if (deps.fastKdf === true) args.push("--fast-kdf");

      const res = await execTool(
        tools.swapCliPath,
        args,
        { toolKind: "swapCli", passphrase, noidSwapHome: deps.noidSwapHome, cwd: realDir },
        deps
      );
      const cliOut = parseJsonToolOutput(res, "swap-cli sol new-alice", { secrets: [passphrase] });
      const swap = readSolSwapPublic(swapPath, { fs: fsMod });
      return {
        ok: true,
        swap,
        bundleFile: path.basename(bundlePath),
        cli: secrets.redactDeep(cliOut),
      };
    }

    // Bob swap creation
    const bobNoid = assertValidNoidAddress(params.bobNoid, "bob_noid");
    const bobSenderRaw = generatedPubkey || params.bobSender;
    if (generatedPubkey && params.bobSender && params.bobSender !== generatedPubkey) {
      throw solError("bob_sender disagrees with generated Solana keypair", { status: 400 });
    }
    const bobSender = validateSolPartyPubkey(bobSenderRaw, "bob_sender", policy);
    const aliceReceiver = params.aliceReceiver
      ? validateSolPartyPubkey(params.aliceReceiver, "alice_receiver", policy)
      : null;

    let bundlePathToUse;
    if (params.bundleId) {
      const bundleStem = String(params.bundleId).replace(/\.bundle\.json$/i, "");
      bundlePathToUse = containSiblingFile(realDir, bundleStem, ".bundle.json", fsMod);
      if (!fsMod.existsSync(bundlePathToUse)) {
        throw solError("Referenced bundle file not found", { status: 404 });
      }
    } else if (params.bundlePath && deps.allowBundlePath === true) {
      bundlePathToUse = path.resolve(String(params.bundlePath));
    } else if (params.bundle !== undefined && params.bundle !== null) {
      const bundleText = typeof params.bundle === "string"
        ? params.bundle
        : JSON.stringify(params.bundle);
      if (Buffer.byteLength(bundleText, "utf8") > MAX_SWAP_FILE_BYTES) {
        throw solError("Bundle exceeds maximum allowed size", { status: 400 });
      }
      if (!tmpSecDir) {
        tmpSecDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-sol-create-"));
        if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpSecDir, 0o700);
      }
      tmpBundleFile = path.join(tmpSecDir, "alice.bundle.json");
      fsMod.writeFileSync(tmpBundleFile, bundleText, { flag: "wx", mode: 0o600 });
      bundlePathToUse = tmpBundleFile;
    } else {
      throw solError("When you give SOL or USDC, the other person's file is required", { status: 400 });
    }

    // P0-1 (Claude 03:C-1): Refuse unsafe seller refund windows (e.g. 30-day timelock trap) at bundle import!
    const importNowSec =
      typeof deps.now === "function" ? Math.floor(deps.now() / 1000) : Math.floor(Date.now() / 1000);
    let parsedBundleForCheck = null;
    try {
      const rawBundleText =
        params.bundle !== undefined && params.bundle !== null
          ? typeof params.bundle === "string"
            ? params.bundle
            : JSON.stringify(params.bundle)
          : fsMod.readFileSync(bundlePathToUse, "utf8");
      parsedBundleForCheck = JSON.parse(rawBundleText);
    } catch {
      parsedBundleForCheck = null;
    }
    const bundleTimelock =
      parsedBundleForCheck &&
      typeof parsedBundleForCheck === "object" &&
      !Array.isArray(parsedBundleForCheck)
        ? (parsedBundleForCheck.sol && parsedBundleForCheck.sol.timelock) ??
          (parsedBundleForCheck.public &&
            parsedBundleForCheck.public.sol &&
            parsedBundleForCheck.public.sol.timelock) ??
          parsedBundleForCheck.timelock ??
          null
        : null;
    if (bundleTimelock !== null && bundleTimelock !== undefined) {
      assertSafeSolTimelockWindow(policy.profile, bundleTimelock, importNowSec, { mode: "bundle" });
    }
    if (timelockStr !== null) {
      assertSafeSolTimelockWindow(policy.profile, Number(timelockStr), importNowSec, { mode: "bundle" });
    }

    const args = [
      "sol",
      "new-bob",
      "--bundle",
      bundlePathToUse,
      "--out",
      swapPath,
      "--profile",
      policy.profile,
      "--asset",
      policy.asset,
      "--sol-amount-units",
      solAmountUnits,
      "--amount-micronoid",
      amountMicronoid,
      "--program-id",
      policy.programId,
      "--bob-noid",
      bobNoid,
      "--bob-sender",
      bobSender,
    ];
    if (aliceReceiver) args.push("--alice-receiver", aliceReceiver);
    if (timelockStr !== null) args.push("--timelock", timelockStr);
    if (tmpSolKeyFile || offerKey) {
      args.push("--sol-key", offerKey ? offerKey.keyFile : tmpSolKeyFile, "--passphrase-env", "SWAP_PASSPHRASE");
      if (deps.fastKdf === true) args.push("--fast-kdf");
    }

    const res = await execTool(
      tools.swapCliPath,
      args,
      { toolKind: "swapCli", passphrase, noidSwapHome: deps.noidSwapHome, cwd: realDir },
      deps
    );
    const cliOut = parseJsonToolOutput(res, "swap-cli sol new-bob", { secrets: passphrase ? [passphrase] : [] });
    const swap = readSolSwapPublic(swapPath, { fs: fsMod });
    return { ok: true, swap, cli: secrets.redactDeep(cliOut) };
  } finally {
    if (tmpNoidWalletFile) {
      secureWipeAndCleanupSecretFile(tmpNoidWalletFile, null, null, fsMod);
    }
    for (const f of [tmpSolKeyFile, tmpBundleFile]) {
      if (f && !(offerKey && f === offerKey.keyFile)) { // an offer's key file is never removed here
        try { if (fsMod.existsSync(f)) fsMod.unlinkSync(f); } catch { /* ignore */ }
      }
    }
    if (tmpSecDir) {
      try { fsMod.rmdirSync(tmpSecDir); } catch { /* ignore */ }
    }
  }
}

// ------------------------------------------------------------------ Intent, Selftest, Tick, Status, Check-Program

async function runSolIntentSet(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const kind = String(params.kind || "").trim().toLowerCase();
  if (!SOL_INTENT_KINDS.includes(kind)) {
    throw solError(`Invalid pending_intent kind "${stripControlChars(params.kind)}": expected ${SOL_INTENT_KINDS.join(", ")}`, {
      status: 400,
    });
  }
  const roleOk = swap.role === "alice" ? kind === "reveal_sol" : kind === "lock_sol" || kind === "refund_sol" || kind === "close_sol";
  if (!roleOk) {
    throw solError(`Role "${swap.role}" cannot record pending_intent kind "${kind}"`, { status: 400 });
  }

  const lockMatch = HEX32_RE.exec(String(params.lockId || "").trim());
  if (!lockMatch) {
    throw solError("lock_id must be a 64-character hex string", { status: 400 });
  }
  const lockIdHex = lockMatch[1].toLowerCase();

  const escrowPda = typeof params.escrowPda === "string" ? params.escrowPda.trim() : "";
  if (!escrowPda || escrowPda !== params.escrowPda) {
    throw solError("escrow_pda must be a trimmed canonical Base58 pubkey", { status: 400 });
  }
  try {
    solInvitation.decodePubkey(escrowPda);
  } catch (e) {
    throw solError(`Invalid escrow_pda: ${e.message}`, { status: 400 });
  }

  const timelockStr = String(params.timelock ?? "").trim();
  if (!POS_UINT_RE.test(timelockStr) || BigInt(timelockStr) > MAX_I64) {
    throw solError("timelock must be a positive 64-bit integer", { status: 400 });
  }

  let signature = null;
  if (params.signature !== undefined && params.signature !== null && params.signature !== "") {
    if (typeof params.signature !== "string" || /\s|[\x00-\x1f\x7f]/.test(params.signature) || params.signature.length > 128) {
      throw solError("signature must be a compact non-whitespace Base58 string", { status: 400 });
    }
    signature = params.signature;
  }

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "intent_set" });
  }

  const args = [
    "sol",
    "intent",
    "set",
    "--swap",
    swapPath,
    "--kind",
    kind,
    "--lock-id",
    lockIdHex,
    "--escrow-pda",
    escrowPda,
    "--timelock",
    timelockStr,
  ];
  if (signature !== null) args.push("--signature", signature);

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const result = parseJsonToolOutput(res, "swap-cli sol intent set");
  return {
    ok: true,
    op: "set",
    result: secrets.redactDeep(result),
    swap: readSolSwapPublic(swapPath, { fs: fsMod }),
  };
}

async function runSolIntentClear(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "intent_clear" });
  }

  const args = ["sol", "intent", "clear", "--swap", swapPath];
  if (params.force === true) args.push("--force");

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const result = parseJsonToolOutput(res, "swap-cli sol intent clear");
  return {
    ok: true,
    op: "clear",
    result: secrets.redactDeep(result),
    swap: readSolSwapPublic(swapPath, { fs: fsMod }),
  };
}

async function runSolSelftest(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);
  if (swap.role !== "bob") {
    throw solError("The self-test is only for swaps where you give SOL or USDC", { status: 400 });
  }

  const mainnet = isMainnetLike(swap.profile);
  if (mainnet && params.allowPlainHttp === true) {
    throw solError("sol-mainnet forbids --allow-plain-http", { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : params.allowPlainHttp === true;

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "selftest" });
  }

  const args = ["sol", "selftest", "--swap", swapPath];
  const urls = [];
  if (params.callHeight !== undefined && params.callHeight !== null && params.callHeight !== "") {
    const ch = String(params.callHeight).trim();
    if (!POS_UINT_RE.test(ch)) {
      throw solError("call_height must be a positive integer", { status: 400 });
    }
    args.push("--call-height", ch);
  } else if (params.noidRpc) {
    const u = validateOneRpcUrl(params.noidRpc, effectiveAllowPlain, { mainnet });
    urls.push(u);
    args.push("--noid-rpc", u, ...validateTransportFlags({ url: u, allowPlainHttp: effectiveAllowPlain, curlPath: tools.curlPath }));
  }

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const result = parseJsonToolOutput(res, "swap-cli sol selftest", { urls });
  return {
    ok: true,
    result: secrets.redactDeep(result),
    swap: readSolSwapPublic(swapPath, { fs: fsMod }),
  };
}

async function runSolTick(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const write = params.write === true;
  const mainnet = isMainnetLike(swap.profile);
  const rehearsal = isRehearsalLike(swap.profile);
  if (mainnet && params.allowPlainHttp === true) {
    throw solError("sol-mainnet forbids --allow-plain-http", { status: 400 });
  }
  if (write && typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "tick_write" });
  }

  const args = ["sol", "tick", "--swap", swapPath];
  const allUrls = [];
  let noidCount = 0;
  let solCount = 0;

  if (params.noidFixture) {
    if (mainnet) throw solError("Fixtures are not permitted on sol-mainnet", { status: 400 });
    const f1 = path.resolve(String(params.noidFixture));
    args.push("--noid-fixture", f1);
    noidCount = 1;
    if (params.noidFixture2) {
      args.push("--noid-fixture", path.resolve(String(params.noidFixture2)));
      noidCount = 2;
    }
  } else {
    const noidRpcList = validateRpcList({
      profile: swap.profile,
      rpc: params.noidRpc,
      rpc2: params.noidRpc2,
      allowSingleRpc: params.allowSingleRpc,
      allowPlainHttp: mainnet ? false : params.allowPlainHttp,
      label: "Parano1d",
    });
    if (noidRpcList.urls.length === 0) {
      throw solError("noid_rpc is required for sol tick", { status: 400 });
    }
    if (noidRpcList.remoteNoid === true && isSolSwapPreLock(swap)) {
      assertSolSwapWithinRemoteCaps(swap);
    }
    noidCount = noidRpcList.urls.length;
    args.push("--noid-rpc", noidRpcList.urls[0]);
    if (noidRpcList.urls[1]) args.push("--noid-rpc-2", noidRpcList.urls[1]);
    if (params.noidRpc2IsRemote === true || noidRpcList.remoteNoid === true || noidRpcList.noidRpc2IsRemote === true) {
      args.push("--noid-rpc2-is-remote");
    }
    allUrls.push(...noidRpcList.urls);
  }

  if (params.solFixture) {
    if (mainnet) throw solError("Fixtures are not permitted on sol-mainnet", { status: 400 });
    args.push("--sol-fixture", path.resolve(String(params.solFixture)));
    solCount = 1;
    if (params.solFixture2) {
      args.push("--sol-fixture-2", path.resolve(String(params.solFixture2)));
      solCount = 2;
    }
  } else {
    const solRpcList = validateRpcList({
      profile: swap.profile,
      rpc: params.solRpc,
      rpc2: params.solRpc2,
      allowSingleRpc: params.allowSingleRpc,
      allowPlainHttp: mainnet ? false : params.allowPlainHttp,
      label: "Solana",
    });
    if (solRpcList.urls.length === 0) {
      throw solError("sol_rpc is required for sol tick", { status: 400 });
    }
    solCount = solRpcList.urls.length;
    args.push("--sol-rpc", solRpcList.urls[0]);
    if (solRpcList.urls[1]) args.push("--sol-rpc-2", solRpcList.urls[1]);
    if (params.solRpc2IsRemote === true) args.push("--sol-rpc2-is-remote");
    allUrls.push(...solRpcList.urls);
  }

  const needsSingleNode = noidCount < 2 || solCount < 2;
  if (mainnet && (params.allowSingleRpc === true || needsSingleNode)) {
    throw solError("sol-mainnet forbids single-node tick: provide 2 distinct Parano1d and 2 distinct Solana RPCs", { status: 400 });
  }
  if (!mainnet && !rehearsal && needsSingleNode && params.allowSingleRpc !== true) {
    throw solError(`${swap.profile} requires 2 distinct RPCs per chain unless allowSingleRpc is explicitly enabled`, { status: 400 });
  }
  const singleNodeOk = !mainnet && needsSingleNode;
  if (singleNodeOk) args.push("--single-node-ok");

  if (allUrls.some((u) => u.toLowerCase().startsWith("https://"))) {
    args.push("--transport", "curl");
    if (tools.curlPath) args.push("--curl-path", tools.curlPath);
  }
  if (params.allowPlainHttp === true && !mainnet) args.push("--allow-plain-http");
  if (params.lockId) {
    const m = HEX32_RE.exec(String(params.lockId).trim());
    if (!m) throw solError("lock_id must be 64 hex chars", { status: 400 });
    args.push("--lock-id", m[1].toLowerCase());
  }
  if (params.escrowPda) {
    solInvitation.decodePubkey(String(params.escrowPda));
    args.push("--escrow-pda", String(params.escrowPda));
  }
  if (params.closedBy) {
    const m = HEX32_RE.exec(String(params.closedBy).trim());
    if (!m) throw solError("closed_by must be a 64-hex Parano1d txid", { status: 400 });
    args.push("--closed-by", m[1].toLowerCase());
  }
  if (params.genesisHash) {
    if (mainnet) throw solError("--sol-genesis-hash is forbidden on sol-mainnet", { status: 400 });
    solInvitation.decodePubkey(String(params.genesisHash));
    args.push("--sol-genesis-hash", String(params.genesisHash));
  }
  if (params.now !== undefined && params.now !== null) {
    if (!POS_UINT_RE.test(String(params.now))) throw solError("now must be a positive integer", { status: 400 });
    args.push("--now", String(params.now));
  }
  if (write) args.push("--write");

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const tick = parseJsonToolOutput(res, "swap-cli sol tick", { urls: allUrls });
  if (Array.isArray(tick.warnings)) {
    tick.warnings = tick.warnings.map((w) => scrubUrlCreds(w, { urls: allUrls }));
  }
  if (Array.isArray(tick.blockers)) {
    tick.blockers = tick.blockers.map((b) => scrubUrlCreds(b, { urls: allUrls }));
  }
  const cleanTick = secrets.redactDeep(tick);
  if (secrets.hasSecretField(cleanTick)) {
    throw solError("Internal guard: secret field leaked from tick output", { status: 500 });
  }
  return {
    ok: true,
    tick: cleanTick,
    swap: readSolSwapPublic(swapPath, {
      fs: fsMod,
      ...(cleanTick && cleanTick.action && cleanTick.action.kind === "refund_noid" ? { refundReady: true } : {}),
      ...(cleanTick && Number.isSafeInteger(cleanTick.noid_tip) ? { noidTip: cleanTick.noid_tip } : {}),
    }),
  };
}

async function runSolStatus(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: swap.profile,
    rpc: params.rpc,
    rpc2: params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const args = [tools.liveJsPath, "status", "--swap", swapPath, ...rpcArgs];
  if (params.lockId) {
    const m = HEX32_RE.exec(String(params.lockId).trim());
    if (!m) throw solError("lock_id must be 64 hex chars", { status: 400 });
    args.push("--lock-id", m[1].toLowerCase());
  }
  if (params.claimCutoffSecs !== undefined && params.claimCutoffSecs !== null) {
    if (!UINT_RE.test(String(params.claimCutoffSecs))) {
      throw solError("claim_cutoff_secs must be a non-negative integer", { status: 400 });
    }
    args.push("--claim-cutoff-secs", String(params.claimCutoffSecs));
  }

  const res = await execTool(tools.nodePath, args, { toolKind: "liveJs", cwd: path.dirname(swapPath) }, deps);
  const rawStatus = parseJsonToolOutput(res, "live.js status", { urls });
  delete rawStatus.revealedSecret;
  if (Array.isArray(rawStatus.warnings)) {
    rawStatus.warnings = rawStatus.warnings.map((w) => scrubUrlCreds(w, { urls }));
  }
  const cleanStatus = secrets.redactDeep(rawStatus);
  if (secrets.hasSecretField(cleanStatus)) {
    throw solError("Internal guard: secret field leaked from status output", { status: 500 });
  }
  return {
    ok: true,
    status: cleanStatus,
    swap,
    freezeWarning: swap.freezeWarning,
    stablecoinIssuerFreezeRisk: swap.stablecoinIssuerFreezeRisk,
  };
}

async function runSolBalance(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const address =
    swap.hasSolKey && swap.solKeyPubkey
      ? swap.solKeyPubkey
      : swap.role === "alice"
        ? swap.aliceReceiver
        : swap.bobSender;
  if (typeof address !== "string" || !address) {
    throw solError(`Swap "${swap.id}" has no Solana address to check`, { status: 400 });
  }
  try {
    solInvitation.decodePubkey(address);
  } catch (e) {
    throw solError(`Invalid swap Solana address: ${e.message}`, { status: 400 });
  }

  const requestedAsset =
    params.asset !== undefined && params.asset !== null && params.asset !== ""
      ? resolveSolPolicy({ profile: swap.profile, asset: params.asset, programId: swap.programId }).asset
      : swap.asset;

  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: swap.profile,
    rpc: params.rpc,
    rpc2: params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const args = [tools.liveJsPath, "balance", "--address", address, "--asset", requestedAsset, ...rpcArgs];

  const res = await execTool(tools.nodePath, args, { toolKind: "liveJs", cwd: path.dirname(swapPath) }, deps);
  const parsed = parseJsonToolOutput(res, "live.js balance", { urls });
  if (Array.isArray(parsed.warnings)) {
    parsed.warnings = parsed.warnings.map((w) => scrubUrlCreds(w, { urls }));
  }
  const cleanBalance = secrets.redactDeep(parsed);
  if (secrets.hasSecretField(cleanBalance)) {
    throw solError("Internal guard: secret field leaked from balance output", { status: 500 });
  }
  return {
    ok: true,
    id: swap.id,
    address,
    asset: requestedAsset,
    balance: cleanBalance,
  };
}

const MAX_U64 = (1n << 64n) - 1n;

function depositPlanFail(error, code, status = 400, scrubOpts = {}) {
  const cleanMsg = scrubUrlCreds(String(error || "Deposit plan failed"), scrubOpts);
  const out = {
    ok: false,
    error: cleanMsg,
    code: typeof code === "string" && code ? code : "DEPOSIT_PLAN_FAILED",
  };
  Object.defineProperty(out, "status", { value: status, enumerable: false });
  return out;
}

function normalizeDepositPlan(raw, swap, urls) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw solError("live.js deposit-plan returned unexpected shape", { status: 500, code: "INVALID_OUTPUT" });
  }
  const asset = String(raw.asset || swap.asset || "sol").trim().toLowerCase();
  const isNative = asset === "sol";
  const decimals = Number.isInteger(raw.decimals) ? raw.decimals : isNative ? 9 : 6;
  const pickUint = (v) => {
    const s = String(v ?? "0").trim();
    return UINT_RE.test(s) ? s : "0";
  };

  const solReq = pickUint(raw.sol_required_lamports);
  const solBal = pickUint(raw.sol_balance_lamports);
  const solShort = pickUint(raw.sol_shortfall_lamports);
  const tokReq = isNative ? "0" : pickUint(raw.token_required_units);
  const tokBal = isNative ? "0" : pickUint(raw.token_balance_units);
  const tokShort = isNative ? "0" : pickUint(raw.token_shortfall_units);

  const fallbackAddr =
    swap.hasSolKey && swap.solKeyPubkey
      ? swap.solKeyPubkey
      : swap.role === "alice"
        ? swap.aliceReceiver
        : swap.bobSender;

  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.map((w) => scrubUrlCreds(w, { urls }))
    : [];

  const breakdown = Array.isArray(raw.breakdown)
    ? raw.breakdown
        .filter((b) => b && typeof b === "object")
        .map((b) => {
          const lamports = pickUint(b.lamports);
          return {
            label: stripControlChars(String(b.label || "")),
            lamports,
            sol: formatUnits(lamports, 9),
          };
        })
    : [];

  const copy = { ...raw };
  if (copy.swap && typeof copy.swap === "object") {
    const { file: _omitFile, ...safeSwapSummary } = copy.swap;
    void _omitFile;
    copy.swap = safeSwapSummary;
  }

  const enriched = {
    ...copy,
    ok: true,
    command: "deposit-plan",
    ready: Boolean(raw.ready),
    role: typeof raw.role === "string" && raw.role ? raw.role : swap.role,
    asset,
    symbol: typeof raw.symbol === "string" && raw.symbol ? raw.symbol : asset.toUpperCase(),
    decimals,
    is_native: isNative,
    cluster: typeof raw.cluster === "string" && raw.cluster ? raw.cluster : profileMeta(swap.profile).cluster,
    deposit_address: typeof raw.deposit_address === "string" && raw.deposit_address ? raw.deposit_address : fallbackAddr,
    sol_required_lamports: solReq,
    sol_required_sol: formatUnits(solReq, 9),
    sol_balance_lamports: solBal,
    sol_balance_sol: formatUnits(solBal, 9),
    sol_shortfall_lamports: solShort,
    sol_shortfall_sol: formatUnits(solShort, 9),
    token_required_units: tokReq,
    token_required_display: isNative ? "0" : formatUnits(tokReq, decimals),
    token_balance_units: tokBal,
    token_balance_display: isNative ? "0" : formatUnits(tokBal, decimals),
    token_shortfall_units: tokShort,
    token_shortfall_display: isNative ? "0" : formatUnits(tokShort, decimals),
    breakdown,
    checked_at: typeof raw.checked_at === "string" && raw.checked_at ? raw.checked_at : new Date().toISOString(),
    warnings,
  };

  const cleanPlan = secrets.redactDeep(enriched);
  if (secrets.hasSecretField(cleanPlan)) {
    throw solError("Internal guard: secret field leaked from deposit-plan output", {
      status: 500,
      code: "SECRET_LEAK_GUARD",
    });
  }
  return cleanPlan;
}

/**
 * Execute `sol/scripts/live.js deposit-plan` (strictly read-only, zero key stdin piping).
 * Validates swap id/containment, enforces mainnet dual-RPC & HTTPS rules, passes exact
 * `live.js deposit-plan` flags, normalizes BigInt + human display fields, and returns
 * `{ ok: true, plan }` or `{ ok: false, error, code }` (with non-enumerable `.status`).
 */
async function runSolDepositPlan(params, deps = {}) {
  const p = params && typeof params === "object" ? params : {};
  const effectiveDeps = {
    ...(deps && typeof deps === "object" ? deps : {}),
    ...(p.liveJsPath !== undefined ? { liveJsPath: p.liveJsPath } : {}),
    ...(p.nodeBin !== undefined ? { nodePath: p.nodeBin } : {}),
    ...(p.nodePath !== undefined ? { nodePath: p.nodePath } : {}),
    ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
    ...(p.fs !== undefined ? { fs: p.fs } : {}),
    ...(p.execFile !== undefined ? { execFile: p.execFile } : {}),
    ...(p.spawn !== undefined ? { spawn: p.spawn } : {}),
  };

  const rpcInput = p.solRpc !== undefined ? p.solRpc : p.rpc;
  const rpc2Input = p.solRpc2 !== undefined ? p.solRpc2 : p.rpc2;
  const rawCandidateUrls = [
    ...(Array.isArray(rpcInput) ? rpcInput : [rpcInput]),
    rpc2Input,
  ].filter((u) => typeof u === "string" && u.length > 0);
  let urls = [...rawCandidateUrls];

  try {
    const fsMod = effectiveDeps.fs || fs;
    const tools = resolveToolPaths(effectiveDeps);
    const swapPath = containSolSwapPath(p.solDir || effectiveDeps.solDir, p.id, { mustExist: true, fs: fsMod });
    const swap = readSolSwapPublic(swapPath, { fs: fsMod });
    assertMainnetFailClosed(swap.profile);

    const mainnet = isMainnetLike(swap.profile);
    if (mainnet && p.allowPlainHttp === true) {
      return depositPlanFail("sol-mainnet forbids --allow-plain-http for Solana", "INVALID_RPC", 400, { urls });
    }
    if (mainnet && p.allowSingleRpc === true) {
      return depositPlanFail("sol-mainnet forbids --allow-single-rpc for Solana", "INVALID_RPC", 400, { urls });
    }

    const hasRpcInput =
      (Array.isArray(rpcInput) && rpcInput.some((u) => typeof u === "string" && u.length > 0)) ||
      (typeof rpcInput === "string" && rpcInput.length > 0);
    const hasRpc2Input = typeof rpc2Input === "string" && rpc2Input.length > 0;
    const useMainnetDefaults = mainnet && !hasRpcInput && !hasRpc2Input;

    let rpcFlags;
    try {
      rpcFlags = buildLiveRpcFlags({
        profile: swap.profile,
        rpc: useMainnetDefaults ? SOL_MAINNET_DEFAULT_RPCS[0] : rpcInput,
        rpc2: useMainnetDefaults ? SOL_MAINNET_DEFAULT_RPCS[1] : rpc2Input,
        allowSingleRpc: p.allowSingleRpc,
        allowPlainHttp: p.allowPlainHttp,
        genesisHash: p.genesisHash,
        commitment: p.commitment,
      });
    } catch (e) {
      return depositPlanFail(
        (e && e.message) || "Invalid Solana RPC configuration",
        (e && e.code) || "INVALID_RPC",
        (e && e.status) || 400,
        { urls }
      );
    }
    urls = Array.from(new Set([...rawCandidateUrls, ...rpcFlags.urls]));
    if (mainnet && rpcFlags.urls.some((u) => u.toLowerCase().startsWith("http://"))) {
      return depositPlanFail(
        "sol-mainnet requires https:// Solana RPC endpoints (plain http:// refused)",
        "INVALID_RPC",
        400,
        { urls }
      );
    }

    const args = [tools.liveJsPath, "deposit-plan", "--swap", swapPath, ...rpcFlags.args];
    if (!mainnet && p.allowPlainHttp === true) {
      args.push("--allow-plain-http");
    }

    let maxFeeVal = null;
    if (p.maxPriorityFee !== undefined && p.maxPriorityFee !== null && p.maxPriorityFee !== "") {
      const s = String(p.maxPriorityFee).trim();
      if (!UINT_RE.test(s) || BigInt(s) > MAX_U64) {
        return depositPlanFail("max_priority_fee must be a valid non-negative integer", "INVALID_FEE", 400, { urls });
      }
      maxFeeVal = BigInt(s);
      args.push("--max-priority-fee", s);
    }
    if (p.priorityFee !== undefined && p.priorityFee !== null && p.priorityFee !== "") {
      const s = String(p.priorityFee).trim();
      if (!UINT_RE.test(s) || BigInt(s) > MAX_U64) {
        return depositPlanFail("priority_fee must be a valid non-negative integer", "INVALID_FEE", 400, { urls });
      }
      const feeVal = BigInt(s);
      if (maxFeeVal !== null && feeVal > maxFeeVal) {
        return depositPlanFail("priority_fee must not exceed max_priority_fee", "INVALID_FEE", 400, { urls });
      }
      args.push("--priority-fee", s);
    }

    const res = await execTool(
      tools.nodePath,
      args,
      { toolKind: "liveJs", cwd: path.dirname(swapPath), timeoutMs: effectiveDeps.timeoutMs },
      effectiveDeps
    );
    const parsed = parseJsonToolOutput(res, "live.js deposit-plan", { urls });
    const plan = normalizeDepositPlan(parsed, swap, urls);
    return { ok: true, plan };
  } catch (e) {
    const status = e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    const code =
      (e && typeof e.code === "string" && e.code) ||
      (status === 404
        ? "SWAP_NOT_FOUND"
        : status === 504
          ? "TIMEOUT"
          : status === 409
            ? "CONFLICT"
            : status === 500
              ? "EXEC_FAILED"
              : "DEPOSIT_PLAN_FAILED");
    return depositPlanFail((e && e.message) || "live.js deposit-plan failed", code, status, { urls });
  }
}

const MAX_BUNDLE_FILE_BYTES = 65536;

/**
 * Read Alice's public `<stem>.bundle.json` inside `solDir` for handoff to Bob.
 * Strictly validates containment, refuses symlinks/non-regular files/> 64 KiB,
 * parses JSON, and rejects any file carrying secret/sealed fields.
 */
function readSolBundle(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  if (swap.role !== "alice") {
    throw solError("Only Alice's swap has a public .bundle.json file for a partner", { status: 400 });
  }
  const realDir = path.dirname(swapPath);
  const stem = path.basename(swapPath, ".sol.json");
  const bundlePath = containSiblingFile(realDir, stem, ".bundle.json", fsMod);

  let st;
  try {
    st = fsMod.lstatSync(bundlePath);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw solError(`Bundle file not found: ${stem}.bundle.json`, { status: 404 });
    }
    throw solError(`Unable to inspect bundle file: ${stem}.bundle.json`, { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw solError("Refusing symlink or non-regular bundle file", { status: 400 });
  }
  if (st.size < 1 || st.size > MAX_BUNDLE_FILE_BYTES) {
    throw solError("Bundle file exceeds maximum allowed size (64 KiB) or is empty", { status: 400 });
  }
  const realBundle = fsMod.realpathSync(bundlePath);
  if (path.dirname(realBundle) !== realDir) {
    throw solError("Resolved bundle path escapes solDir", { status: 400 });
  }

  const rawText = fsMod.readFileSync(realBundle, "utf8");
  if (Buffer.byteLength(rawText, "utf8") < 1 || Buffer.byteLength(rawText, "utf8") > MAX_BUNDLE_FILE_BYTES) {
    throw solError("Bundle file exceeds maximum allowed size (64 KiB) or is empty", { status: 400 });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw solError(`Invalid JSON in bundle file ${stem}.bundle.json`, { status: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw solError("Bundle file root must be a JSON object", { status: 400 });
  }
  if (parsed.opening_hex !== undefined && (typeof parsed.opening_hex !== "string" || !/^[0-9a-fA-F]+$/.test(parsed.opening_hex))) {
    throw solError("Bundle opening_hex must be a hex string", { status: 400 });
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "sol_key")) {
    throw solError("Refusing bundle file containing sol_key", { status: 400 });
  }
  // `opening_hex` is the public Parano1d contract opening required by `swap-cli sol new-bob`;
  // every other field at every depth must be strictly secret-free under `secrets.hasSecretField`.
  const { opening_hex: _pubOpening, ...restForSecretCheck } = parsed;
  void _pubOpening;
  if (secrets.hasSecretField(restForSecretCheck)) {
    throw solError("Refusing bundle file containing secret or sealed fields", { status: 400 });
  }
  if (parsed.hashlock !== undefined && parsed.hashlock !== swap.hashlock) {
    throw solError("Bundle hashlock does not match swap file", { status: 400 });
  }
  if (parsed.contract_root !== undefined && parsed.contract_root !== swap.contractRoot) {
    throw solError("Bundle contract_root does not match swap file", { status: 400 });
  }
  const cleanRest = secrets.redactDeep(restForSecretCheck);
  if (secrets.hasSecretField(cleanRest)) {
    throw solError("Internal guard: secret field detected in bundle export", { status: 500 });
  }
  const safeBundle = parsed.opening_hex !== undefined ? { ...cleanRest, opening_hex: parsed.opening_hex } : cleanRest;
  const bundleText = JSON.stringify(safeBundle, null, 2);
  return {
    ok: true,
    id: swap.id,
    filename: `${stem}.bundle.json`,
    bundleText,
  };
}

async function runSolCheckProgram(params, deps = {}) {
  const tools = resolveToolPaths(deps);
  const profile = params.profile || "sol-devnet";
  const meta = profileMeta(profile);
  assertMainnetFailClosed(meta.profile);
  const programId = validateProgramId(params.programId, meta.profile, null);

  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: meta.profile,
    rpc: params.rpc,
    rpc2: params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const args = [tools.liveJsPath, "check-program", "--program-id", programId, ...rpcArgs];
  const res = await execTool(tools.nodePath, args, { toolKind: "liveJs" }, deps);
  const info = parseJsonToolOutput(res, "live.js check-program", { urls });
  if (Array.isArray(info.endpoints)) {
    info.endpoints = info.endpoints.map((u) => redactOneUrl(u));
  }
  if (Array.isArray(info.warnings)) {
    info.warnings = info.warnings.map((w) => scrubUrlCreds(w, { urls }));
  }
  return {
    ok: true,
    program: secrets.redactDeep(info),
  };
}

// ------------------------------------------------------------------ Parano1d & Solana Spend Actions

async function runSolClaimNoid(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const send = params.send === true;
  const confirmKind = swap.role === "alice" ? "refund_noid" : "claim_noid";
  const expectedConfirm = expectedConfirmText(swap, confirmKind);
  if (send) {
    const vc = verifyTypedConfirm(swap, confirmKind, params.typedConfirm);
    if (!vc.ok) {
      throw solError(vc.why, { status: 400, code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
    }
  }

  const mainnet = isMainnetLike(swap.profile);
  if (mainnet && params.allowPlainHttp === true) {
    throw solError("sol-mainnet forbids --allow-plain-http", { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : params.allowPlainHttp === true;
  const args = ["sol", "claim", "--swap", swapPath];
  const allUrls = [];

  if (params.noidFixture) {
    if (send || mainnet) {
      throw solError("Fixtures cannot be used with --submit or on sol-mainnet", { status: 400 });
    }
    args.push("--noid-fixture", path.resolve(String(params.noidFixture)));
  } else {
    const noidRpcList = validateRpcList({
      profile: swap.profile,
      rpc: params.noidRpc,
      rpc2: params.noidRpc2,
      allowSingleRpc: params.allowSingleRpc,
      allowPlainHttp: effectiveAllowPlain,
      label: "Parano1d",
    });
    if (noidRpcList.urls.length === 0) {
      throw solError("noid_rpc is required for claim_noid", { status: 400 });
    }
    args.push("--noid-rpc", noidRpcList.urls[0]);
    if (noidRpcList.urls[1]) args.push("--noid-rpc-2", noidRpcList.urls[1]);
    if (params.noidRpc2IsRemote === true || noidRpcList.remoteNoid === true || noidRpcList.noidRpc2IsRemote === true) {
      args.push("--noid-rpc2-is-remote");
    }
    allUrls.push(...noidRpcList.urls);
    if (Array.isArray(params.submitRpcs)) {
      for (const sr of params.submitRpcs) {
        const clean = validateOneRpcUrl(sr, effectiveAllowPlain, { mainnet });
        allUrls.push(clean);
        args.push("--submit-rpc", clean);
      }
    }
    if (allUrls.some((u) => u.toLowerCase().startsWith("https://"))) {
      args.push("--transport", "curl");
      if (tools.curlPath) args.push("--curl-path", tools.curlPath);
    }
    if (effectiveAllowPlain && !mainnet) args.push("--allow-plain-http");
  }

  if (params.fee !== undefined && params.fee !== null) {
    if (!POS_UINT_RE.test(String(params.fee))) throw solError("fee must be a positive integer", { status: 400 });
    args.push("--fee", String(params.fee));
  }
  if (params.ignoreRotationGuard === true) args.push("--ignore-rotation-guard");

  if (send && typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: confirmKind });
  }

  let passphrase;
  if (swap.role === "alice") {
    if (swap.hasNoidWallet === true) {
      passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action: confirmKind });
      args.push("--passphrase-env", "SWAP_PASSPHRASE");
    } else {
      const walletPath = params.walletPath || deps.walletPath;
      if (typeof walletPath !== "string" || walletPath.trim() === "" || walletPath.includes("\0")) {
        throw solError("A NOID refund needs a wallet path set on the server", { status: 400 });
      }
      const resolvedWallet = path.resolve(walletPath);
      let wst;
      try {
        wst = fsMod.lstatSync(resolvedWallet);
      } catch (e) {
        if (e && e.code === "ENOENT") {
          throw solError("Configured Parano1d wallet file was not found", { status: 404 });
        }
        throw solError("Configured Parano1d wallet file cannot be inspected", { status: 400 });
      }
      if (wst.isSymbolicLink() || !wst.isFile()) {
        throw solError("Refusing symlink or non-regular wallet file", { status: 400 });
      }
      if (process.platform !== "win32" && typeof wst.mode === "number" && (wst.mode & 0o077) !== 0) {
        throw solError("Refusing wallet file with group/world permissions (must be mode 0600)", { status: 400 });
      }
      passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action: confirmKind });
      args.push("--wallet", resolvedWallet, "--passphrase-env", "SWAP_PASSPHRASE");
    }
  }

  if (send) args.push("--submit");

  const res = await execTool(
    tools.swapCliPath,
    args,
    {
      toolKind: "swapCli",
      passphrase,
      noidSwapHome: deps.noidSwapHome,
      cwd: path.dirname(swapPath),
    },
    deps
  );
  const scrubOpts = { urls: allUrls, secrets: passphrase ? [passphrase] : [] };
  if (res.error) {
    throw solError(`swap-cli sol claim could not be started: ${scrubUrlCreds(res.error.message || res.error, scrubOpts)}`, {
      status: 500,
      maybeSent: false,
    });
  }
  if (res.timedOut) {
    throw solError("swap-cli sol claim timed out", {
      status: 504,
      maybeSent: send,
    });
  }
  if (res.code !== 0) {
    let maybeSent;
    if (send) {
      try {
        const parsedOut = JSON.parse(String(res.stdout || "").trim());
        if (parsedOut && typeof parsedOut === "object" && parsedOut.maybe_sent === true) {
          maybeSent = true;
        }
      } catch {
        // stdout not JSON
      }
    }
    const detail = scrubUrlCreds(res.stderr || res.stdout || `exit ${res.code}`, scrubOpts);
    throw solError(`swap-cli sol claim failed (exit ${res.code}): ${detail}`, {
      status: 400,
      ...(maybeSent === true ? { maybeSent: true } : {}),
    });
  }
  const result = parseJsonToolOutput(res, "swap-cli sol claim", scrubOpts);
  if (Array.isArray(result.warnings)) {
    result.warnings = result.warnings.map((w) => scrubUrlCreds(w, scrubOpts));
  }
  const cleanResult = secrets.redactDeep(result);
  if (secrets.hasSecretField(cleanResult)) {
    throw solError("Internal guard: secret field leaked from sol claim output", { status: 500 });
  }
  return {
    ok: true,
    action: "claim_noid",
    confirmKind,
    dryRun: !send,
    sent: Boolean(cleanResult.submitted),
    expectedConfirm,
    result: cleanResult,
    swap,
  };
}

// ------------------------------------------------------------------ Managed Parano1d Swap-Wallet Operations (Track 4C)

function buildSolWalletRpcArgs(swap, params, tools, { includeSubmitRpcs = false } = {}) {
  const mainnet = isMainnetLike(swap.profile);
  const rehearsal = isRehearsalLike(swap.profile);
  if (mainnet && params.allowPlainHttp === true) {
    throw solError("sol-mainnet forbids --allow-plain-http for Parano1d", { status: 400 });
  }
  if (mainnet && params.allowSingleRpc === true) {
    throw solError("sol-mainnet forbids --single-node-ok for Parano1d", { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : params.allowPlainHttp === true;
  const noidRpcList = validateRpcList({
    profile: swap.profile,
    rpc: params.noidRpc,
    rpc2: params.noidRpc2,
    allowSingleRpc: mainnet ? false : params.allowSingleRpc,
    allowPlainHttp: effectiveAllowPlain,
    label: "Parano1d",
  });
  if (noidRpcList.urls.length === 0) {
    throw solError("noid_rpc is required for Solana Parano1d swap wallet operations", { status: 400 });
  }
  const args = ["--noid-rpc", noidRpcList.urls[0]];
  const allUrls = [...noidRpcList.urls];
  if (noidRpcList.urls[1]) {
    args.push("--noid-rpc-2", noidRpcList.urls[1]);
  }
  if (params.noidRpc2IsRemote === true || noidRpcList.remoteNoid === true || noidRpcList.noidRpc2IsRemote === true) {
    args.push("--noid-rpc2-is-remote");
  }
  const needsSingleNode = noidRpcList.urls.length < 2;
  if (mainnet && needsSingleNode) {
    throw solError("sol-mainnet requires 2 distinct Parano1d RPC URLs", { status: 400 });
  }
  if (!mainnet && !rehearsal && needsSingleNode && params.allowSingleRpc !== true) {
    throw solError(`${swap.profile} requires 2 distinct Parano1d RPC URLs unless allowSingleRpc is explicitly enabled`, {
      status: 400,
    });
  }
  if (!mainnet && needsSingleNode) {
    args.push("--single-node-ok");
  }
  if (includeSubmitRpcs && Array.isArray(params.submitRpcs)) {
    for (const sr of params.submitRpcs) {
      const clean = validateOneRpcUrl(sr, effectiveAllowPlain, { mainnet });
      allUrls.push(clean);
      args.push("--submit-rpc", clean);
    }
  }
  if (allUrls.some((u) => u.toLowerCase().startsWith("https://"))) {
    args.push("--transport", "curl");
    if (tools.curlPath) args.push("--curl-path", tools.curlPath);
  }
  if (effectiveAllowPlain && !mainnet) {
    args.push("--allow-plain-http");
  }
  return { args, allUrls, remoteNoid: noidRpcList.remoteNoid === true };
}

/**
 * Read-only, passphrase-free balance check for Alice's embedded Parano1d swap wallet:
 * runs `swap-cli sol wallet balance --swap <file> --noid-rpc ... --json`, enforces
 * `sol-mainnet` dual-RPC / no-plain-http / no-single-node rules, and enriches exact
 * BigInt `shortfall_micronoid` + decimal `plain_noid`, `needed_noid`, `shortfall_noid`.
 */
async function runSolNoidWalletBalance(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);
  if (swap.role !== "alice") {
    throw solError("Managed Parano1d swap wallet balance is only available for Alice's swap", { status: 400 });
  }
  if (!swap.hasNoidWallet) {
    throw solError(`Swap "${swap.id}" has no embedded Parano1d swap wallet`, { status: 409 });
  }

  const { args: rpcArgs, allUrls } = buildSolWalletRpcArgs(swap, params, tools, { includeSubmitRpcs: false });
  const args = ["sol", "wallet", "balance", "--swap", swapPath, ...rpcArgs, "--json"];

  const res = await execTool(
    tools.swapCliPath,
    args,
    {
      toolKind: "swapCli",
      noidSwapHome: deps.noidSwapHome,
      cwd: path.dirname(swapPath),
    },
    deps
  );
  const parsed = parseJsonToolOutput(res, "swap-cli sol wallet balance", { urls: allUrls });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw solError("swap-cli sol wallet balance returned unexpected shape", { status: 500 });
  }

  const parseUintField = (v, label) => {
    const s = typeof v === "bigint" ? v.toString() : String(v ?? "0").trim();
    if (!UINT_RE.test(s)) {
      throw solError(`swap-cli sol wallet balance returned invalid ${label}`, { status: 500 });
    }
    return BigInt(s);
  };
  const plainMicro = parseUintField(parsed.plain_micronoid, "plain_micronoid");
  const neededMicro = parseUintField(parsed.needed_micronoid, "needed_micronoid");
  const shortfallMicro = neededMicro > plainMicro ? neededMicro - plainMicro : 0n;

  if (Array.isArray(parsed.warnings)) {
    parsed.warnings = parsed.warnings.map((w) => scrubUrlCreds(w, { urls: allUrls }));
  }

  const enriched = {
    ...parsed,
    shortfall_micronoid: shortfallMicro.toString(),
    plain_noid: formatUnits(plainMicro, 6),
    needed_noid: formatUnits(neededMicro, 6),
    shortfall_noid: formatUnits(shortfallMicro, 6),
  };

  const cleanBalance = secrets.redactDeep(enriched);
  if (secrets.hasSecretField(cleanBalance)) {
    throw solError("Internal guard: secret field leaked from sol wallet balance output", { status: 500 });
  }
  return {
    ok: true,
    id: swap.id,
    balance: cleanBalance,
    swap,
  };
}

async function runSolWalletStep({ step, actionName, params, deps = {}, preCheck = null }) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containSolSwapPath(params.solDir || deps.solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);
  if (swap.role !== "alice") {
    throw solError(`Action "${actionName}" is only available for Alice's swap`, { status: 400 });
  }
  if (!swap.hasNoidWallet) {
    throw solError(`Swap "${swap.id}" has no embedded Parano1d swap wallet`, { status: 409 });
  }
  if (step === "sweep") {
    if (typeof swap.noidPayout !== "string" || swap.noidPayout.length < 16) {
      throw solError(`Swap "${swap.id}" has no pinned Parano1d payout address for sweep_noid`, { status: 409 });
    }
    assertValidNoidAddress(swap.noidPayout, "noid_payout");
  }

  const send = params.send === true;
  const expectedConfirm = expectedConfirmText(swap, actionName);
  if (send) {
    const vc = verifyTypedConfirm(swap, actionName, params.typedConfirm);
    if (!vc.ok) {
      throw solError(vc.why, { status: 400, code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
    }
  }

  const { args: rpcArgs, allUrls, remoteNoid } = buildSolWalletRpcArgs(swap, params, tools, { includeSubmitRpcs: true });
  if (step === "fund" && remoteNoid) {
    assertSolSwapWithinRemoteCaps(swap);
  }

  if (send && typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: actionName, send });
  }

  if (typeof preCheck === "function") {
    await preCheck({ swap, swapPath, tools, deps });
  }

  const passphrase = await resolvePassphrase(deps, {
    swapId: swap.id,
    swapPath,
    role: swap.role,
    action: actionName,
  });

  const args = [
    "sol",
    "wallet",
    step,
    "--swap",
    swapPath,
    ...rpcArgs,
    "--passphrase-env",
    "SWAP_PASSPHRASE",
    send ? "--submit" : "--dry-run",
    "--json",
  ];

  const res = await execTool(
    tools.swapCliPath,
    args,
    {
      toolKind: "swapCli",
      passphrase,
      noidSwapHome: deps.noidSwapHome,
      cwd: path.dirname(swapPath),
    },
    deps
  );

  const scrubOpts = { urls: allUrls, secrets: [passphrase] };
  const label = `swap-cli sol wallet ${step}`;

  if (res.error) {
    throw solError(`${label} could not be started: ${scrubUrlCreds(res.error.message || res.error, scrubOpts)}`, {
      status: 500,
      maybeSent: false,
    });
  }
  if (res.timedOut) {
    throw solError(`${label} timed out`, {
      status: 504,
      maybeSent: send,
    });
  }

  let parsedOut = null;
  try {
    const trimmed = String(res.stdout || "").trim();
    if (trimmed.length > 0) parsedOut = JSON.parse(trimmed);
  } catch {
    parsedOut = null;
  }

  if (parsedOut && typeof parsedOut === "object" && !Array.isArray(parsedOut)) {
    if (Array.isArray(parsedOut.notes)) {
      parsedOut.notes = parsedOut.notes.map((n) => scrubUrlCreds(n, scrubOpts));
    }
    if (Array.isArray(parsedOut.warnings)) {
      parsedOut.warnings = parsedOut.warnings.map((w) => scrubUrlCreds(w, scrubOpts));
    }
  }

  const isMaybeSentOutcome =
    Boolean(parsedOut && typeof parsedOut === "object" && (parsedOut.outcome === "maybe_sent" || parsedOut.maybe_sent === true));

  if (isMaybeSentOutcome) {
    const detail = scrubUrlCreds(
      (parsedOut && parsedOut.summary) || res.stderr || `${label} broadcast outcome is uncertain (maybe_sent)`,
      scrubOpts
    );
    throw solError(`${label} outcome uncertain (maybe_sent): ${detail}`, {
      status: 504,
      code: "MAYBE_SENT",
      maybeSent: true,
    });
  }

  if (res.code !== 0) {
    const detail = scrubUrlCreds(res.stderr || res.stdout || `exit ${res.code}`, scrubOpts);
    throw solError(`${label} failed (exit ${res.code}): ${detail}`, {
      status: 400,
      maybeSent: false,
    });
  }

  if (!parsedOut || typeof parsedOut !== "object" || Array.isArray(parsedOut)) {
    throw solError(`${label} produced invalid JSON output`, { status: 500 });
  }

  const cleanResult = secrets.redactDeep(parsedOut);
  if (secrets.hasSecretField(cleanResult)) {
    throw solError(`Internal guard: secret field leaked from ${label} output`, { status: 500 });
  }

  const outcome = typeof cleanResult.outcome === "string" ? cleanResult.outcome : null;
  return {
    ok: true,
    action: actionName,
    confirmKind: actionName,
    dryRun: !send,
    sent: outcome === "sent" || outcome === "done",
    maybeSent: false,
    outcome,
    ...(step === "sweep" ? { payout: swap.noidPayout } : {}),
    expectedConfirm,
    result: cleanResult,
    swap: readSolSwapPublic(swapPath, { fs: fsMod }),
  };
}

/**
 * Fund the Parano1d swap contract from Alice's embedded Parano1d swap wallet
 * (`swap-cli sol wallet fund --swap <file> ... [--dry-run|--submit] --json`).
 */
async function runSolFundNoid(params, deps = {}) {
  return runSolWalletStep({ step: "fund", actionName: "fund_noid", params, deps });
}

/**
 * Recover NOID from the Parano1d swap contract after deadline D into Alice's embedded
 * swap wallet (`swap-cli sol wallet recover --swap <file> ... [--dry-run|--submit] --json`).
 */
async function runSolRecoverNoid(params, deps = {}) {
  return runSolWalletStep({ step: "recover", actionName: "refund_noid", params, deps });
}

/**
 * Sweep leftover/refunded NOID from Alice's embedded swap wallet to her AAD-pinned
 * `noidPayout` address. Fail-closed: FIRST runs `swap-cli sol wallet address --swap <file> --json`
 * and verifies `addr.payout === swap.noidPayout` and `addr.address === swap.noidWalletAddress`.
 */
async function runSolSweepNoid(params, deps = {}) {
  return runSolWalletStep({
    step: "sweep",
    actionName: "sweep_noid",
    params,
    deps,
    preCheck: async ({ swap, swapPath, tools, deps: innerDeps }) => {
      const addrRes = await execTool(
        tools.swapCliPath,
        ["sol", "wallet", "address", "--swap", swapPath, "--json"],
        {
          toolKind: "swapCli",
          noidSwapHome: innerDeps.noidSwapHome,
          cwd: path.dirname(swapPath),
        },
        innerDeps
      );
      const addrInfo = parseJsonToolOutput(addrRes, "swap-cli sol wallet address");
      if (
        !addrInfo ||
        typeof addrInfo !== "object" ||
        typeof addrInfo.payout !== "string" ||
        addrInfo.payout !== swap.noidPayout ||
        typeof addrInfo.address !== "string" ||
        addrInfo.address !== swap.noidWalletAddress
      ) {
        throw solError(
          "Refusing sweep_noid: CLI wallet address/payout disagrees with swap file's pinned payout address",
          { status: 409, code: "PAYOUT_MISMATCH", maybeSent: false }
        );
      }
    },
  });
}

/**
 * Pipe `swap-cli sol solkey emit` stdout directly to `live.js <cmd> --key-stdin` stdin
 * so raw private key bytes never touch disk or JS strings.
 */
async function runKeyPipedLiveCommand({ tools, swapPath, passphrase, liveArgs, noidSwapHome, timeoutMs = 120_000, deps = {} }) {
  const spawnFn = deps.spawn || childProcess.spawn;
  const usingRealSpawn = !deps.spawn;
  const effectiveTimeoutMs = deps.timeoutMs !== undefined ? deps.timeoutMs : timeoutMs;
  const effectiveKillGrace =
    typeof deps.killGraceMs === "number" && deps.killGraceMs >= 0
      ? deps.killGraceMs
      : Math.min(5_000, Math.max(50, effectiveTimeoutMs));

  const liveEnv = buildChildEnv("liveJs", { electronRunAsNode: true });
  const cliEnv = buildChildEnv("swapCli", { passphrase, noidSwapHome });
  const cwd = path.dirname(swapPath);

  assertCleanArgv(liveArgs);
  const emitArgs = assertCleanArgv([
    "sol",
    "solkey",
    "emit",
    "--swap",
    swapPath,
    "--passphrase-env",
    "SWAP_PASSPHRASE",
  ]);

  let liveChild;
  try {
    liveChild = spawnFn(tools.nodePath, [tools.liveJsPath, ...liveArgs], {
      shell: false,
      windowsHide: true,
      env: liveEnv,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    delete cliEnv.SWAP_PASSPHRASE;
    throw solError(`live.js could not be started: ${scrubUrlCreds(e.message || e)}`, { status: 500 });
  }

  let emitChild;
  try {
    emitChild = spawnFn(tools.swapCliPath, emitArgs, {
      shell: false,
      windowsHide: true,
      env: cliEnv,
      cwd,
      stdio: ["ignore", usingRealSpawn && liveChild.stdin ? liveChild.stdin : "pipe", "pipe"],
    });
  } catch (e) {
    delete cliEnv.SWAP_PASSPHRASE;
    try { liveChild.kill("SIGTERM"); } catch { /* ignore */ }
    throw solError(`swap-cli sol solkey emit could not be started: ${scrubUrlCreds(e.message || e)}`, { status: 500 });
  } finally {
    delete cliEnv.SWAP_PASSPHRASE;
  }

  if (liveChild.stdin) liveChild.stdin.on("error", () => {});
  if (emitChild.stdout && liveChild.stdin) {
    emitChild.stdout.pipe(liveChild.stdin);
  }

  let timedOut = false;
  let killTimer = null;
  const peerKillTimers = [];
  const forceResolvers = new Map();

  const killChildSafe = (ch, sig) => {
    if (!ch) return;
    try { ch.kill(sig); } catch { /* ignore */ }
  };

  const endLiveStdinSafe = () => {
    if (liveChild && liveChild.stdin && !liveChild.stdin.destroyed) {
      try { liveChild.stdin.end(); } catch { /* ignore */ }
    }
  };

  const timer = effectiveTimeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        endLiveStdinSafe();
        killChildSafe(emitChild, "SIGTERM");
        killChildSafe(liveChild, "SIGTERM");
        killTimer = setTimeout(() => {
          killChildSafe(emitChild, "SIGKILL");
          killChildSafe(liveChild, "SIGKILL");
          for (const forceDone of forceResolvers.values()) forceDone(null, "SIGKILL", null);
        }, effectiveKillGrace);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }, effectiveTimeoutMs)
    : null;
  if (timer && typeof timer.unref === "function") timer.unref();

  const collect = (child, peerChild, isEmit) =>
    new Promise((resolve) => {
      const out = [];
      const err = [];
      let outLen = 0;
      let errLen = 0;
      let settled = false;
      let exitInfo = null;
      let open = (child.stdout ? 1 : 0) + (child.stderr ? 1 : 0);
      const done = (code, signal, error = null) => {
        if (settled) return;
        settled = true;
        const ob = Buffer.concat(out);
        const eb = Buffer.concat(err);
        const stdout = ob.toString("utf8");
        const stderr = eb.toString("utf8");
        ob.fill(0);
        eb.fill(0);
        for (const c of out) if (Buffer.isBuffer(c)) c.fill(0);
        for (const c of err) if (Buffer.isBuffer(c)) c.fill(0);
        resolve({ code: timedOut ? null : code, signal, error, timedOut, stdout, stderr });
      };
      forceResolvers.set(child, done);
      const maybe = () => {
        if (exitInfo && open <= 0) done(exitInfo.code, exitInfo.signal);
      };
      if (child.stdout) {
        child.stdout.on("data", (c) => {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          if (outLen < MAX_CHILD_OUTPUT_BYTES) {
            out.push(b);
            outLen += b.length;
          }
        });
        child.stdout.once("close", () => { open--; maybe(); });
      }
      if (child.stderr) {
        child.stderr.on("data", (c) => {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          if (errLen < MAX_CHILD_OUTPUT_BYTES) {
            err.push(b);
            errLen += b.length;
          }
        });
        child.stderr.once("close", () => { open--; maybe(); });
      }
      child.once("error", (e) => {
        // Kill peer child immediately if either emitChild or liveChild errors (with SIGKILL escalation).
        if (isEmit) endLiveStdinSafe();
        killChildSafe(peerChild, "SIGTERM");
        const pt = setTimeout(() => {
          killChildSafe(peerChild, "SIGKILL");
          const peerDone = forceResolvers.get(peerChild);
          if (peerDone) peerDone(null, "SIGKILL", null);
        }, effectiveKillGrace);
        if (typeof pt.unref === "function") pt.unref();
        peerKillTimers.push(pt);
        done(null, null, e);
      });
      child.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        maybe();
      });
      child.once("close", (code, signal) => {
        if (!exitInfo) exitInfo = { code, signal };
        maybe();
      });
    });

  const emitPromise = collect(emitChild, liveChild, true).then((er) => {
    if (usingRealSpawn || er.error || er.timedOut) {
      endLiveStdinSafe();
    }
    return er;
  });

  const livePromise = collect(liveChild, emitChild, false);
  const [emitRes, liveRes] = await Promise.all([emitPromise, livePromise]);
  if (timer) clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  for (const pt of peerKillTimers) clearTimeout(pt);
  return { emitRes, liveRes, timedOut };
}

/**
 * Write `swap-cli sol secret` stdout pipe Buffer chunks directly to a `0600` fd without JS strings.
 */
async function writeSecretToFdFromCli({ tools, swapPath, passphrase, secretFd, noidSwapHome, fsMod, timeoutMs = 120_000, deps = {} }) {
  const spawnFn = deps.spawn || childProcess.spawn;
  const effectiveTimeoutMs = deps.timeoutMs !== undefined ? deps.timeoutMs : timeoutMs;
  const effectiveKillGrace =
    typeof deps.killGraceMs === "number" && deps.killGraceMs >= 0
      ? deps.killGraceMs
      : Math.min(5_000, Math.max(50, effectiveTimeoutMs));

  const env = buildChildEnv("swapCli", { passphrase, noidSwapHome });
  const args = assertCleanArgv(["sol", "secret", "--swap", swapPath, "--passphrase-env", "SWAP_PASSPHRASE"]);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(tools.swapCliPath, args, {
        shell: false,
        windowsHide: true,
        env,
        cwd: path.dirname(swapPath),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      delete env.SWAP_PASSPHRASE;
      reject(solError(`swap-cli sol secret failed to start: ${scrubUrlCreds(e.message || e)}`, { status: 500 }));
      return;
    } finally {
      delete env.SWAP_PASSPHRASE;
    }

    let total = 0;
    const errChunks = [];
    let writeErr = null;
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve();
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      for (const c of errChunks) if (Buffer.isBuffer(c)) c.fill(0);
      reject(err);
    };

    const timer = effectiveTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          killTimer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            finishErr(solError("swap-cli sol secret timed out", { status: 504 }));
          }, effectiveKillGrace);
          if (typeof killTimer.unref === "function") killTimer.unref();
        }, effectiveTimeoutMs)
      : null;
    if (timer && typeof timer.unref === "function") timer.unref();

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          total += buf.length;
          if (total > MAX_SECRET_FILE_BYTES) {
            writeErr = solError("Secret output exceeded maximum size", { status: 500 });
            try { child.kill("SIGTERM"); } catch { /* ignore */ }
            return;
          }
          fsMod.writeSync(secretFd, buf, 0, buf.length);
        } catch (e) {
          writeErr = e;
        } finally {
          buf.fill(0);
        }
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (c) => {
        if (errChunks.length < 32) errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      });
    }
    child.once("error", (e) => finishErr(solError(`swap-cli sol secret failed: ${scrubUrlCreds(e.message || e)}`, { status: 500 })));
    child.once("close", (code) => {
      const errText = Buffer.concat(errChunks).toString("utf8");
      for (const c of errChunks) c.fill(0);
      if (timedOut) {
        finishErr(solError("swap-cli sol secret timed out", { status: 504 }));
        return;
      }
      if (writeErr) {
        finishErr(solError("Failed writing temp secret file", { status: 500 }));
        return;
      }
      if (code !== 0) {
        finishErr(solError(`swap-cli sol secret failed (exit ${code}): ${scrubUrlCreds(errText, { secrets: [passphrase] })}`, { status: 400 }));
        return;
      }
      if (total < 64) {
        finishErr(solError("swap-cli sol secret produced empty or truncated output", { status: 500 }));
        return;
      }
      try {
        fsMod.fsyncSync(secretFd);
      } catch {
        // fsync best-effort on virtual fs mocks
      }
      finishOk();
    });
  });
}

const ACTIVE_TEMP_SECRET_FILES = new Set();
let exitCleanupRegistered = false;

function ensureExitSecretCleanupHook() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const entry of Array.from(ACTIVE_TEMP_SECRET_FILES)) {
      ACTIVE_TEMP_SECRET_FILES.delete(entry);
      try {
        secureWipeAndCleanupSecretFile(entry.secretFile, entry.tmpDir, entry.fd, entry.fsMod);
      } catch {
        /* best-effort synchronous cleanup on exit */
      }
    }
  });
}

function secureWipeAndCleanupSecretFile(secretFile, tmpDir, existingFd, fsMod = fs) {
  if (existingFd !== null && existingFd !== undefined) {
    try { fsMod.closeSync(existingFd); } catch { /* ignore */ }
  }
  if (secretFile) {
    let wipeFd = null;
    try {
      let size = 128;
      try {
        const st = fsMod.lstatSync(secretFile);
        if (st && typeof st.size === "number" && st.size > size) size = st.size;
      } catch { /* ignore */ }
      wipeFd = fsMod.openSync(secretFile, "r+");
      const zeros = Buffer.alloc(size, 0);
      fsMod.writeSync(wipeFd, zeros, 0, zeros.length, 0);
      if (typeof fsMod.fsyncSync === "function") fsMod.fsyncSync(wipeFd);
    } catch {
      // Fall through to unlink.
    } finally {
      if (wipeFd !== null) {
        try { fsMod.closeSync(wipeFd); } catch { /* ignore */ }
      }
    }
    try { fsMod.unlinkSync(secretFile); } catch { /* ignore */ }
  }
  if (tmpDir) {
    try { fsMod.rmdirSync(tmpDir); } catch { /* ignore */ }
  }
}

function assertPendingIntentCompatible(swap, action, expectedIntentKind, params) {
  const pi = swap.pendingIntent;
  if (!pi) return;
  if (pi.kind !== expectedIntentKind) {
    throw solError(
      `Swap "${swap.id}" already has pending_intent "${pi.kind}" (expected "${expectedIntentKind}" for "${action}"); resolve via Tick --write or clear pending_intent explicitly before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
  if (action === "lock" && params.timelock !== undefined && params.timelock !== null && String(params.timelock) !== String(pi.timelock)) {
    throw solError(
      `Swap "${swap.id}" pending_intent.timelock (${pi.timelock}) disagrees with requested --timelock (${params.timelock}); clear pending_intent explicitly before changing timelock.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
  if (swap.observedLockId && pi.lockIdHex && pi.lockIdHex.toLowerCase() !== swap.observedLockId.toLowerCase()) {
    throw solError(
      `Swap "${swap.id}" pending_intent.lock_id_hex disagrees with observed_lock_id; clear or reconcile pending_intent before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
  if (swap.observedEscrowPda && pi.escrowPda && pi.escrowPda !== swap.observedEscrowPda) {
    throw solError(
      `Swap "${swap.id}" pending_intent.escrow_pda disagrees with observed_escrow_pda; clear or reconcile pending_intent before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
  if (swap.observedTimelock && pi.timelock !== swap.observedTimelock) {
    throw solError(
      `Swap "${swap.id}" pending_intent.timelock disagrees with observed_timelock; clear or reconcile pending_intent before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
  if (swap.timelock && pi.timelock !== swap.timelock) {
    throw solError(
      `Swap "${swap.id}" pending_intent.timelock disagrees with agreed timelock; clear or reconcile pending_intent before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
}

function checkKeyPipedResults({ emitRes, liveRes, action, send, scrubOpts }) {
  if (emitRes && (emitRes.error || emitRes.timedOut)) {
    const detail = emitRes.timedOut
      ? "timed out"
      : scrubUrlCreds((emitRes.error && emitRes.error.message) || emitRes.stderr || "key emit error", scrubOpts);
    throw solError(`Failed to emit Solana swap key: ${detail}`, {
      status: emitRes.timedOut ? 504 : 500,
      maybeSent: false,
    });
  }
  if (emitRes && emitRes.code !== 0 && (!liveRes || liveRes.code !== 0 || liveRes.error || liveRes.timedOut)) {
    const isBrokenPipe = typeof emitRes.stderr === "string" && /broken pipe|epipe/i.test(emitRes.stderr);
    if (!isBrokenPipe || !(liveRes && liveRes.stderr && liveRes.stderr.trim())) {
      const errDetail = scrubUrlCreds(emitRes.stderr || (liveRes && liveRes.stderr) || "key emit failed", scrubOpts);
      throw solError(`Failed to emit Solana swap key: ${errDetail}`, {
        status: 400,
        maybeSent: false,
      });
    }
  }
  if (liveRes && liveRes.timedOut) {
    throw solError(`live.js ${action} timed out`, {
      status: 504,
      maybeSent: send,
    });
  }
  if (!liveRes || liveRes.error || liveRes.code !== 0) {
    const msg = scrubUrlCreds(
      (liveRes && liveRes.error && liveRes.error.message) ||
        (liveRes && liveRes.stderr) ||
        (liveRes && liveRes.stdout) ||
        `exit ${liveRes ? liveRes.code : "unknown"}`,
      scrubOpts
    );
    throw solError(`live.js ${action} failed: ${msg}`, {
      status: 400,
      maybeSent: send,
    });
  }
}

/**
 * Execute `live.js lock | claim | refund | close`.
 * Defaults to dry-run (`send !== true`); when `send === true`, enforces `verifyTypedConfirm`,
 * Mainnet fail-closed guard, and `pending_intent` persistence before broadcasting.
 */
async function runSolHtlcAction(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const solDir = params.solDir || deps.solDir;
  const action = String(params.action || "").trim().toLowerCase();
  if (!SOL_HTLC_ACTIONS.includes(action)) {
    throw solError(`Unsupported Solana HTLC action "${stripControlChars(params.action)}"`, { status: 400 });
  }

  const swapPath = containSolSwapPath(solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  const expectedRole = action === "claim" ? "alice" : "bob";
  if (swap.role !== expectedRole) {
    throw solError(`Action "${action}" requires a "${expectedRole}" swap file, got "${swap.role}"`, { status: 400 });
  }
  if (!swap.hasSolKey) {
    throw solError(`Swap file "${swap.id}" has no sealed Solana key`, { status: 409 });
  }

  const send = params.send === true;
  const confirmKind = action === "refund" && params.andClose === true ? "refund_close" : action;
  const expectedConfirm = expectedConfirmText(swap, confirmKind);
  if (send) {
    const vc = verifyTypedConfirm(swap, confirmKind, params.typedConfirm);
    if (!vc.ok) {
      throw solError(vc.why, { status: 400, code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
    }
  }

  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: swap.profile,
    rpc: params.rpc,
    rpc2: params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const baseLiveArgs = [action, "--swap", swapPath, "--key-stdin", ...rpcArgs];
  if (params.allowNoIntent === true) baseLiveArgs.push("--allow-no-intent");
  if (params.maxPriorityFee !== undefined && params.maxPriorityFee !== null) {
    if (!UINT_RE.test(String(params.maxPriorityFee))) throw solError("max_priority_fee must be uint", { status: 400 });
    baseLiveArgs.push("--max-priority-fee", String(params.maxPriorityFee));
  }
  if (params.priorityFee !== undefined && params.priorityFee !== null) {
    if (!UINT_RE.test(String(params.priorityFee))) throw solError("priority_fee must be uint", { status: 400 });
    baseLiveArgs.push("--priority-fee", String(params.priorityFee));
  }
  if (params.maxAttempts !== undefined && params.maxAttempts !== null) {
    const n = Number(params.maxAttempts);
    if (!Number.isInteger(n) || n < 1 || n > 10) throw solError("max_attempts must be 1..10", { status: 400 });
    baseLiveArgs.push("--max-attempts", String(n));
  }

  if (action === "lock") {
    const primaryNoidParam = Array.isArray(params.noidRpc) ? params.noidRpc[0] : params.noidRpc;
    if (params.remoteNoid === true || (typeof primaryNoidParam === "string" && NR.isRemoteNoidUrl(primaryNoidParam))) {
      assertSolSwapWithinRemoteCaps(swap);
    }
    // P0-1 (Claude 03:C-1, 03:M-1): Strictly gate BOTH lock preview and send on fresh `last_verdict.action === "lock_sol"`
    // with empty blockers, `(I1)` lock_by_height check, and safe refund window check (including buyer-typed timelocks!).
    const nowSec = typeof deps.now === "function" ? Math.floor(deps.now() / 1000) : Math.floor(Date.now() / 1000);
    const lv = evaluateLockVerdict(swap.lastVerdict, "lock_sol", {
      nowSec,
      maxAgeSecs: SOL_VERDICT_MAX_AGE_SECS,
    });
    if (!lv.ok) {
      throw solError(lv.reason, {
        status: 409,
        code: lv.code,
        blockers: lv.blockers || [],
        maybeSent: false,
      });
    }
    if (
      swap.lockByHeight !== null &&
      swap.lastVerdict &&
      swap.lastVerdict.noidTip !== null &&
      swap.lastVerdict.noidTip > swap.lockByHeight
    ) {
      throw solError(
        `Refusing Solana lock: Parano1d tip ${swap.lastVerdict.noidTip} exceeds lock_by_height ${swap.lockByHeight} ((I1) violated)`,
        { status: 409, code: "LOCK_BY_EXCEEDED", maybeSent: false }
      );
    }
    if (params.timelock !== undefined && params.timelock !== null) {
      if (!POS_UINT_RE.test(String(params.timelock))) throw solError("timelock must be positive integer", { status: 400 });
      baseLiveArgs.push("--timelock", String(params.timelock));
    }
    const effectiveTimelock =
      params.timelock !== undefined && params.timelock !== null
        ? Number(String(params.timelock))
        : swap.timelock !== null
          ? swap.timelock
          : swap.lastVerdict && swap.lastVerdict.recommendedTimelock !== null
            ? swap.lastVerdict.recommendedTimelock
            : null;
    if (effectiveTimelock !== null) {
      const refSolTime =
        swap.lastVerdict && swap.lastVerdict.solTime !== null ? swap.lastVerdict.solTime : nowSec;
      assertSafeSolTimelockWindow(swap.profile, effectiveTimelock, refSolTime, {
        mode: "lock",
        deadlineHeight: swap.deadlineHeight,
        noidTip: swap.lastVerdict ? swap.lastVerdict.noidTip : null,
      });
    }
    if (params.minLockSecs !== undefined && params.minLockSecs !== null) {
      if (!POS_UINT_RE.test(String(params.minLockSecs))) throw solError("min_lock_secs must be positive integer", { status: 400 });
      baseLiveArgs.push("--min-lock-secs", String(params.minLockSecs));
    }
  } else if (action === "claim") {
    if (params.claimCutoffSecs !== undefined && params.claimCutoffSecs !== null) {
      if (!UINT_RE.test(String(params.claimCutoffSecs))) throw solError("claim_cutoff_secs must be uint", { status: 400 });
      baseLiveArgs.push("--claim-cutoff-secs", String(params.claimCutoffSecs));
    }
  } else if (action === "refund" && params.andClose === true) {
    baseLiveArgs.push("--and-close");
  }

  const expectedIntentKind = ACTION_TO_INTENT_KIND[action];
  if (send && params.allowNoIntent !== true && swap.pendingIntent) {
    assertPendingIntentCompatible(swap, action, expectedIntentKind, params);
  }

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: confirmKind, send });
  }

  const passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action: confirmKind });
  const scrubOpts = { urls, secrets: [passphrase] };

  let tmpSecDir = null;
  let secretFile = null;
  let secretFd = null;
  let trackedSecretEntry = null;

  try {
    if (action === "claim") {
      // NEVER invoke live.js claim --key-stdin without --secret-file (live.js:3270 refuses it).
      tmpSecDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-sol-sec-"));
      if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpSecDir, 0o700);
      secretFile = path.join(tmpSecDir, "secret.hex");
      secretFd = fsMod.openSync(secretFile, "wx", 0o600);
      if (typeof fsMod.fchmodSync === "function") fsMod.fchmodSync(secretFd, 0o600);

      trackedSecretEntry = { secretFile, tmpDir: tmpSecDir, fd: secretFd, fsMod };
      ACTIVE_TEMP_SECRET_FILES.add(trackedSecretEntry);
      ensureExitSecretCleanupHook();

      await writeSecretToFdFromCli({
        tools,
        swapPath,
        passphrase,
        secretFd,
        noidSwapHome: deps.noidSwapHome,
        fsMod,
        deps,
      });
      fsMod.closeSync(secretFd);
      secretFd = null;
      trackedSecretEntry.fd = null;
      baseLiveArgs.push("--secret-file", secretFile);
    }

    // C-1: Before live `--send`, ensure matching `pending_intent` is persisted in `.sol.json`
    // unless `--allow-no-intent` was explicitly passed or a matching `pending_intent` already exists.
    if (send && params.allowNoIntent !== true && !swap.pendingIntent) {
      let intentLockId = null;
      let intentEscrowPda = null;
      let intentTimelock = null;

      const observedTimelock = swap.observedTimelock || swap.timelock || null;
      if (action !== "lock" && swap.observedLockId && swap.observedEscrowPda && observedTimelock) {
        intentLockId = swap.observedLockId;
        intentEscrowPda = swap.observedEscrowPda;
        intentTimelock = String(observedTimelock);
      } else {
        const dryRunOut = await runKeyPipedLiveCommand({
          tools,
          swapPath,
          passphrase,
          liveArgs: [...baseLiveArgs],
          noidSwapHome: deps.noidSwapHome,
          deps,
        });
        checkKeyPipedResults({
          emitRes: dryRunOut.emitRes,
          liveRes: dryRunOut.liveRes,
          action,
          send: false,
          scrubOpts,
        });
        const dryParsed = parseJsonToolOutput(dryRunOut.liveRes, `live.js ${action} (pre-intent dry-run)`, scrubOpts);
        intentLockId = dryParsed.lockId || dryParsed.lock_id_hex || swap.observedLockId || null;
        intentEscrowPda = dryParsed.escrowPda || dryParsed.escrow_pda || swap.observedEscrowPda || null;
        const dryTl = dryParsed.timelock !== undefined && dryParsed.timelock !== null ? dryParsed.timelock : null;
        intentTimelock = dryTl !== null ? String(dryTl) : (observedTimelock !== null ? String(observedTimelock) : null);
      }

      if (!intentLockId || !intentEscrowPda || !intentTimelock) {
        throw solError(
          `Could not derive lock_id, escrow_pda, and timelock to record pending_intent "${expectedIntentKind}" before ${action} --send`,
          { status: 500, maybeSent: false }
        );
      }

      await runSolIntentSet(
        {
          solDir,
          id: swap.id,
          kind: expectedIntentKind,
          lockId: intentLockId,
          escrowPda: intentEscrowPda,
          timelock: intentTimelock,
        },
        deps
      );
    }

    const finalLiveArgs = send ? [...baseLiveArgs, "--send"] : [...baseLiveArgs];
    const { emitRes, liveRes } = await runKeyPipedLiveCommand({
      tools,
      swapPath,
      passphrase,
      liveArgs: finalLiveArgs,
      noidSwapHome: deps.noidSwapHome,
      deps,
    });

    checkKeyPipedResults({ emitRes, liveRes, action, send, scrubOpts });

    const parsed = parseJsonToolOutput(liveRes, `live.js ${action}`, scrubOpts);
    delete parsed.txBase64;
    delete parsed.revealedSecret;
    if (Array.isArray(parsed.warnings)) {
      parsed.warnings = parsed.warnings.map((w) => scrubUrlCreds(w, scrubOpts));
    }
    if (Array.isArray(parsed.broadcastErrors)) {
      parsed.broadcastErrors = parsed.broadcastErrors.map((w) => scrubUrlCreds(w, scrubOpts));
    }
    const cleanResult = secrets.redactDeep(parsed);
    if (secrets.hasSecretField(cleanResult)) {
      throw solError("Internal guard: secret field leaked from HTLC action output", { status: 500 });
    }

    const latestSwap = send ? readSolSwapPublic(swapPath, { fs: fsMod }) : swap;
    return {
      ok: true,
      action,
      confirmKind,
      dryRun: !send,
      sent: Boolean(cleanResult.sent),
      confirmed: Boolean(cleanResult.confirmed),
      expectedConfirm,
      freezeWarning: latestSwap.freezeWarning,
      stablecoinIssuerFreezeRisk: latestSwap.stablecoinIssuerFreezeRisk,
      result: cleanResult,
      swap: latestSwap,
    };
  } finally {
    if (trackedSecretEntry) {
      ACTIVE_TEMP_SECRET_FILES.delete(trackedSecretEntry);
    }
    if (action === "claim") {
      secureWipeAndCleanupSecretFile(secretFile, tmpSecDir, secretFd, fsMod);
    }
  }
}

// ------------------------------------------------------------------ Capabilities & Factory

function getCapabilities(solDir, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const mainnetPinned = solInvitation.SOL_PINNED_PROGRAMS.mainnet !== null;
  let swapList = { swaps: [], count: 0, dir: null };
  let solDirExists = false;
  if (solDir) {
    try {
      swapList = listSolSwaps(solDir, { fs: fsMod });
      solDirExists = true;
    } catch (e) {
      if (!e || e.status !== 404) throw e;
    }
  }

  const profiles = {};
  for (const p of SOL_PROFILES) {
    const meta = PROFILE_META[p];
    const netSpec = solInvitation.SOL_NETWORK_SPECS[meta.network];
    profiles[p] = {
      profile: p,
      network: meta.network,
      cluster: meta.cluster,
      mainnetBlocked: p === "sol-mainnet" && !mainnetPinned,
      pinnedProgram: solInvitation.SOL_PINNED_PROGRAMS[meta.network],
      defaultRpcs: p === "sol-mainnet" ? [...SOL_MAINNET_DEFAULT_RPCS] : [],
      suggestedProgramId: p === "sol-devnet" ? DEVNET_SUGGESTED_PROGRAM_ID : null,
      requiresDualRpc: meta.requiresDualRpc,
      maxNoid: formatUnits(netSpec.maxNoidMicro, 6),
      maxSol: formatUnits(netSpec.maxSolLamports, 9),
      maxSpl: formatUnits(netSpec.maxSplUnits, 6),
    };
  }

  const assets = SOL_ASSETS.map((a) => {
    const upper = a.toUpperCase();
    return {
      asset: a,
      symbol: upper,
      decimals: a === "sol" ? 9 : 6,
      isNative: a === "sol",
      freezeWarning: issuerFreezeWarning(upper),
      stablecoinIssuerFreezeRisk: a !== "sol",
      supportedProfiles: a === "usdt" ? ["sol-mainnet"] : [...SOL_PROFILES],
      mints: {
        mainnet: solInvitation.SOL_ASSET_SPECS.mainnet[upper]?.mint ?? (a === "sol" ? solInvitation.NATIVE_SOL_MINT_B58 : null),
        devnet: solInvitation.SOL_ASSET_SPECS.devnet[upper]?.mint ?? (a === "sol" ? solInvitation.NATIVE_SOL_MINT_B58 : null),
        localnet: solInvitation.SOL_ASSET_SPECS.localnet[upper]?.mint ?? (a === "sol" ? solInvitation.NATIVE_SOL_MINT_B58 : null),
      },
    };
  });

  const isFile = (p) => {
    try {
      const st = fsMod.lstatSync(p);
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  };

  let passphraseStatus;
  if (typeof deps.getPassphraseStatus === "function") {
    const raw = deps.getPassphraseStatus();
    if (raw && typeof raw === "object") {
      passphraseStatus = {
        ready: Boolean(raw.ready),
        mode: typeof raw.mode === "string" ? raw.mode : "unknown",
        reason: typeof raw.reason === "string" ? stripControlChars(raw.reason) : null,
      };
    }
  }
  if (!passphraseStatus) {
    if (typeof deps.passphrase === "string") {
      const valid = deps.passphrase.length >= 12 && !deps.passphrase.includes("\0");
      passphraseStatus = {
        ready: valid,
        mode: "server",
        reason: valid ? null : "Configured server passphrase is shorter than 12 characters.",
      };
    } else if (typeof deps.getPassphrase === "function") {
      passphraseStatus = {
        ready: true,
        mode: "provider",
        reason: null,
      };
    } else {
      passphraseStatus = {
        ready: false,
        mode: "none",
        reason: "Server passphrase store is unavailable. Unlock the vault or set SWAP_PASSPHRASE on the server process.",
      };
    }
  }

  return {
    ok: true,
    mainnetPinned,
    mainnetBlocked: !mainnetPinned,
    devnetSuggestedProgramId: DEVNET_SUGGESTED_PROGRAM_ID,
    profiles,
    assets,
    tools: {
      swapCliAvailable: isFile(tools.swapCliPath),
      liveJsAvailable: isFile(tools.liveJsPath),
    },
    swaps: swapList.swaps,
    count: swapList.count,
    solDirExists,
    solDirConfigured: Boolean(solDir),
    passphraseReady: Boolean(passphraseStatus.ready),
    passphraseStatus,
    noidWalletConfigured: Boolean(deps.walletPath),
    programMode: Boolean(deps.programMode),
  };
}

/**
 * Sweep SOL or allowlisted SPL token (USDC/USDT) out of a swap file's sealed Solana key
 * to a user-provided destination Solana address via `swap-cli sol solkey emit` piped into
 * `live.js sweep --key-stdin` (raw key bytes never touch disk or JS strings).
 * Defaults to dry-run (`send !== true`); `send: true` requires exact `expectedSweepConfirmText`.
 */
async function runSolSweep(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const solDir = params.solDir || deps.solDir;
  const swapPath = containSolSwapPath(solDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readSolSwapPublic(swapPath, { fs: fsMod });
  assertMainnetFailClosed(swap.profile);

  if (!swap.hasSolKey) {
    throw solError(`Swap file "${swap.id}" has no sealed Solana key to sweep`, { status: 409 });
  }

  const asset = String(params.asset || "sol").trim().toLowerCase();
  if (!SOL_ASSETS.includes(asset)) {
    throw solError(`Unsupported sweep asset "${stripControlChars(params.asset)}" (expected sol, usdc, or usdt)`, { status: 400 });
  }
  const policy = resolveSolPolicy({ profile: swap.profile, asset, programId: swap.programId });
  const to = validateSolPartyPubkey(params.to, "to", policy);
  if (swap.solKeyPubkey && to === swap.solKeyPubkey) {
    throw solError("Destination Solana address must be different from the swap's own Solana address", { status: 400 });
  }

  const send = params.send === true;
  const expectedConfirm = expectedSweepConfirmText(swap, { asset, to });
  if (send) {
    const typed = typeof params.typedConfirm === "string" ? params.typedConfirm.trim() : "";
    if (typed !== expectedConfirm) {
      throw solError(`Typed confirmation mismatch. Expected exact text: ${expectedConfirm}`, {
        status: 400,
        code: "CONFIRM_REQUIRED",
        expectedConfirm,
      });
    }
  }

  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: swap.profile,
    rpc: params.rpc,
    rpc2: params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const liveArgs = ["sweep", "--to", to, "--asset", asset, "--key-stdin", ...rpcArgs];
  if (!isMainnetLike(swap.profile) && (params.allowPlainHttp === true || urls.some((u) => u.toLowerCase().startsWith("http://")))) {
    liveArgs.push("--allow-plain-http");
  }
  if (params.closeAta === false) liveArgs.push("--no-close-ata");
  if (params.forceSolWithTokens === true) liveArgs.push("--force-sol-with-tokens");
  if (params.maxPriorityFee !== undefined && params.maxPriorityFee !== null) {
    const s = String(params.maxPriorityFee).trim();
    if (!UINT_RE.test(s) || BigInt(s) > 10_000_000n) {
      throw solError("max_priority_fee must be an integer between 0 and 10000000", { status: 400 });
    }
    liveArgs.push("--max-priority-fee", s);
  }
  if (params.priorityFee !== undefined && params.priorityFee !== null) {
    const s = String(params.priorityFee).trim();
    if (!UINT_RE.test(s) || BigInt(s) > 10_000_000n) {
      throw solError("priority_fee must be an integer between 0 and 10000000", { status: 400 });
    }
    liveArgs.push("--priority-fee", s);
  }
  if (send) liveArgs.push("--send");

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "sweep", send });
  }

  const passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action: "sweep" });
  const scrubOpts = { urls, secrets: [passphrase] };

  const { emitRes, liveRes } = await runKeyPipedLiveCommand({
    tools,
    swapPath,
    passphrase,
    liveArgs,
    noidSwapHome: deps.noidSwapHome,
    deps,
  });

  checkKeyPipedResults({ emitRes, liveRes, action: "sweep", send, scrubOpts });
  const parsed = parseJsonToolOutput(liveRes, "live.js sweep", scrubOpts);

  return {
    ok: true,
    id: swap.id,
    action: "sweep",
    asset,
    to,
    dryRun: !send,
    send,
    expectedConfirm,
    result: secrets.redactDeep(parsed),
    swap: readSolSwapPublic(swapPath, { fs: fsMod }),
  };
}

/**
 * Rescue-sweep SOL or allowlisted SPL token (USDC/USDT) out of a standalone sealed Solana key
 * file (`sol-key.json`) using `swap-cli sol solkey emit --swap <keyFile>` piped into
 * `live.js sweep --key-stdin`, with passphrase derived for `swapId` (e.g. `offer-<id12>`).
 * Defaults to dry-run (`send !== true`); `send: true` requires exact `expectedSweepConfirmText`.
 */
async function runSolKeyFileSweep(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const keyFile = params.keyFile;
  if (
    typeof keyFile !== "string" ||
    !path.isAbsolute(keyFile) ||
    keyFile.includes("\0") ||
    path.basename(keyFile) !== OFFER_KEY_FILE
  ) {
    throw solError("Key file must be an absolute path to a sealed Solana key file", { status: 400 });
  }
  const keyDir = assertPlainDirectory(path.dirname(keyFile), "keyDir", fsMod);
  const candidate = path.join(keyDir, OFFER_KEY_FILE);
  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw solError("Sealed Solana key file not found", { status: 404 });
    }
    throw solError("Unable to inspect sealed Solana key file", { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size < 1 || st.size > 65536) {
    throw solError("Refusing symlink, non-regular, empty, or oversized Solana key file", { status: 400 });
  }
  const realKeyFile = fsMod.realpathSync(candidate);
  if (path.dirname(realKeyFile) !== keyDir) {
    throw solError("Resolved Solana key file escapes its directory", { status: 400 });
  }

  const swapId = normalizeSwapFilename(params.swapId).slice(0, -".sol.json".length);
  const profile = params.profile || "sol-mainnet";
  const meta = profileMeta(profile);
  assertMainnetFailClosed(meta.profile);

  const asset = String(params.asset || "sol").trim().toLowerCase();
  if (!SOL_ASSETS.includes(asset)) {
    throw solError(`Unsupported sweep asset "${stripControlChars(params.asset)}" (expected sol, usdc, or usdt)`, { status: 400 });
  }
  const programId = params.programId || solInvitation.SOL_PINNED_PROGRAMS[meta.network];
  const policy = resolveSolPolicy({ profile: meta.profile, asset, programId });
  const pubkey = params.pubkey ? validateSolPartyPubkey(params.pubkey, "pubkey", policy) : null;
  const to = validateSolPartyPubkey(params.to, "to", policy);
  if (pubkey && to === pubkey) {
    throw solError("Destination Solana address must be different from the key's own Solana address", { status: 400 });
  }

  const send = params.send === true;
  const expectedConfirm = expectedSweepConfirmText({ profile: meta.profile, asset }, { asset, to });
  if (send) {
    const typed = typeof params.typedConfirm === "string" ? params.typedConfirm.trim() : "";
    if (typed !== expectedConfirm) {
      throw solError(`Typed confirmation mismatch. Expected exact text: ${expectedConfirm}`, {
        status: 400,
        code: "CONFIRM_REQUIRED",
        expectedConfirm,
      });
    }
  }

  const useMainnetDefaults =
    isMainnetLike(meta.profile) &&
    (params.rpc === undefined || params.rpc === null || params.rpc === "") &&
    (params.rpc2 === undefined || params.rpc2 === null || params.rpc2 === "");
  const { args: rpcArgs, urls } = buildLiveRpcFlags({
    profile: meta.profile,
    rpc: useMainnetDefaults ? SOL_MAINNET_DEFAULT_RPCS[0] : params.rpc,
    rpc2: useMainnetDefaults ? SOL_MAINNET_DEFAULT_RPCS[1] : params.rpc2,
    allowSingleRpc: params.allowSingleRpc,
    allowPlainHttp: params.allowPlainHttp,
    genesisHash: params.genesisHash,
    commitment: params.commitment,
  });

  const liveArgs = ["sweep", "--to", to, "--asset", asset, "--key-stdin", ...rpcArgs];
  if (!isMainnetLike(meta.profile) && (params.allowPlainHttp === true || urls.some((u) => u.toLowerCase().startsWith("http://")))) {
    liveArgs.push("--allow-plain-http");
  }
  if (params.closeAta === false) liveArgs.push("--no-close-ata");
  if (params.forceSolWithTokens === true) liveArgs.push("--force-sol-with-tokens");
  if (params.maxPriorityFee !== undefined && params.maxPriorityFee !== null) {
    const s = String(params.maxPriorityFee).trim();
    if (!UINT_RE.test(s) || BigInt(s) > 10_000_000n) {
      throw solError("max_priority_fee must be an integer between 0 and 10000000", { status: 400 });
    }
    liveArgs.push("--max-priority-fee", s);
  }
  if (params.priorityFee !== undefined && params.priorityFee !== null) {
    const s = String(params.priorityFee).trim();
    if (!UINT_RE.test(s) || BigInt(s) > 10_000_000n) {
      throw solError("priority_fee must be an integer between 0 and 10000000", { status: 400 });
    }
    liveArgs.push("--priority-fee", s);
  }
  if (send) liveArgs.push("--send");

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(keyDir, { swapId, action: "offer_sweep", send });
  }

  const passphrase = await resolvePassphrase(deps, { swapId, swapPath: realKeyFile, role: "bob", action: "offer_sweep" });
  const scrubOpts = { urls, secrets: [passphrase] };

  const { emitRes, liveRes } = await runKeyPipedLiveCommand({
    tools,
    swapPath: realKeyFile,
    passphrase,
    liveArgs,
    noidSwapHome: deps.noidSwapHome,
    deps,
  });

  checkKeyPipedResults({ emitRes, liveRes, action: "sweep", send, scrubOpts });
  const parsed = parseJsonToolOutput(liveRes, "live.js sweep", scrubOpts);

  return {
    ok: true,
    swapId,
    pubkey,
    action: "sweep",
    asset,
    to,
    dryRun: !send,
    send,
    expectedConfirm,
    result: secrets.redactDeep(parsed),
  };
}

// ------------------------------------------------------------------ Handover Digest, Sign/Verify & Gate Helpers (Track 3C)

const SOL_HANDOVER_PREFIX = "no1d-swap-sol-v1 ";
const SOL_HANDOVER_DOMAIN_ADDRESSES = "no1d-swap-sol-v1 addresses";
const SOL_HANDOVER_DOMAIN_CHECKED = "no1d-swap-sol-v1 checked";
const SOL_HANDOVER_MAX_BYTES = 512;
const SOL_HANDOVER_HEX64_RE = /^[0-9a-f]{64}$/;
const SOL_HANDOVER_SIG_RE = /^0x[0-9a-f]{128}$/;
const SOL_BOARD_FRESH_S = 120;
const SOL_BOARD_REVOKABLE = new Set(["fund_noid", "lock_sol"]);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;

function isCanonicalEd25519Sig64(sig64) {
  if (!Buffer.isBuffer(sig64) || sig64.length !== 64) return false;
  let s = 0n;
  for (let i = 63; i >= 32; i--) {
    s = (s << 8n) | BigInt(sig64[i]);
  }
  return s < ED25519_L;
}

/**
 * Domain-locked validation for Solana handover signing messages BEFORE touching any key or passphrase.
 * Accepts ONLY canonical `no1d-swap-sol-v1 addresses` (5 lines) or `no1d-swap-sol-v1 checked` (4 lines).
 */
function validateSolHandoverMessageText(message) {
  if (typeof message !== "string") {
    throw solError('Refusing handover message: expected a UTF-8 string starting with "no1d-swap-sol-v1 "', {
      status: 400,
      code: "INVALID_HANDOVER_MESSAGE",
    });
  }
  if (!message.startsWith(SOL_HANDOVER_PREFIX)) {
    throw solError('Refusing handover message: message must start with "no1d-swap-sol-v1 "', {
      status: 400,
      code: "INVALID_HANDOVER_MESSAGE",
    });
  }
  const bytes = Buffer.from(message, "utf8");
  if (bytes.length === 0 || bytes.length > SOL_HANDOVER_MAX_BYTES) {
    throw solError(`Refusing handover message: length ${bytes.length} outside 1..${SOL_HANDOVER_MAX_BYTES} bytes`, {
      status: 400,
      code: "INVALID_HANDOVER_MESSAGE",
    });
  }
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) {
      throw solError("Refusing handover message: only printable ASCII and LF are permitted", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
  }
  const lines = message.split("\n");
  if (lines[0] === SOL_HANDOVER_DOMAIN_ADDRESSES) {
    if (lines.length !== 5) {
      throw solError("Refusing handover addresses message: expected exactly 5 lines", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    const [, offer, take, bobNoid, bobSender] = lines;
    if (!SOL_HANDOVER_HEX64_RE.test(offer) || !SOL_HANDOVER_HEX64_RE.test(take)) {
      throw solError("Refusing handover addresses message: offer and take must be 64 lower-case hex", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    const decNoid = decodeBech32m(bobNoid, "o", 32);
    if (!decNoid.ok || decNoid.bytes.every((b) => b === 0)) {
      throw solError("Refusing handover addresses message: invalid bob_noid address", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    if (bobSender.trim() !== bobSender) {
      throw solError("Refusing handover addresses message: bob_sender has whitespace", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    let pkBytes;
    try {
      pkBytes = solInvitation.decodePubkey(bobSender);
    } catch {
      throw solError("Refusing handover addresses message: invalid bob_sender Base58 pubkey", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    if (pkBytes.every((b) => b === 0) || solInvitation.isReservedSolanaPubkey(bobSender) || !solInvitation.isOnEd25519Curve(pkBytes)) {
      throw solError("Refusing handover addresses message: bob_sender is reserved or off-curve", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    return { purpose: "addresses", offer, take, bobNoid, bobSender, bytes };
  }
  if (lines[0] === SOL_HANDOVER_DOMAIN_CHECKED) {
    if (lines.length !== 4) {
      throw solError("Refusing handover checked message: expected exactly 4 lines", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    const [, offer, take, digest] = lines;
    if (!SOL_HANDOVER_HEX64_RE.test(offer) || !SOL_HANDOVER_HEX64_RE.test(take) || !SOL_HANDOVER_HEX64_RE.test(digest)) {
      throw solError("Refusing handover checked message: offer, take, and digest must be 64 lower-case hex", {
        status: 400,
        code: "INVALID_HANDOVER_MESSAGE",
      });
    }
    return { purpose: "checked", offer, take, digest, bytes };
  }
  throw solError(`Refusing handover message: unsupported domain header (expected "${SOL_HANDOVER_DOMAIN_ADDRESSES}" or "${SOL_HANDOVER_DOMAIN_CHECKED}")`, {
    status: 400,
    code: "INVALID_HANDOVER_MESSAGE",
  });
}

function verifySolHandoverEd25519Direct(message, signer, signature) {
  try {
    validateSolHandoverMessageText(message);
  } catch (e) {
    return { ok: false, valid: false, error: (e && e.message) || "invalid handover message" };
  }
  if (typeof signer !== "string" || signer.length === 0 || signer.trim() !== signer) {
    return { ok: false, valid: false, error: "invalid signer: must be a canonical Base58 Solana pubkey" };
  }
  let pubBytes;
  try {
    pubBytes = solInvitation.decodePubkey(signer);
  } catch {
    return { ok: false, valid: false, error: "invalid signer: must be a canonical Base58 32-byte Solana pubkey" };
  }
  if (pubBytes.every((b) => b === 0) || solInvitation.isReservedSolanaPubkey(signer) || !solInvitation.isOnEd25519Curve(pubBytes)) {
    return { ok: false, valid: false, error: "invalid signer: reserved or off-curve Solana pubkey refused" };
  }
  if (typeof signature !== "string" || !SOL_HANDOVER_SIG_RE.test(signature)) {
    return { ok: false, valid: false, error: "invalid signature: must be 0x followed by 128 lower-case hex characters" };
  }
  const sig64 = Buffer.from(signature.slice(2), "hex");
  if (!isCanonicalEd25519Sig64(sig64)) {
    return { ok: false, valid: false, error: "invalid signature: non-canonical Ed25519 signature scalar" };
  }
  try {
    const keyObj = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]), format: "der", type: "spki" });
    const verified = crypto.verify(null, Buffer.from(message, "utf8"), keyObj, sig64) === true;
    if (!verified) {
      return { ok: false, valid: false, error: "Ed25519 signature verification failed" };
    }
    return { ok: true, valid: true, signer };
  } catch {
    return { ok: false, valid: false, error: "Ed25519 signature verification failed" };
  }
}

function containRegularPlainFile(filePath, label, fsMod = fs, maxBytes = MAX_SWAP_FILE_BYTES) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw solError(`${label} must be an absolute path without null bytes`, { status: 400 });
  }
  const realDir = assertPlainDirectory(path.dirname(filePath), `${label} dir`, fsMod);
  const base = path.basename(filePath);
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\")) {
    throw solError(`${label} has an invalid filename`, { status: 400 });
  }
  const candidate = path.join(realDir, base);
  if (path.dirname(candidate) !== realDir) {
    throw solError(`${label} escapes its parent directory`, { status: 400 });
  }
  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw solError(`${label} not found`, { status: 404 });
    }
    throw solError(`Unable to inspect ${label}`, { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size < 1 || st.size > maxBytes) {
    throw solError(`Refusing symlink, non-regular, empty, or oversized ${label}`, { status: 400 });
  }
  const realTarget = fsMod.realpathSync(candidate);
  if (path.dirname(realTarget) !== realDir) {
    throw solError(`Resolved ${label} escapes its parent directory`, { status: 400 });
  }
  return realTarget;
}

/**
 * Read-only, passphrase-free Solana bundle digest computation via `swap-cli sol bundle <file> --json`.
 * Refuses symlinks and oversized/escaped files; returns `{ ok: true, bundle_digest, bundle_check, opening_hex_len }`.
 */
async function runSolBundleDigest(params = {}, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapCliPath = params.swapCliBin || tools.swapCliPath;
  const solDir = params.solDir || deps.solDir;

  let targetPath;
  if (params.id !== undefined && params.id !== null) {
    const rawId = String(params.id);
    if (params.bundle === true || rawId.endsWith(".bundle.json")) {
      const realDir = assertPlainDirectory(solDir, "solDir", fsMod);
      const stem = rawId.endsWith(".bundle.json") ? rawId.slice(0, -".bundle.json".length) : rawId;
      const candidate = containSiblingFile(realDir, stem, ".bundle.json", fsMod);
      targetPath = containRegularPlainFile(candidate, "Solana bundle file", fsMod, MAX_SWAP_FILE_BYTES);
    } else {
      targetPath = containSolSwapPath(solDir, rawId, { mustExist: true, fs: fsMod });
    }
  } else if (typeof params.filePath === "string" && params.filePath.length > 0) {
    targetPath = containRegularPlainFile(params.filePath, "Solana bundle/swap file", fsMod, MAX_SWAP_FILE_BYTES);
  } else {
    throw solError("runSolBundleDigest requires either id (with solDir) or filePath", { status: 400 });
  }

  const res = await execTool(
    swapCliPath,
    ["sol", "bundle", targetPath, "--json"],
    {
      toolKind: "swapCli",
      noidSwapHome: deps.noidSwapHome,
      cwd: path.dirname(targetPath),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    },
    deps
  );
  const parsed = parseJsonToolOutput(res, "swap-cli sol bundle");
  const bundleDigest = parsed && typeof parsed.bundle_digest === "string" ? parsed.bundle_digest : null;
  const bundleCheck = parsed && typeof parsed.bundle_check === "string" ? parsed.bundle_check : null;
  const openingHexLen = parsed && Number.isSafeInteger(parsed.opening_hex_len) ? parsed.opening_hex_len : null;
  if (
    !bundleDigest ||
    !SOL_HANDOVER_HEX64_RE.test(bundleDigest) ||
    !bundleCheck ||
    !/^[0-9a-f]{16}$/.test(bundleCheck) ||
    bundleCheck !== bundleDigest.slice(0, 16) ||
    openingHexLen === null ||
    openingHexLen <= 0
  ) {
    throw solError("swap-cli sol bundle returned malformed digest metadata", { status: 500 });
  }
  return {
    ok: true,
    bundle_digest: bundleDigest,
    bundle_check: bundleCheck,
    opening_hex_len: openingHexLen,
  };
}

/**
 * Domain-locked Solana Ed25519 handover message signing via zero-disk pipe:
 * `swap-cli sol solkey emit` -> `sol/scripts/live.js sign-message --keypair-stdin --message <msg>`.
 * Strictly validates `message` starts with `"no1d-swap-sol-v1 "` and matches canonical handover
 * tuple format BEFORE touching any key or passphrase.
 */
async function runSolSignMessage(params = {}, deps = {}) {
  const fsMod = deps.fs || fs;
  // Domain lock BEFORE touching any key file, folder guard, or passphrase!
  validateSolHandoverMessageText(params.message);

  const baseTools = resolveToolPaths(deps);
  const tools = {
    ...baseTools,
    swapCliPath: params.swapCliBin || baseTools.swapCliPath,
    liveJsPath: params.liveJsPath || baseTools.liveJsPath,
    nodePath: params.nodeBin || baseTools.nodePath,
  };

  let targetPath;
  let swapId;
  if (typeof params.keyFilePath === "string" && params.keyFilePath.length > 0) {
    targetPath = containRegularPlainFile(params.keyFilePath, "sealed Solana key file", fsMod, MAX_SWAP_FILE_BYTES);
    swapId = params.id ? normalizeSwapFilename(params.id).slice(0, -".sol.json".length) : path.basename(targetPath);
  } else {
    const solDir = params.solDir || deps.solDir;
    targetPath = containSolSwapPath(solDir, params.id, { mustExist: true, fs: fsMod });
    const swap = readSolSwapPublic(targetPath, { fs: fsMod });
    if (!swap.hasSolKey) {
      throw solError(`Swap file "${swap.id}" has no sealed Solana key for signing`, { status: 409 });
    }
    swapId = swap.id;
  }

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(targetPath), { swapId, action: "sign_message" });
  }

  let passphrase;
  if (typeof params.passphrase === "string") {
    if (params.passphrase.length < 12 || params.passphrase.includes("\0")) {
      throw solError("Passphrase must be at least 12 characters without null bytes", {
        status: 409,
        code: "PASSPHRASE_UNAVAILABLE",
      });
    }
    passphrase = params.passphrase;
  } else {
    passphrase = await resolvePassphrase(deps, { swapId, swapPath: targetPath, role: "bob", action: "sign_message" });
  }

  const scrubOpts = { secrets: [passphrase] };
  const { emitRes, liveRes } = await runKeyPipedLiveCommand({
    tools,
    swapPath: targetPath,
    passphrase,
    liveArgs: ["sign-message", "--keypair-stdin", "--message", params.message],
    noidSwapHome: deps.noidSwapHome,
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    deps,
  });

  checkKeyPipedResults({ emitRes, liveRes, action: "sign-message", send: false, scrubOpts });
  const parsed = parseJsonToolOutput(liveRes, "live.js sign-message", scrubOpts);
  if (
    !parsed ||
    parsed.ok !== true ||
    typeof parsed.signer !== "string" ||
    typeof parsed.signature !== "string" ||
    !SOL_HANDOVER_SIG_RE.test(parsed.signature)
  ) {
    throw solError("live.js sign-message returned unexpected shape", { status: 500 });
  }

  const selfCheck = verifySolHandoverEd25519Direct(params.message, parsed.signer, parsed.signature);
  if (!selfCheck.ok || !selfCheck.valid) {
    throw solError(`live.js sign-message output failed offline verification: ${selfCheck.error || "invalid"}`, {
      status: 500,
    });
  }

  return {
    ok: true,
    signer: parsed.signer,
    signature: parsed.signature,
  };
}

/**
 * Read-only, key-free Ed25519 handover message verification.
 * Uses pure-JS `verifyHandoverMessage` from `sol/scripts/live.js` directly in-process for fast
 * deterministic verification by default, or invokes `live.js verify-message` when `useSubprocess`
 * or custom `spawn`/`execFile` test hooks are supplied.
 */
async function runSolVerifyMessage(params = {}, deps = {}) {
  if (!params || typeof params !== "object") {
    return { ok: false, valid: false, error: "verification parameters are required" };
  }
  const { signer, signature, message, liveJsPath, nodeBin, timeoutMs, useSubprocess } = params;
  if (typeof message !== "string" || typeof signer !== "string" || typeof signature !== "string") {
    return { ok: false, valid: false, error: "signer, signature, and message must be strings" };
  }

  const shouldSpawn = useSubprocess === true || typeof deps.spawn === "function" || typeof deps.execFile === "function";
  if (shouldSpawn) {
    const baseTools = resolveToolPaths(deps);
    const nodeExec = nodeBin || baseTools.nodePath;
    const liveScript = liveJsPath || baseTools.liveJsPath;
    const res = await execTool(
      nodeExec,
      [liveScript, "verify-message", "--signer", signer, "--signature", signature, "--message", message],
      {
        toolKind: "liveJs",
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      deps
    );
    if (res.error) {
      return { ok: false, valid: false, error: scrubUrlCreds(res.error.message || res.error) };
    }
    if (res.timedOut) {
      return { ok: false, valid: false, error: "live.js verify-message timed out" };
    }
    try {
      const parsed = JSON.parse(String(res.stdout || "").trim());
      if (parsed && parsed.ok === true && parsed.valid === true && typeof parsed.signer === "string") {
        return { ok: true, valid: true, signer: parsed.signer };
      }
      return {
        ok: false,
        valid: false,
        error: scrubUrlCreds((parsed && parsed.error) || res.stderr || "signature verification failed"),
      };
    } catch {
      return {
        ok: false,
        valid: false,
        error: scrubUrlCreds(res.stderr || "live.js verify-message produced invalid JSON"),
      };
    }
  }

  try {
    const resolvedLive = liveJsPath || deps.liveJsPath || path.join(REPO_ROOT, "sol", "scripts", "live.js");
    const liveMod = require(resolvedLive);
    if (liveMod && typeof liveMod.verifyHandoverMessage === "function") {
      return liveMod.verifyHandoverMessage(message, signer, signature);
    }
  } catch {
    // Fall back to direct Node crypto Ed25519 verification with identical domain/scalar checks.
  }
  return verifySolHandoverEd25519Direct(message, signer, signature);
}

/**
 * Mirrors `gate.js:boardReasons()` for Solana handover swaps.
 * Refuses coins-in spends (`fund_noid`, `lock_sol`) unless `handover.sig_verified === true`,
 * `handover.checked_digest === bundleDigest`, `handover.files_changed !== true`, and the handover
 * was not stopped before this step started (Amendment F: never blocks claim/refund/close/sweeps).
 *
 * @param {{ swap?: object, handover?: object|null, bundleDigest?: string|null, spendKind?: string, nowS?: number }} ctx
 * @returns {Array<{ code: string, text: string }>}
 */
function solBoardReasons({ swap, handover, bundleDigest, spendKind, nowS } = {}) {
  const reasons = [];
  const no = (code, text) => reasons.push({ code, text });

  let kind = spendKind;
  if (kind === "lock") kind = "lock_sol";
  if (kind === undefined || kind === null) {
    kind = swap && swap.role === "bob" ? "lock_sol" : "fund_noid";
  }
  // Amendment F: handover rules gate ONLY coins-in steps (`fund_noid`, `lock_sol`), never exits or sweeps.
  if (!SOL_BOARD_REVOKABLE.has(kind)) {
    return reasons;
  }

  if (!handover || typeof handover !== "object" || Array.isArray(handover)) {
    no("handover_check_missing", "Solana handover check record is missing: verified counterparty check is required before funding or locking.");
    return reasons;
  }

  const started = handover.started && typeof handover.started === "object" ? handover.started : null;
  if (Boolean(handover.stopped) && !(started && started[kind] === true)) {
    no("board_stopped", "The handover stopped for this swap before this step started: unstarted funding or lock is refused (watch and recovery continue).");
  }

  if (handover.files_changed === true) {
    no("handover_digest_stale", "A Solana swap or bundle file changed after the handover digest was checked.");
  }

  const chk = handover.check && typeof handover.check === "object" ? handover.check : null;
  const sigVerified =
    handover.sig_verified === true ||
    handover.sigVerified === true ||
    (chk !== null && (chk.sig_verified === true || chk.sigVerified === true));
  if (!sigVerified) {
    no("handover_check_sender", "Bob's Ed25519 handover signature has not been verified.");
  }

  const swapBobSender = swap && typeof swap.bobSender === "string" && swap.bobSender ? swap.bobSender : null;
  const handoverSigner =
    typeof handover.bob_sender === "string" && handover.bob_sender
      ? handover.bob_sender
      : typeof handover.bobSender === "string" && handover.bobSender
        ? handover.bobSender
        : typeof handover.signer === "string" && handover.signer
          ? handover.signer
          : chk && typeof chk.bob_sender === "string" && chk.bob_sender
            ? chk.bob_sender
            : chk && typeof chk.bobSender === "string" && chk.bobSender
              ? chk.bobSender
              : null;
  if (swapBobSender && (!handoverSigner || handoverSigner !== swapBobSender)) {
    no("handover_check_sender", "Handover signature signer is missing or does not match the swap's bob_sender Solana key.");
  }

  const checkedDigest =
    typeof handover.checked_digest === "string"
      ? handover.checked_digest
      : chk && typeof chk.digest === "string"
        ? chk.digest
        : null;
  if (typeof bundleDigest !== "string" || !SOL_HANDOVER_HEX64_RE.test(bundleDigest)) {
    no("handover_digest_missing", "Local Solana bundle digest is missing or invalid.");
  } else if (!checkedDigest || !SOL_HANDOVER_HEX64_RE.test(checkedDigest)) {
    no("handover_check_missing", "Verified handover checked_digest is missing.");
  } else if (checkedDigest !== bundleDigest) {
    no("handover_digest_mismatch", "Handover checked_digest does not match the swap file's bundle digest.");
  }

  if (Number.isFinite(handover.at_ms) && Number.isFinite(nowS)) {
    const age = nowS - Math.floor(handover.at_ms / 1000);
    if (!Number.isFinite(age) || age > SOL_BOARD_FRESH_S || age < -10) {
      no("handover_digest_stale", `Handover check record is ${Number.isFinite(age) ? age + " s old" : "of unknown age"}; it must be younger than ${SOL_BOARD_FRESH_S} s.`);
    }
  }

  return reasons;
}

function createSolOps(deps = {}) {
  const solDir = deps.solDir;
  const withSolDir = (p = {}) => ({ ...p, solDir: p.solDir || solDir });
  return {
    DEVNET_SUGGESTED_PROGRAM_ID,
    SOL_PROFILES,
    SOL_ASSETS,
    containSolSwapPath: (idOrFile, opts) => containSolSwapPath(solDir, idOrFile, { fs: deps.fs, ...(opts || {}) }),
    scrubUrlCreds,
    stripControlChars,
    readSolSwapPublic: (filePath) => readSolSwapPublic(filePath, { fs: deps.fs }),
    readSolBundle: (params) => readSolBundle(withSolDir(params), deps),
    parseDecimalToUnits,
    formatUnits,
    issuerFreezeWarning,
    expectedConfirmText,
    expectedSolConfirmPhrase: expectedConfirmText,
    expectedSweepConfirmText,
    verifyTypedConfirm,
    deriveNextAction,
    parseSolInvitationInput,
    buildAndEncodeSolInvitation,
    listSolSwaps: (config) => listSolSwaps(solDir, { fs: deps.fs, ...(config || {}) }),
    listSolAtStake: (opts) => listSolAtStake(solDir, { fs: deps.fs, ...(opts || {}) }),
    getCapabilities: () => getCapabilities(solDir, deps),
    getSwap: (id) => {
      const p = containSolSwapPath(solDir, id, { mustExist: true, fs: deps.fs });
      return readSolSwapPublic(p, { fs: deps.fs });
    },
    keygenAndCreateSwap: (params) => keygenAndCreateSwap(withSolDir(params), deps),
    makeOfferKey: (params) => makeOfferKey(withSolDir(params), deps),
    runSolIntentSet: (params) => runSolIntentSet(withSolDir(params), deps),
    runSolIntentClear: (params) => runSolIntentClear(withSolDir(params), deps),
    runSolSelftest: (params) => runSolSelftest(withSolDir(params), deps),
    runSolTick: (params) => runSolTick(withSolDir(params), deps),
    runSolStatus: (params) => runSolStatus(withSolDir(params), deps),
    runSolBalance: (params) => runSolBalance(withSolDir(params), deps),
    runSolDepositPlan: (params) => runSolDepositPlan(withSolDir(params), deps),
    runSolCheckProgram: (params) => runSolCheckProgram(params, deps),
    runSolClaimNoid: (params) => runSolClaimNoid(withSolDir(params), deps),
    runSolNoidWalletBalance: (params) => runSolNoidWalletBalance(withSolDir(params), deps),
    runSolFundNoid: (params) => runSolFundNoid(withSolDir(params), deps),
    runSolRecoverNoid: (params) => runSolRecoverNoid(withSolDir(params), deps),
    runSolSweepNoid: (params) => runSolSweepNoid(withSolDir(params), deps),
    runSolHtlcAction: (params) => runSolHtlcAction(withSolDir(params), deps),
    runSolSweep: (params) => runSolSweep(withSolDir(params), deps),
    runSolKeyFileSweep: (params) => runSolKeyFileSweep(params, deps),
    runSolBundleDigest: (params) => runSolBundleDigest(withSolDir(params), deps),
    runSolSignMessage: (params) => runSolSignMessage(withSolDir(params), deps),
    runSolVerifyMessage: (params) => runSolVerifyMessage(params, deps),
    solBoardReasons,
  };
}

module.exports = {
  // Constants
  DEVNET_SUGGESTED_PROGRAM_ID,
  SOL_MAINNET_DEFAULT_RPCS,
  SOL_PROFILES,
  SOL_ASSETS,
  SOL_HTLC_ACTIONS,
  SOL_ALL_ACTIONS,
  SOL_CONFIRM_KINDS,
  SOL_INTENT_KINDS,
  SOL_PHASES,
  SOL_TERMINAL_PHASES,
  SOL_IN_CONTRACT,

  // Containment, sanitization & decimals
  SOL_VERDICT_MAX_AGE_SECS,
  SOL_PROFILE_MAX_LOCK_SECS,
  SOL_PROFILE_MAX_BUNDLE_WINDOW_SECS,
  sanitizeLastVerdict,
  evaluateLockVerdict,
  assertSafeSolTimelockWindow,
  containSolSwapPath,
  scrubUrlCreds,
  scrubOsPaths,
  stripControlChars,
  readSolSwapPublic,
  readSolBundle,
  parseDecimalToUnits,
  formatUnits,
  issuerFreezeWarning,
  resolveSolPolicy,
  validateRpcList,
  assertMainnetFailClosed,

  // Confirmations
  expectedConfirmText,
  expectedSolConfirmPhrase: expectedConfirmText,
  expectedSweepConfirmText,
  verifyTypedConfirm,
  deriveNextAction,

  // Invitations
  parseSolInvitationInput,
  buildAndEncodeSolInvitation,

  // Discovery & runners
  MAX_SOL_SWAPS,
  listSolSwaps,
  solSwapToAtStake,
  listSolAtStake,
  getCapabilities,
  keygenAndCreateSwap,
  makeOfferKey,
  OFFER_KEY_FILE,
  runSolIntentSet,
  runSolIntentClear,
  runSolSelftest,
  runSolTick,
  runSolStatus,
  runSolBalance,
  runSolDepositPlan,
  runSolCheckProgram,
  runSolClaimNoid,
  runSolNoidWalletBalance,
  runSolFundNoid,
  runSolRecoverNoid,
  runSolSweepNoid,
  runSolHtlcAction,
  runSolSweep,
  runSolKeyFileSweep,
  runSolBundleDigest,
  runSolSignMessage,
  runSolVerifyMessage,
  solBoardReasons,
  validateSolHandoverMessageText,

  // Process helpers (exported for unit tests)
  isSolSwapPreLock,
  assertSolSwapWithinRemoteCaps,
  runSpawnCaptured,
  ACTIVE_TEMP_SECRET_FILES,

  // Factory
  createSolOps,
};
