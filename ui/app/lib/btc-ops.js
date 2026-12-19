"use strict";
/*
 * Bitcoin (`BTC`) swap operations & CLI/live.js orchestration backend.
 *
 * Strictly zero-secret-leakage and fail-closed:
 *   - `BTC_MAINNET_ENABLED = true`: `btc-mainnet` / `mainnet` is enabled for v0.6.0 with strict
 *     dual-explorer & dual-node enforcement (and fails closed with `409 MAINNET_DISABLED` if ever disabled).
 *   - Swap files (`*.btc.json`), sibling files (`*.bundle.json`), and WIF key files (`*.wif`)
 *     are strictly contained inside `realpath(btcDir)` with `lstatSync` symlink refusal,
 *     1 MiB swap file cap, and strict POSIX `0600` mode enforcement on WIF and wallet files.
 *   - `.btc.json` reads return ONLY allowlisted public metadata (NEVER `sealed_secret`,
 *     `sealed_btc_key`, `revealed_secret_hex`, `contract_opening_hex`, WIFs, or preimages),
 *     verified defense-in-depth with `secrets.redactDeep` and `secrets.hasSecretField`.
 *   - Zero secrets in `argv`, zero `shell: true`; `SWAP_PASSPHRASE` is passed ONLY in `swap-cli`
 *     child `env` (NEVER in `btc/scripts/live.js` env).
 *   - `live.js claim` streams `swap-cli btc secret` stdout `Buffer` chunks (zero-filled immediately)
 *     into a `0600` temp file inside a `0700` `mkdtempSync` directory, passes `--secret-file`,
 *     NEVER returns/logs raw `claim.hex`, and zero-overwrites + `fsyncSync` + unlinks + rmdirs
 *     in `finally` PLUS an `ACTIVE_TEMP_SECRET_FILES` `process.once("exit", ...)` fallback.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");

const secrets = require("./secrets");
const btcInvitation = require("./btc-invitation");
const NR = require("./noidremote");
const qr = require("./qr");
const { decodeBech32m } = require("./bech32");
const { HttpJsonRpc } = require("./rpc");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

// Pinned RISC Zero equivalence guest image id (`swap-cli/src/params.rs::EQUIV_IMAGE_ID`).
const EQUIV_IMAGE_ID_HEX = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";

// Default Esplora endpoints and fee rate policy (`btc/src/esplora.js` parity).
const DEFAULT_PRIMARY_EXPLORER = "https://mempool.space/signet/api";
const DEFAULT_FALLBACK_EXPLORER = "https://blockstream.info/signet/api";
const MAINNET_PRIMARY_EXPLORER = "https://mempool.space/api";
const MAINNET_FALLBACK_EXPLORER = "https://blockstream.info/api";
const MIN_FEE_RATE = 1;
const DEFAULT_MAX_FEE_RATE = 50;
const MAINNET_DEFAULT_MAX_FEE_RATE = 200;
const MAX_FEE_RATE = 2000;

const BTC_MAINNET_ENABLED = btcInvitation.BTC_MAINNET_ENABLED;
const BTC_PROFILES = Object.freeze(["btc-signet", "btc-regtest", "btc-mainnet"]);
const BTC_HTLC_ACTIONS = Object.freeze(["lock", "claim", "refund"]);
const BTC_ALL_ACTIONS = Object.freeze(["lock", "claim", "refund", "claim_noid"]);
const BTC_CONFIRM_KINDS = Object.freeze(["lock", "claim", "refund", "claim_noid", "refund_noid"]);
const BTC_INTENT_KINDS = Object.freeze(["lock_btc", "reveal_btc", "refund_btc"]);
const ACTION_TO_INTENT_KIND = Object.freeze({
  lock: "lock_btc",
  claim: "reveal_btc",
  refund: "refund_btc",
});
const BTC_PHASES = Object.freeze([
  "created",
  "noid_funded",
  "btc_locked",
  "btc_claimed",
  "settled",
  "refunded",
  "aborted",
  "lost",
]);
const BTC_PHASE_SET = new Set(BTC_PHASES);
const BTC_TERMINAL_PHASES = new Set(["settled", "refunded", "aborted", "lost"]);

const SWAP_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.btc\.json$/;
const SWAP_ID_STEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WIF_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.wif$/;
const RECEIPT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:bin|receipt|json)$/;
const HEX32_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;
const OUTPOINT_RE = /^([0-9a-fA-F]{64}):(\d+)$/;
const UINT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const POS_UINT_RE = /^[1-9][0-9]{0,29}$/;
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

const MAX_SWAP_FILE_BYTES = 1024 * 1024;
const MAX_WIF_FILE_BYTES = 4096;
const MAX_RECEIPT_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CHILD_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_SECRET_FILE_BYTES = 512;
const BTC_VERDICT_MAX_AGE_SECS = 180;
const VERDICT_MAX_FUTURE_SKEW_SECS = 60;
// Match swap-cli/src/params.rs::MIN_CLOSE_FEE (5,800 micro-NOID) so small valid Signet/Regtest
// Alice swaps (0.02-0.05 NOID) do not fail `3 * fee_estimate >= amount_micronoid`.
const DEFAULT_FEE_ESTIMATE_MICRONOID = "5800";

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

const PROFILE_META = Object.freeze({
  "btc-signet": Object.freeze({
    profile: "btc-signet",
    network: "signet",
    confirmLabel: "SIGNET",
    requiresDualNode: true,
    allowSingleNodeOverride: true,
    liveJsSupported: true,
  }),
  "btc-regtest": Object.freeze({
    profile: "btc-regtest",
    network: "regtest",
    confirmLabel: "REGTEST",
    requiresDualNode: false,
    allowSingleNodeOverride: true,
    liveJsSupported: false,
  }),
  "btc-mainnet": Object.freeze({
    profile: "btc-mainnet",
    network: "mainnet",
    confirmLabel: "MAINNET",
    requiresDualNode: true,
    allowSingleNodeOverride: false,
    liveJsSupported: true,
  }),
});

// ------------------------------------------------------------------ Error & String Scrubbing Helpers

function btcError(message, extra = {}) {
  const err = new Error(scrubUrlCreds(String(message || "Bitcoin operation failed")));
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
const LABELED_SECRET_KV_RE =
  /("(?:seedHex|seed_hex|secret|secret_hex|preimage|revealed_secret_hex|revealedSecret|passphrase|password|sealed_secret|sealed_btc_key|opening_hex|contract_opening_hex|sealed|private_key|privkey|wif)"\s*:\s*)"[^"]*"/gi;
const ENV_PASSPHRASE_RE = /\bSWAP_PASSPHRASE\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n"'`]+)/g;
const WIF_RE = /\b[5KLc9][1-9A-HJ-NP-Za-km-z]{49,51}\b/g;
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
 * Strip `https://user:pass@host` credentials, non-root URL paths, query secrets,
 * `SWAP_PASSPHRASE=...` (including multi-word values), WIF private keys, and 64+ hex secret strings.
 * Runs URL scrubbing BEFORE `opts.secrets` replacement so inline `<redacted>` tokens never
 * truncate URL matching.
 *
 * `opts.paths` (`[{ path, label }]`) additionally replaces local filesystem paths with neutral placeholders
 * first (see {@link scrubLocalPaths}), so a tool error never leaks an absolute host path.
 *
 * @param {unknown} text
 * @param {{ urls?: string[], secrets?: string[], paths?: Array<{path: string, label: string}>, allowHex?: Set<string>, keepNewlines?: boolean }} [opts]
 * @returns {string}
 */
function scrubUrlCreds(text, opts = {}) {
  let out = typeof text === "string" ? text : String(text ?? "");

  // Pass 0: local filesystem paths -> neutral placeholders (before URL passes so `file://` forms collapse too).
  if (Array.isArray(opts.paths)) out = scrubLocalPaths(out, opts.paths);

  // Pass 1: scrub any scheme URL (`https://`, `http://`, `wss://`, etc.) FIRST.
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
  out = out.replace(LABELED_SECRET_KV_RE, '$1"<redacted>"');
  out = out.replace(WIF_RE, "<redacted-wif>");
  out = scrubOsPaths(out);

  const allow = opts.allowHex instanceof Set ? opts.allowHex : null;
  out = out.replace(HEX_SECRET_RE, (match) => {
    const norm = match.toLowerCase().replace(/^0x/, "");
    if (allow && (allow.has(norm) || allow.has(match.toLowerCase()))) return match;
    return "<redacted-hex>";
  });

  return opts.keepNewlines ? stripControlCharsKeepNewlines(out) : stripControlChars(out);
}

/**
 * Replace absolute local filesystem paths in `text` with neutral placeholders (`equiv-prove`, `<receipt>`, `<swap>`,
 * `<btc-dir>`, `<tmp>`, `<repo>`), so tool/verifier errors returned over HTTP never leak host paths.
 * Each entry is matched verbatim, as its resolved and realpath (macOS `/var` -> `/private/var`) forms, and with `\\` and
 * `/` separator variants. Longest paths are replaced first, so a file under a directory keeps its own label.
 * Entries that are not absolute, are a filesystem root, or are shorter than 4 characters are ignored.
 *
 * @param {unknown} text
 * @param {Array<{path: unknown, label: string}>} entries
 * @param {typeof fs} [fsMod]
 * @returns {string}
 */
function scrubLocalPaths(text, entries, fsMod = fs) {
  let out = typeof text === "string" ? text : String(text ?? "");
  if (!Array.isArray(entries) || entries.length === 0) return out;
  const pairs = new Map(); // variant -> label (first label wins)
  const add = (variant, label) => {
    if (typeof variant !== "string" || variant.length < 4 || variant.includes("\0")) return;
    if (!pairs.has(variant)) pairs.set(variant, label);
  };
  for (const e of entries) {
    if (!e || typeof e.path !== "string" || typeof e.label !== "string") continue;
    const raw = e.path;
    if (raw.length < 4 || raw.includes("\0")) continue;
    if (!path.isAbsolute(raw) && !path.win32.isAbsolute(raw)) continue;
    const trimmed = raw.replace(/[\\/]+$/, "");
    if (trimmed.length < 4) continue; // "/", "C:\\" and the like
    const forms = new Set([raw, trimmed]);
    try {
      forms.add(path.resolve(trimmed));
    } catch {
      /* ignore */
    }
    try {
      if (fsMod && typeof fsMod.realpathSync === "function") forms.add(fsMod.realpathSync(trimmed));
    } catch {
      /* the path may not exist (any more); the literal forms still apply */
    }
    for (const f of Array.from(forms)) {
      forms.add(f.replace(/\\/g, "/"));
      forms.add(f.replace(/\\/g, "\\\\")); // JSON-escaped backslashes
    }
    for (const f of forms) add(f, e.label);
  }
  const ordered = Array.from(pairs.keys()).sort((a, b) => b.length - a.length);
  for (const variant of ordered) {
    out = out.split(variant).join(pairs.get(variant));
  }
  return out;
}

/**
 * The path-scrub entries for one tool invocation: the trusted tool binaries, this run's swap/receipt/bundle files,
 * the swap folder, the OS temp folder and the repository root. Falsy values are skipped by {@link scrubLocalPaths}.
 */
function localPathScrubEntries(o = {}) {
  return [
    { path: o.equivProvePath, label: "equiv-prove" },
    { path: o.swapCliPath, label: "swap-cli" },
    { path: o.swapPath, label: "<swap>" },
    { path: o.tmpReceiptFile, label: "<receipt>" },
    { path: o.receiptPath, label: "<receipt>" },
    { path: o.tmpBundleFile, label: "<bundle>" },
    { path: o.btcDir, label: "<btc-dir>" },
    { path: o.tmpDir, label: "<tmp>" },
    { path: os.tmpdir(), label: "<tmp>" },
    { path: REPO_ROOT, label: "<repo>" },
  ];
}

// ------------------------------------------------------------------ Path Containment

function assertPlainDirectory(dirPath, label, fsMod = fs) {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    throw btcError(`${label} must be a valid directory path`, { status: 400 });
  }
  const resolved = path.resolve(dirPath);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch {
    throw btcError(`${label} does not exist or cannot be inspected`, { status: 404 });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw btcError(`${label} must be a non-symlink directory`, { status: 400 });
  }
  return fsMod.realpathSync(resolved);
}

function normalizeBtcSwapFilename(idOrFile) {
  if (typeof idOrFile !== "string" || idOrFile.length === 0) {
    throw btcError("Swap id/filename is required", { status: 400 });
  }
  if (idOrFile.includes("\0") || /[\x00-\x1f\x7f]/.test(idOrFile)) {
    throw btcError("Swap id/filename contains invalid control or null bytes", { status: 400 });
  }
  if (idOrFile.includes("/") || idOrFile.includes("\\") || idOrFile.includes("..")) {
    throw btcError("Swap id/filename must not contain path separators or '..'", { status: 400 });
  }

  let filename;
  if (idOrFile.endsWith(".btc.json")) {
    filename = idOrFile;
  } else if (idOrFile.toLowerCase().endsWith(".json")) {
    throw btcError("Swap filename must end with .btc.json", { status: 400 });
  } else {
    if (!SWAP_ID_STEM_RE.test(idOrFile)) {
      throw btcError("Swap id contains disallowed characters or length", { status: 400 });
    }
    filename = `${idOrFile}.btc.json`;
  }

  if (!SWAP_FILENAME_RE.test(filename) || path.basename(filename) !== filename) {
    throw btcError("Swap filename does not match allowed *.btc.json pattern", { status: 400 });
  }
  return filename;
}

/**
 * Validate and contain a `.btc.json` swap identifier or filename strictly inside `realpath(btcDir)`.
 * Refuses `..`, path separators, null bytes, non-`.btc.json` extensions, symlinks, and files > 1 MiB.
 *
 * @param {string} btcDir
 * @param {string} idOrFile
 * @param {{ mustExist?: boolean, fs?: object }} [opts]
 * @returns {string}
 */
function containBtcSwapPath(btcDir, idOrFile, opts = {}) {
  const fsMod = (opts && opts.fs) || fs;
  const realDir = assertPlainDirectory(btcDir, "btcDir", fsMod);
  const filename = normalizeBtcSwapFilename(idOrFile);

  const candidate = path.join(realDir, filename);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw btcError("Swap path escapes btcDir", { status: 400 });
  }

  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      if (opts.mustExist) {
        throw btcError(`Bitcoin swap file not found: ${filename}`, { status: 404 });
      }
      return candidate;
    }
    throw btcError(`Cannot inspect swap file: ${filename}`, { status: 400 });
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw btcError("Refusing symlink or non-regular file for Bitcoin swap", { status: 400 });
  }
  if (st.size > MAX_SWAP_FILE_BYTES) {
    throw btcError("Bitcoin swap file exceeds maximum allowed size (1 MiB)", { status: 400 });
  }
  const realTarget = fsMod.realpathSync(candidate);
  if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
    throw btcError("Resolved swap path escapes btcDir", { status: 400 });
  }
  return realTarget;
}

/**
 * Contain a sibling file (`<stem><suffix>`) strictly inside `realDir`, refusing symlinks.
 */
function containSiblingFile(realDir, stem, suffix, fsMod = fs) {
  if (typeof stem !== "string" || !SWAP_ID_STEM_RE.test(stem) || stem.includes("..")) {
    throw btcError("Invalid sibling file stem", { status: 400 });
  }
  const name = `${stem}${suffix}`;
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
    throw btcError("Invalid sibling filename", { status: 400 });
  }
  const candidate = path.join(realDir, name);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw btcError("Sibling path escapes btcDir", { status: 400 });
  }
  try {
    const st = fsMod.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw btcError(`Refusing symlink or non-regular file: ${name}`, { status: 400 });
    }
    const realTarget = fsMod.realpathSync(candidate);
    if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
      throw btcError("Resolved sibling path escapes btcDir", { status: 400 });
    }
    return realTarget;
  } catch (e) {
    if (e && e.code === "ENOENT") return candidate;
    throw e;
  }
}

function normalizeWifFilename(keyFileOrName) {
  if (typeof keyFileOrName !== "string" || keyFileOrName.length === 0) {
    throw btcError("key_file is required", { status: 400 });
  }
  if (keyFileOrName.includes("\0") || /[\x00-\x1f\x7f]/.test(keyFileOrName)) {
    throw btcError("key_file contains invalid control or null bytes", { status: 400 });
  }
  if (keyFileOrName.includes("/") || keyFileOrName.includes("\\") || keyFileOrName.includes("..")) {
    throw btcError("key_file must be a plain filename inside btcDir (no path separators or '..')", { status: 400 });
  }
  const filename = keyFileOrName.endsWith(".wif") ? keyFileOrName : `${keyFileOrName}.wif`;
  if (!WIF_FILENAME_RE.test(filename) || path.basename(filename) !== filename) {
    throw btcError("key_file does not match allowed *.wif filename pattern", { status: 400 });
  }
  return filename;
}

/**
 * Validate and contain a `.wif` Bitcoin signing key file strictly inside `realpath(btcDir)`.
 * Refuses path traversal, symlinks, non-regular files, oversize files, and group/other-accessible POSIX modes
 * (accepts owner-only modes such as `0600` and read-only `0400`, matching `btc/scripts/live.js`).
 *
 * @param {string} btcDir
 * @param {string} keyFileOrName
 * @param {{ mustExist?: boolean, fs?: object }} [opts]
 * @returns {string}
 */
function containWifKeyPath(btcDir, keyFileOrName, opts = {}) {
  const fsMod = (opts && opts.fs) || fs;
  const realDir = assertPlainDirectory(btcDir, "btcDir", fsMod);
  const filename = normalizeWifFilename(keyFileOrName);

  const candidate = path.join(realDir, filename);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw btcError("WIF key path escapes btcDir", { status: 400 });
  }

  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      if (opts.mustExist) {
        throw btcError(`Bitcoin WIF key file not found: ${filename}`, { status: 404 });
      }
      return candidate;
    }
    throw btcError(`Cannot inspect Bitcoin WIF key file: ${filename}`, { status: 400 });
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw btcError("Refusing symlink or non-regular WIF key file", { status: 400 });
  }
  if (st.size > MAX_WIF_FILE_BYTES) {
    throw btcError("WIF key file exceeds maximum allowed size", { status: 400 });
  }
  if (process.platform !== "win32" && typeof st.mode === "number" && (st.mode & 0o077) !== 0) {
    const perm = (st.mode & 0o777).toString(8).padStart(4, "0");
    throw btcError(`Refusing WIF key file with insecure permissions ${perm} (group/other accessible; must be mode 0600 or 0400)`, {
      status: 400,
      code: "INSECURE_KEY_PERMS",
    });
  }
  const realTarget = fsMod.realpathSync(candidate);
  if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
    throw btcError("Resolved WIF key path escapes btcDir", { status: 400 });
  }
  return realTarget;
}

function containReceiptFile(realDir, receiptFile, fsMod = fs) {
  if (typeof receiptFile !== "string" || receiptFile.length === 0) {
    throw btcError("receipt_file is required", { status: 400 });
  }
  if (
    receiptFile.includes("\0") ||
    /[\x00-\x1f\x7f]/.test(receiptFile) ||
    receiptFile.includes("/") ||
    receiptFile.includes("\\") ||
    receiptFile.includes("..")
  ) {
    throw btcError("receipt_file must be a plain filename inside btcDir", { status: 400 });
  }
  if (!RECEIPT_FILENAME_RE.test(receiptFile) || path.basename(receiptFile) !== receiptFile) {
    throw btcError("receipt_file must end with .bin, .receipt, or .json", { status: 400 });
  }
  const candidate = path.join(realDir, receiptFile);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw btcError("receipt_file escapes btcDir", { status: 400 });
  }
  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw btcError(`Equivalence receipt file not found: ${receiptFile}`, { status: 404 });
    }
    throw btcError(`Cannot inspect receipt file: ${receiptFile}`, { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw btcError("Refusing symlink or non-regular receipt file", { status: 400 });
  }
  if (st.size === 0 || st.size > MAX_RECEIPT_FILE_BYTES) {
    throw btcError("Receipt file is empty or exceeds maximum allowed size", { status: 400 });
  }
  const realTarget = fsMod.realpathSync(candidate);
  if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
    throw btcError("Resolved receipt path escapes btcDir", { status: 400 });
  }
  return realTarget;
}

// ------------------------------------------------------------------ Exact BigInt Decimals

function parseDecimalToUnits(str, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer in 0..18, got ${String(decimals)}`);
  }
  if (typeof str !== "string") {
    throw btcError("Amount must be a decimal string", { status: 400 });
  }
  const trimmed = str.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!DECIMAL_RE.test(trimmed)) {
    throw btcError("Amount must be a non-negative base-10 decimal string", { status: 400 });
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) {
    throw btcError(`Amount has too many fractional digits (max ${decimals})`, { status: 400 });
  }
  const scale = 10n ** BigInt(decimals);
  return BigInt(whole) * scale + BigInt(frac.padEnd(decimals, "0") || "0");
}

function formatUnits(units, decimals) {
  return btcInvitation.formatUnits(units, decimals);
}

// ------------------------------------------------------------------ Policy, Mainnet Gate & Explorer/RPC Validation

function isBtcMainnetLike(val) {
  const s = String(val || "").trim().toLowerCase();
  return s === "btc-mainnet" || s === "mainnet" || s === "bitcoin";
}

/**
 * Unconditional fail-closed Mainnet guard. Throws `409 MAINNET_DISABLED` while `BTC_MAINNET_ENABLED === false`.
 */
function assertBtcMainnetFailClosed(profileOrNetwork) {
  if (isBtcMainnetLike(profileOrNetwork) && !BTC_MAINNET_ENABLED) {
    throw btcError(
      "btc-mainnet is disabled (BTC_MAINNET_ENABLED = false): refusing fail-closed until equiv/zkvm is upgraded past GHSA-g6qg-9j8p-7j87 and live regtest/signet verification completes.",
      { status: 409, code: "MAINNET_DISABLED" }
    );
  }
}

function profileMeta(profile) {
  if (typeof profile !== "string" || !Object.prototype.hasOwnProperty.call(PROFILE_META, profile)) {
    throw btcError(`Invalid Bitcoin profile "${stripControlChars(profile)}": expected ${BTC_PROFILES.join(", ")}`, {
      status: 400,
    });
  }
  return PROFILE_META[profile];
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function normalizeMappedIpv4Host(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  const mHex = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(h);
  if (mHex) {
    const hi = parseInt(mHex[1], 16);
    const lo = parseInt(mHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  const mDot = /^\[::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\]$/.exec(h);
  if (mDot) return mDot[1];
  return h;
}

function explorerHostIdentity(rawUrl) {
  const u = new URL(rawUrl);
  const host = normalizeMappedIpv4Host(u.hostname);
  if (!isLoopbackHost(host)) {
    // Non-loopback deduplicated strictly by normalized host (stripping trailing DNS dots,
    // normalizing IPv4-mapped IPv6, ignoring port and path — matching rpcDistinctKey) so two
    // ports, paths, or host aliases on the same host cannot satisfy --require-dual.
    return host;
  }
  const normPath = u.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  const portPart = u.port ? `:${u.port}` : "";
  return `${u.protocol.toLowerCase()}//${host}${portPart}${normPath}`;
}

/**
 * Validate a Bitcoin Esplora base URL for `"signet"` or `"mainnet"` (`btc/src/esplora.js` parity).
 * Enforces:
 *   - http(s) URL, no embedded userinfo, no trailing-dot hostname, no query string, no fragment,
 *     no path traversal, no backslashes, no percent-encoded characters (`%`) in path
 *   - HTTPS required for non-loopback hosts
 *   - On `"signet"`: normalized path contains `/signet/` (or ends with `/signet`)
 *   - On `"mainnet"`: refuses testnet/signet/regtest/liquid/mutinynet path and hostname markers (`code: "NON_MAINNET_EXPLORER"`)
 */
function validateBtcExplorerUrl(raw, network = "signet", label = "BTC API URL") {
  const normNet = String(network || "signet").trim().toLowerCase().replace(/^btc-/, "");
  if (normNet !== "signet" && normNet !== "mainnet") {
    throw btcError(`Unsupported explorer network "${stripControlChars(network)}"`, { status: 400 });
  }
  if (typeof raw !== "string") {
    throw btcError(`${label} must be a string`, { status: 400 });
  }
  if (/[\x00-\x1f\x7f]/.test(raw) || raw.trim() !== raw || raw.length === 0) {
    throw btcError(`${label} must not be empty or contain whitespace/control characters`, { status: 400 });
  }
  if (/(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/i.test(raw) || raw.includes("\\")) {
    throw btcError(`${label} must not contain path traversal segments`, { status: 400 });
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw btcError(`${label} is not a valid URL`, { status: 400 });
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw btcError(`${label} must use https:// or loopback http://`, { status: 400 });
  }
  if (u.username || u.password) {
    throw btcError(`${label} must not embed username/password credentials`, { status: 400 });
  }
  if (u.hostname.endsWith(".")) {
    throw btcError(`${label} hostname must not have a trailing dot`, { status: 400 });
  }
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    throw btcError(`${label} must use https:// for non-loopback host ${u.host}`, { status: 400 });
  }
  if (u.search) {
    throw btcError(`${label} must not contain a query string`, { status: 400 });
  }
  if (u.hash) {
    throw btcError(`${label} must not contain a URL fragment`, { status: 400 });
  }
  if (u.pathname.includes("%") || raw.includes("\\")) {
    throw btcError(`${label} must not contain percent-encoded characters or backslashes in the path`, { status: 400 });
  }
  const normPath = u.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (normNet === "mainnet") {
    if (
      /\/(signet|testnet|testnet3|testnet4|regtest|liquid|liquidtestnet)(\/|$)/i.test(normPath) ||
      /(?:^|\.)(signet|testnet|testnet3|testnet4|regtest|liquid|liquidtestnet|mutinynet)(?:\.|$)/i.test(u.hostname)
    ) {
      throw btcError(
        `${label} appears to be a non-mainnet explorer endpoint (refusing signet/testnet/regtest/liquid/mutinynet endpoint on mainnet)`,
        { status: 400, code: "NON_MAINNET_EXPLORER" }
      );
    }
  } else {
    if (!/\/signet(\/|$)/.test(normPath)) {
      throw btcError(
        `${label} is not a Signet explorer endpoint (path must contain "/signet/"; mainnet explorers are refused)`,
        { status: 400, code: "NON_SIGNET_EXPLORER" }
      );
    }
  }
  u.pathname = normPath;
  return u.toString().replace(/\/+$/, "");
}

/**
 * Validate a Bitcoin Signet Esplora base URL matching `btc/src/esplora.js::assertSignetBase`.
 */
function validateSignetExplorerUrl(raw, label = "BTC API URL") {
  return validateBtcExplorerUrl(raw, "signet", label);
}

/**
 * Validate primary + optional fallback Bitcoin explorer URLs and `--require-dual`.
 * On `"mainnet"` (`profile: "btc-mainnet"` or `network: "mainnet"`), ALWAYS forces `requireDual: true`
 * and requires two distinct validated mainnet explorer hosts.
 */
function validateBtcExplorers({ apiUrl, apiFallbackUrl, requireDual = false, network, profile } = {}) {
  const netRaw =
    network !== undefined && network !== null && network !== ""
      ? String(network)
      : profile !== undefined && profile !== null && profile !== ""
        ? String(profile)
        : "signet";
  const normNet = netRaw.trim().toLowerCase().replace(/^btc-/, "");
  const isMainnet = normNet === "mainnet";
  const effectiveNet = isMainnet ? "mainnet" : "signet";
  const defaultPrimary = isMainnet ? MAINNET_PRIMARY_EXPLORER : DEFAULT_PRIMARY_EXPLORER;
  const defaultFallback = isMainnet ? MAINNET_FALLBACK_EXPLORER : DEFAULT_FALLBACK_EXPLORER;
  const effectiveRequireDual = isMainnet ? true : requireDual === true;

  const primaryRaw = apiUrl === undefined || apiUrl === null || apiUrl === "" ? defaultPrimary : apiUrl;
  const primary = validateBtcExplorerUrl(primaryRaw, effectiveNet, "api_url");

  let fallback = null;
  if (apiFallbackUrl === undefined) {
    fallback = validateBtcExplorerUrl(defaultFallback, effectiveNet, "api_fallback_url");
    // If caller supplied defaultFallback as their primary and omitted fallback, avoid self-collision.
    if (explorerHostIdentity(primary) === explorerHostIdentity(fallback)) {
      if (explorerHostIdentity(primary) !== explorerHostIdentity(defaultPrimary)) {
        fallback = defaultPrimary;
      } else {
        fallback = null;
      }
    }
  } else if (apiFallbackUrl !== null && apiFallbackUrl !== "") {
    fallback = validateBtcExplorerUrl(apiFallbackUrl, effectiveNet, "api_fallback_url");
    if (explorerHostIdentity(primary) === explorerHostIdentity(fallback)) {
      throw btcError(
        `api_url and api_fallback_url must use distinct explorer hosts (both resolve to ${redactOneUrl(primary)})`,
        { status: 400 }
      );
    }
  }

  if (effectiveRequireDual && !fallback) {
    throw btcError(
      isMainnet
        ? "btc-mainnet requires 2 distinct verified Mainnet explorer URLs (--require-dual cannot be disabled)"
        : "--require-dual requires 2 distinct verified Signet explorer URLs",
      { status: 400 }
    );
  }

  const urls = fallback ? [primary, fallback] : [primary];
  return {
    primary,
    fallback,
    urls,
    requireDual: effectiveRequireDual,
  };
}

function validateFeeRateOptions({ feeRate, maxFeeRate, network, profile } = {}) {
  const isMainnet =
    (typeof network === "string" && network.trim().toLowerCase().replace(/^btc-/, "") === "mainnet") ||
    (typeof profile === "string" && profile.trim().toLowerCase() === "btc-mainnet");
  let maxCap = isMainnet ? MAINNET_DEFAULT_MAX_FEE_RATE : DEFAULT_MAX_FEE_RATE;
  if (maxFeeRate !== undefined && maxFeeRate !== null && maxFeeRate !== "") {
    const s = String(maxFeeRate).trim();
    if (!POS_UINT_RE.test(s)) {
      throw btcError(`max_fee_rate must be an integer in [${MIN_FEE_RATE}, ${MAX_FEE_RATE}]`, { status: 400 });
    }
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < MIN_FEE_RATE || n > MAX_FEE_RATE) {
      throw btcError(`max_fee_rate must be in [${MIN_FEE_RATE}, ${MAX_FEE_RATE}] (got ${s})`, { status: 400 });
    }
    maxCap = n;
  }

  let chosenRate = null;
  if (feeRate !== undefined && feeRate !== null && feeRate !== "") {
    const s = String(feeRate).trim();
    if (!POS_UINT_RE.test(s)) {
      throw btcError(`fee_rate must be an integer in [${MIN_FEE_RATE}, ${maxCap}]`, { status: 400 });
    }
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < MIN_FEE_RATE || n > maxCap) {
      throw btcError(`fee_rate must be in [${MIN_FEE_RATE}, ${maxCap}] (got ${s})`, { status: 400 });
    }
    chosenRate = n;
  }

  return { feeRate: chosenRate, maxFeeRate: maxCap };
}

function rpcDistinctKey(rawUrl) {
  const u = new URL(rawUrl);
  const host = normalizeMappedIpv4Host(u.hostname);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (isLoopbackHost(host)) return `loopback:${port}`;
  return host;
}

function validateOneRpcUrl(raw, allowPlainHttp, opts = {}) {
  const mainnet = Boolean(opts && (opts.mainnet === true || isBtcMainnetLike(opts.profile)));
  if (mainnet && allowPlainHttp === true) {
    throw btcError("btc-mainnet forbids --allow-plain-http", { status: 400 });
  }
  const effectiveAllowPlain = mainnet ? false : allowPlainHttp === true;
  if (typeof raw !== "string") {
    throw btcError("RPC URL must be a string", { status: 400 });
  }
  if (/[\x00-\x1f\x7f]/.test(raw) || raw.trim() !== raw || raw.length === 0) {
    throw btcError("RPC URL must not be empty or contain whitespace/control bytes", { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw btcError("Invalid RPC URL", { status: 400 });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw btcError("RPC URL must use https:// or loopback http://", { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw btcError("RPC URL must not embed username/password credentials", { status: 400 });
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !effectiveAllowPlain) {
    throw btcError(`Plain HTTP to non-loopback host ${parsed.host} is refused; use https://`, { status: 400 });
  }
  return raw;
}

function isPrimaryRemoteNoid(urls) {
  return Array.isArray(urls) && urls.length > 0 && NR.isRemoteNoidUrl(urls[0]);
}

function isBtcSwapPreLock(swap) {
  if (!swap || typeof swap !== "object") return false;
  if (swap.role === "alice") return swap.phase === "created";
  return swap.phase === "created" || swap.phase === "noid_funded";
}

function assertBtcSwapWithinRemoteCaps(swap) {
  if (!swap || typeof swap !== "object") return;
  const meta = profileMeta(swap.profile);
  const netSpec = btcInvitation.BTC_NETWORK_SPECS[meta.network];
  if (!netSpec) {
    throw btcError("Refusing remote Parano1d execution: unknown Bitcoin network for remote cap check", {
      status: 400,
      code: "REMOTE_CAP_EXCEEDED",
    });
  }
  const noidStr = String(swap.amountMicronoid ?? "").trim();
  const satsStr = String(swap.sats ?? "").trim();
  if (!POS_UINT_RE.test(noidStr) || !POS_UINT_RE.test(satsStr)) {
    throw btcError("Refusing remote Parano1d execution: missing swap amounts for remote cap check", {
      status: 400,
      code: "REMOTE_CAP_EXCEEDED",
    });
  }
  const maxNoidRemote = NR.capped(netSpec.maxNoidMicro, "NOID", { decimals: 6 });
  if (maxNoidRemote === 0n || BigInt(noidStr) > maxNoidRemote) {
    const capLabel = NR.capTextFor("NOID") || "the remote cap";
    throw btcError(
      `Swap amount ${noidStr} micro-NOID exceeds the remote Parano1d mode cap (${capLabel}; max ${maxNoidRemote} micro-NOID)`,
      { status: 400, code: "REMOTE_CAP_EXCEEDED" }
    );
  }
  const maxBtcRemote = NR.capped(netSpec.maxLockSats, "BTC", { decimals: 8 });
  if (maxBtcRemote === 0n || BigInt(satsStr) > maxBtcRemote) {
    const capLabel = NR.capTextFor("BTC") || "the remote cap";
    throw btcError(
      `Swap amount ${satsStr} sats exceeds the remote Parano1d mode cap for BTC (${capLabel}; max ${maxBtcRemote} sats)`,
      { status: 400, code: "REMOTE_CAP_EXCEEDED" }
    );
  }
}

function validateRpcPair({ profile, rpc, rpc2, allowSingleNode = false, allowPlainHttp = false, label = "Parano1d", remoteNoid = false }) {
  const meta = profileMeta(profile);
  const mainnet = meta.profile === "btc-mainnet";
  if (mainnet && allowPlainHttp === true) {
    throw btcError("btc-mainnet forbids --allow-plain-http", { status: 400 });
  }
  if (allowSingleNode === true && !meta.allowSingleNodeOverride) {
    throw btcError(`${meta.profile} forbids single-node override (2 distinct ${label} RPC URLs required)`, {
      status: 400,
    });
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
    throw btcError(`At most 2 ${label} RPC URLs are supported`, { status: 400 });
  }
  const isRemoteNoid = label === "Parano1d" && (remoteNoid === true || isPrimaryRemoteNoid(urls));
  if (isRemoteNoid) {
    if (allowSingleNode === true) {
      throw btcError("Remote Parano1d mode forbids single-node override (2 distinct Parano1d RPC URLs required)", {
        status: 400,
      });
    }
    const prob = NR.pairProblem(urls[0], urls[1]);
    if (prob) {
      throw btcError(
        `Remote Parano1d mode requires 2 distinct Parano1d RPC URLs (public https://; ${prob.key}: ${prob.why})`,
        { status: 400 }
      );
    }
    return {
      urls,
      singleNode: false,
      remoteNoid: true,
      noidRpc2IsRemote: true,
    };
  }
  const secondaryRemoteNoid = label === "Parano1d" && urls.length === 2 && NR.isRemoteNoidUrl(urls[1]);
  if (secondaryRemoteNoid) {
    const secProb = NR.remoteUrlProblem(urls[1]);
    if (secProb) {
      throw btcError(`Second Parano1d RPC URL rejected: ${secProb}`, { status: 400 });
    }
  }
  if (urls.length === 2 && rpcDistinctKey(urls[0]) === rpcDistinctKey(urls[1])) {
    throw btcError(`${label} RPC endpoints must be distinct (got ${redactOneUrl(urls[0])})`, { status: 400 });
  }
  if (urls.length === 0) {
    throw btcError(`${label} RPC URL is required`, { status: 400 });
  }
  const singleNodeAllowed = allowSingleNode === true && meta.allowSingleNodeOverride;
  if (meta.requiresDualNode && urls.length < 2 && !singleNodeAllowed) {
    throw btcError(
      meta.allowSingleNodeOverride
        ? `${meta.profile} requires 2 distinct ${label} RPC URLs unless allow_single_node is explicitly enabled`
        : `${meta.profile} requires 2 distinct ${label} RPC URLs (single-node override is forbidden on mainnet)`,
      { status: 400 }
    );
  }
  return {
    urls,
    singleNode: urls.length < 2,
    remoteNoid: false,
    noidRpc2IsRemote: secondaryRemoteNoid,
  };
}

// ------------------------------------------------------------------ Typed Confirmations

function confirmNetworkLabel(swap) {
  const profile =
    (swap && typeof swap.profile === "string" && swap.profile) ||
    (swap && swap.public && typeof swap.public.profile === "string" && swap.public.profile) ||
    null;
  if (profile && Object.prototype.hasOwnProperty.call(PROFILE_META, profile)) {
    return PROFILE_META[profile].confirmLabel;
  }
  const net = String((swap && swap.network) || (swap && swap.public && swap.public.network) || "signet")
    .trim()
    .toLowerCase();
  if (net === "mainnet") return "MAINNET";
  if (net === "regtest") return "REGTEST";
  return "SIGNET";
}

function normalizeConfirmSwap(swap) {
  if (!swap || typeof swap !== "object") {
    throw btcError("Swap summary is required for confirmation check", { status: 400 });
  }
  const pub = swap.public && typeof swap.public === "object" ? swap.public : null;
  const sats =
    swap.sats !== undefined
      ? String(swap.sats)
      : pub && pub.sats !== undefined
        ? String(pub.sats)
        : null;
  const noidMicro =
    swap.amountMicronoid !== undefined
      ? String(swap.amountMicronoid)
      : pub && pub.amount_micronoid !== undefined
        ? String(pub.amount_micronoid)
        : null;
  if (!sats || !UINT_RE.test(sats)) {
    throw btcError("Swap BTC satoshi amount is invalid or missing", { status: 400 });
  }
  if (!noidMicro || !UINT_RE.test(noidMicro)) {
    throw btcError("Swap NOID amount micro-units are invalid or missing", { status: 400 });
  }
  return {
    sats,
    noidMicro,
    networkLabel: confirmNetworkLabel(swap),
  };
}

/**
 * Deterministic canonical confirmation text required before broadcasting (`send: true`).
 * Format:
 *   - BTC actions: `SEND <LOCK|CLAIM|REFUND> <BTC_AMOUNT> BTC ON <SIGNET|REGTEST|MAINNET>`
 *   - NOID actions: `SEND <CLAIM_NOID|REFUND_NOID> <NOID_AMOUNT> NOID ON <SIGNET|REGTEST|MAINNET>`
 *
 * @param {object} swap
 * @param {string} actionKind
 * @returns {string}
 */
function expectedConfirmText(swap, actionKind) {
  const kind = String(actionKind || "").trim().toLowerCase();
  if (!BTC_CONFIRM_KINDS.includes(kind)) {
    throw btcError(`Unknown Bitcoin action kind "${stripControlChars(actionKind)}"`, { status: 400 });
  }
  const norm = normalizeConfirmSwap(swap);
  if (kind === "claim_noid" || kind === "refund_noid") {
    const noidHuman = formatUnits(norm.noidMicro, 6);
    return `SEND ${kind.toUpperCase()} ${noidHuman} NOID ON ${norm.networkLabel}`;
  }
  const btcHuman = btcInvitation.formatSatsToBtc(norm.sats);
  return `SEND ${kind.toUpperCase()} ${btcHuman} BTC ON ${norm.networkLabel}`;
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

// ------------------------------------------------------------------ Public .btc.json Reader & Discovery

const PUBLIC_TXID_TAG_RE = /^(?:txid:|noid_[a-z_]+:)([0-9a-fA-F]{64})$/;

function sanitizePublicNoteOrEvent(val, forbiddenSecretHex = null) {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  const m = PUBLIC_TXID_TAG_RE.exec(trimmed);
  const forbidden =
    typeof forbiddenSecretHex === "string" && forbiddenSecretHex.length > 0
      ? forbiddenSecretHex.toLowerCase().replace(/^0x/, "")
      : null;
  if (m && m[1].toLowerCase() !== forbidden) {
    return scrubUrlCreds(val, { allowHex: new Set([m[1].toLowerCase()]) });
  }
  return scrubUrlCreds(val);
}

function sanitizePendingIntent(raw, forbiddenSecretHex = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    kind: typeof raw.kind === "string" ? stripControlChars(raw.kind) : null,
    createdAt: Number.isSafeInteger(raw.created_at) ? raw.created_at : null,
    note: typeof raw.note === "string" ? sanitizePublicNoteOrEvent(raw.note, forbiddenSecretHex) : null,
  };
}

function sanitizeHistory(raw, forbiddenSecretHex = null) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-100).map((entry) => {
    if (!entry || typeof entry !== "object") return null;
    return {
      at: Number.isSafeInteger(entry.at) ? entry.at : null,
      event: typeof entry.event === "string" ? sanitizePublicNoteOrEvent(entry.event, forbiddenSecretHex) : null,
      from: typeof entry.from === "string" ? stripControlChars(entry.from) : null,
      to: typeof entry.to === "string" ? stripControlChars(entry.to) : null,
    };
  }).filter(Boolean);
}

function buildEquivStatus(raw, profile) {
  // Support canonical BtcSwapFile fields (`equiv_verified`, `equiv_receipt_sha256`, `equiv_image_id`)
  // as well as optional nested `equiv_attestation` if present.
  const att = raw.equiv_attestation && typeof raw.equiv_attestation === "object" ? raw.equiv_attestation : null;
  const verified = raw.equiv_verified === true || (att ? att.verified === true : false);
  const rawReceiptSha =
    typeof raw.equiv_receipt_sha256 === "string"
      ? raw.equiv_receipt_sha256
      : att && typeof att.receipt_sha256 === "string"
        ? att.receipt_sha256
        : null;
  const rawImageId =
    typeof raw.equiv_image_id === "string"
      ? raw.equiv_image_id
      : att && typeof att.image_id === "string"
        ? att.image_id
        : null;
  const receiptSha256 = rawReceiptSha && /^[0-9a-f]{64}$/i.test(rawReceiptSha) ? rawReceiptSha.toLowerCase() : null;
  const imageId = rawImageId && /^[0-9a-f]{64}$/i.test(rawImageId) ? rawImageId.toLowerCase() : null;
  const imageIdMatchesPinned = imageId !== null && imageId === EQUIV_IMAGE_ID_HEX;
  const skippedRegtestOnly = verified && profile === "btc-regtest" && receiptSha256 === null;
  const verifiedWithPinnedImage = verified && receiptSha256 !== null && imageIdMatchesPinned;
  const validForProfile = profile === "btc-regtest" ? verified : verifiedWithPinnedImage;

  return {
    verified,
    validForProfile,
    receiptSha256,
    imageId,
    pinnedImageId: EQUIV_IMAGE_ID_HEX,
    imageIdMatchesPinned,
    skippedRegtestOnly,
    requiredBeforeLock: profile !== "btc-regtest",
  };
}

function buildFundNoidInfo(pub, noidAmount, maxFeeNoid) {
  const contractRoot = stripControlChars(pub.contract_root);
  const amountMicronoid = String(pub.amount_micronoid);
  const maxFeeMicronoid = String(pub.max_fee_micronoid);
  return {
    contractRoot,
    contract_root: contractRoot,
    amountMicronoid,
    amount_micronoid: amountMicronoid,
    amountNoid: noidAmount,
    maxFeeMicronoid,
    maxFeeNoid,
    lockByHeight: pub.lock_by_height,
    lock_by_height: pub.lock_by_height,
    deadlineHeight: pub.deadline_height,
    deadline_height: pub.deadline_height,
    instruction: `Fund Parano1d contract ${contractRoot} with exact amount ${noidAmount} NOID (${amountMicronoid} micro-NOID) before lock-by height ${pub.lock_by_height}.`,
  };
}

/**
 * Sanitize optional top-level `last_verdict` persisted by `swap-cli btc tick --write`.
 * Never exposes secrets; computes freshness against `nowSec`.
 */
function sanitizeLastVerdict(rawVerdict, nowSec = Math.floor(Date.now() / 1000), revealedSecretHex = null) {
  if (!rawVerdict || typeof rawVerdict !== "object" || Array.isArray(rawVerdict)) return null;
  const scrub = (text) => {
    const cleaned = stripControlChars(String(text || "")).trim();
    if (!cleaned) return "";
    const extra = revealedSecretHex ? [String(revealedSecretHex)] : [];
    return scrubUrlCreds(cleaned, { secrets: extra }).slice(0, 500);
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
  const btcTip =
    Number.isSafeInteger(rawVerdict.btc_tip) && rawVerdict.btc_tip >= 0 ? rawVerdict.btc_tip : null;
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
    ageSecs <= BTC_VERDICT_MAX_AGE_SECS &&
    checkedAt <= nowSec + VERDICT_MAX_FUTURE_SKEW_SECS;

  return {
    action,
    reason,
    blockers,
    noidTip,
    btcTip,
    checkedAt,
    ageSecs,
    fresh,
  };
}

/**
 * Fail-closed lock safety verdict gate (`P0-2`, Claude `03:C-2`, `03:M-1`, `AG B-H3`).
 * Requires a fresh engine verdict with exact `expectedAction` (`"lock_btc"`) and zero blockers.
 */
function evaluateLockVerdict(lastVerdict, expectedAction = "lock_btc", opts = {}) {
  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);
  const maxAgeSecs = Number.isFinite(opts.maxAgeSecs) ? opts.maxAgeSecs : BTC_VERDICT_MAX_AGE_SECS;
  if (!lastVerdict || typeof lastVerdict !== "object") {
    return {
      ok: false,
      code: "VERDICT_MISSING",
      reason: "Safety verdict missing — run a fresh Tick (--write) before locking BTC.",
      blockers: [],
    };
  }
  const blockers = Array.isArray(lastVerdict.blockers) ? lastVerdict.blockers : [];
  if (lastVerdict.checkedAt === null || !Number.isFinite(lastVerdict.checkedAt)) {
    return {
      ok: false,
      code: "VERDICT_INVALID_TIME",
      reason: "Safety verdict is missing a valid checked_at timestamp — run a fresh Tick (--write).",
      blockers,
    };
  }
  if (lastVerdict.checkedAt > nowSec + VERDICT_MAX_FUTURE_SKEW_SECS) {
    return {
      ok: false,
      code: "VERDICT_INVALID_TIME",
      reason: "Safety verdict timestamp is in the future — check your system clock and run a fresh Tick (--write).",
      blockers,
    };
  }
  const ageSecs = nowSec - lastVerdict.checkedAt;
  if (ageSecs > maxAgeSecs) {
    return {
      ok: false,
      code: "VERDICT_STALE",
      reason: `Safety verdict is stale (${ageSecs}s old, max ${maxAgeSecs}s) — run a fresh Tick (--write) before locking BTC.`,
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
      reason: `Refusing BTC lock: ${detail}`,
      blockers,
      action: lastVerdict.action || null,
    };
  }
  return { ok: true, code: "OK", reason: null, blockers: [], ageSecs };
}

function deriveNextAction(summary, opts = {}) {
  const {
    role,
    phase,
    noidFundedFinal,
    equivStatus,
    pendingIntent,
    hasRevealedSecret,
    fundNoid,
    btcAmount,
    noidAmount,
  } = summary;

  if (BTC_TERMINAL_PHASES.has(phase)) {
    return { kind: "done", label: `Swap ${phase}`, detail: `Swap is in terminal phase "${phase}".` };
  }

  if (role === "alice") {
    if (phase === "created") {
      return {
        kind: "fund_noid",
        label: `Fund ${noidAmount} NOID`,
        detail: fundNoid.instruction,
        fundNoid,
      };
    }
    if (phase === "noid_funded") {
      return {
        kind: "wait",
        label: noidFundedFinal ? "Waiting for Bob's BTC lock" : "Waiting for 18-block NOID finality",
        detail: noidFundedFinal
          ? "NOID funding is final; Bob must lock BTC to the P2WSH HTLC before lock-by height."
          : "NOID funding observed; waiting for 18-block finality before Bob locks BTC.",
      };
    }
    if (phase === "btc_locked") {
      return {
        kind: "claim",
        label: `Reveal secret & claim ${btcAmount} BTC`,
        detail:
          pendingIntent && pendingIntent.kind === "reveal_btc"
            ? `Reveal intent recorded; run claim dry-run or send for ${btcAmount} BTC.`
            : `Verify >= min confirmations on Bitcoin, dry-run claim for ${btcAmount} BTC, then send (records reveal_btc pending_intent before broadcast).`,
        requiresSendConfirm: true,
      };
    }
    if (phase === "btc_claimed") {
      return {
        kind: "wait",
        label: "BTC claimed; awaiting NOID close",
        detail:
          "Secret revealed on Bitcoin. Bob can claim NOID before deadline, or Alice can recover NOID after deadline.",
      };
    }
  } else {
    if (phase === "created") {
      return equivStatus.validForProfile
        ? {
            kind: "wait",
            label: "Waiting for Alice's NOID funding",
            detail: "Equivalence proof verified. Run Tick once Alice funds the Parano1d HTLC.",
          }
        : {
            kind: "verify_equiv",
            label: "Verify equivalence proof",
            detail: "Run swap-cli btc verify-equiv with Alice's RISC Zero receipt before locking BTC.",
          };
    }
    if (phase === "noid_funded") {
      if (!equivStatus.validForProfile) {
        return {
          kind: "verify_equiv",
          label: "Verify equivalence proof",
          detail: "Equivalence proof verification (pinned EQUIV_IMAGE_ID) is required before locking BTC.",
        };
      }
      if (!noidFundedFinal) {
        return {
          kind: "wait",
          label: "Waiting for 18-block NOID finality",
          detail: "NOID funding observed; wait for 18 blocks before locking BTC.",
        };
      }
      const lv =
        summary.lockVerdict ||
        evaluateLockVerdict(summary.lastVerdict, "lock_btc", {
          nowSec: Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000),
          maxAgeSecs: BTC_VERDICT_MAX_AGE_SECS,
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
        label: `Lock ${btcAmount} BTC`,
        detail:
          pendingIntent && pendingIntent.kind === "lock_btc"
            ? `Lock intent recorded; run lock dry-run or send for ${btcAmount} BTC.`
            : `Dry-run lock for ${btcAmount} BTC, then send (records lock_btc pending_intent before broadcast).`,
        requiresSendConfirm: true,
      };
    }
    if (phase === "btc_locked") {
      return {
        kind: "wait",
        label: "BTC locked; awaiting Alice reveal",
        detail: "Wait for Alice to reveal her secret on Bitcoin, or refund BTC once tip >= CLTV locktime.",
      };
    }
    if (phase === "btc_claimed") {
      return hasRevealedSecret
        ? {
            kind: "claim_noid",
            label: `Claim ${noidAmount} NOID`,
            detail: `Secret learned from Bitcoin; run claim_noid dry-run then submit to claim ${noidAmount} NOID.`,
            requiresSendConfirm: true,
          }
        : {
            kind: "tick",
            label: "Run Tick to extract revealed secret",
            detail: "Bitcoin claim observed; run Tick with --write to verify and record revealed secret.",
          };
    }
  }

  return { kind: "wait", label: `Phase: ${phase}`, detail: "Run Tick to refresh swap state." };
}

/**
 * Parse a `.btc.json` swap file and return a strictly allowlisted, sanitized public summary.
 * NEVER exposes `sealed_secret`, `sealed_btc_key`, `revealed_secret_hex`, `contract_opening_hex`,
 * `opening_hex`, `wallet.secret`, WIFs, or preimages.
 *
 * @param {string} filePath
 * @param {{ fs?: object }} [opts]
 * @returns {object}
 */
function readBtcSwapPublic(filePath, opts = {}) {
  const fsMod = (opts && opts.fs) || fs;
  if (typeof filePath !== "string" || filePath.trim() === "" || filePath.includes("\0")) {
    throw btcError("Invalid swap file path", { status: 400 });
  }
  const resolved = path.resolve(filePath);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw btcError(`Swap file not found: ${path.basename(resolved)}`, { status: 404 });
    }
    throw btcError(`Unable to inspect swap file: ${path.basename(resolved)}`, { status: 400 });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw btcError("Refusing symlink or non-regular swap file", { status: 400 });
  }
  if (st.size > MAX_SWAP_FILE_BYTES) {
    throw btcError("Swap file exceeds maximum allowed size (1 MiB)", { status: 400 });
  }

  let text;
  if (typeof fsMod.openSync === "function" && typeof fsMod.fstatSync === "function") {
    let fd = null;
    try {
      fd = fsMod.openSync(resolved, "r");
      const fst = fsMod.fstatSync(fd);
      if (!fst.isFile()) {
        throw btcError("Refusing symlink or non-regular swap file", { status: 400 });
      }
      if (fst.size > MAX_SWAP_FILE_BYTES) {
        throw btcError("Swap file exceeds maximum allowed size (1 MiB)", { status: 400 });
      }
      text = fsMod.readFileSync(fd, "utf8");
    } catch (e) {
      if (e && Number.isInteger(e.status)) throw e;
      if (e && e.code === "ENOENT") {
        throw btcError(`Swap file not found: ${path.basename(resolved)}`, { status: 404 });
      }
      throw btcError(`Unable to read swap file: ${path.basename(resolved)}`, { status: 400 });
    } finally {
      if (fd !== null) {
        try {
          fsMod.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  } else {
    try {
      text = fsMod.readFileSync(resolved, "utf8");
    } catch (e) {
      if (e && e.code === "ENOENT") {
        throw btcError(`Swap file not found: ${path.basename(resolved)}`, { status: 404 });
      }
      throw btcError(`Unable to read swap file: ${path.basename(resolved)}`, { status: 400 });
    }
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw btcError(`Invalid JSON in swap file ${path.basename(resolved)}`, { status: 400 });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw btcError("Swap file root must be a JSON object", { status: 400 });
  }
  if (raw.version !== 1 || raw.chain !== "btc") {
    throw btcError("Not a v1 Bitcoin swap file", { status: 400 });
  }
  if (raw.role !== "alice" && raw.role !== "bob") {
    throw btcError("Invalid swap role", { status: 400 });
  }
  if (typeof raw.phase !== "string" || !BTC_PHASE_SET.has(raw.phase)) {
    throw btcError("Invalid swap phase", { status: 400 });
  }
  const pub = raw.public;
  if (!pub || typeof pub !== "object" || Array.isArray(pub)) {
    throw btcError("Swap file missing public object", { status: 400 });
  }

  const btcSub = pub.btc && typeof pub.btc === "object" && !Array.isArray(pub.btc) ? pub.btc : pub;
  const meta = profileMeta(btcSub.profile);
  const fileNetwork = typeof btcSub.network === "string" ? btcSub.network.trim().toLowerCase() : "";
  if (fileNetwork !== meta.network) {
    throw btcError(`Swap file network "${stripControlChars(fileNetwork)}" disagrees with profile "${meta.profile}"`, {
      status: 400,
    });
  }

  const satsStr = String(btcSub.sats);
  const noidMicro = String(pub.amount_micronoid);
  const maxFeeMicro = String(pub.max_fee_micronoid);
  if (!UINT_RE.test(satsStr) || !UINT_RE.test(noidMicro) || !UINT_RE.test(maxFeeMicro)) {
    throw btcError("Swap file has invalid integer amount fields", { status: 400 });
  }

  const file = path.basename(resolved);
  const id = file.endsWith(".btc.json") ? file.slice(0, -".btc.json".length) : file;
  const btcAmount = btcInvitation.formatSatsToBtc(satsStr);
  const noidAmount = formatUnits(noidMicro, 6);
  const maxFeeNoid = formatUnits(maxFeeMicro, 6);
  const fundNoid = buildFundNoidInfo(pub, noidAmount, maxFeeNoid);
  const equivStatus = buildEquivStatus(raw, meta.profile);

  const observedFundingTxid =
    typeof raw.observed_funding_txid === "string" && /^[0-9a-f]{64}$/i.test(raw.observed_funding_txid)
      ? raw.observed_funding_txid.toLowerCase()
      : null;
  const observedFundingVout =
    Number.isSafeInteger(raw.observed_funding_vout) && raw.observed_funding_vout >= 0
      ? raw.observed_funding_vout
      : null;
  const observedOutpoint =
    observedFundingTxid !== null && observedFundingVout !== null
      ? `${observedFundingTxid}:${observedFundingVout}`
      : null;

  const p2wshAddress = stripControlChars(btcSub.p2wsh_address);
  if (!qr.isAllowedQrAddress(p2wshAddress, "btc")) {
    throw btcError("Swap file has invalid Bitcoin p2wsh_address", { status: 400 });
  }
  const contractRoot = stripControlChars(pub.contract_root);
  if (!qr.isAllowedQrAddress(contractRoot, "noid")) {
    throw btcError("Swap file has invalid Parano1d contract_root address", { status: 400 });
  }
  const walletAddress =
    raw.wallet && typeof raw.wallet === "object" && typeof raw.wallet.address === "string"
      ? stripControlChars(raw.wallet.address)
      : null;
  if (walletAddress !== null && !qr.isAllowedQrAddress(walletAddress, "noid")) {
    throw btcError("Swap file has invalid Parano1d wallet address", { status: 400 });
  }

  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);
  const lastVerdict = sanitizeLastVerdict(raw.last_verdict, nowSec, raw.revealed_secret_hex);
  const lockVerdict = evaluateLockVerdict(lastVerdict, "lock_btc", {
    nowSec,
    maxAgeSecs: BTC_VERDICT_MAX_AGE_SECS,
  });

  const summary = {
    id: stripControlChars(id),
    file: stripControlChars(file),
    version: 1,
    chain: "btc",
    role: raw.role,
    phase: raw.phase,
    isTerminal: BTC_TERMINAL_PHASES.has(raw.phase),
    createdAt: Number.isSafeInteger(raw.created_at) ? raw.created_at : null,
    profile: meta.profile,
    network: meta.network,
    variant: typeof pub.variant === "string" ? stripControlChars(pub.variant) : "raw",
    contractVersion: pub.contract_version,
    sats: satsStr,
    btcAmount,
    locktime: Number.isSafeInteger(btcSub.locktime) ? btcSub.locktime : null,
    aliceBtcPubkey: stripControlChars(btcSub.alice_btc_pubkey),
    bobBtcPubkey: stripControlChars(btcSub.bob_btc_pubkey),
    p2wshAddress,
    redeemScriptHex: stripControlChars(btcSub.redeem_script_hex),
    amountMicronoid: noidMicro,
    noidAmount,
    maxFeeMicronoid: maxFeeMicro,
    maxFeeNoid,
    impliedNoidPerBtc: btcInvitation.impliedNoidPerBtc(noidMicro, satsStr),
    contractRoot,
    noidClaimAuthority: stripControlChars(pub.noid_claim_authority),
    hashlock: stripControlChars(pub.hashlock),
    aliceNoid: stripControlChars(pub.alice_noid),
    bobNoid: stripControlChars(pub.bob_noid),
    hCreate: Number.isSafeInteger(pub.h_create) ? pub.h_create : null,
    deadlineHeight: Number.isSafeInteger(pub.deadline_height) ? pub.deadline_height : null,
    lockByHeight: Number.isSafeInteger(pub.lock_by_height) ? pub.lock_by_height : null,
    observedFundingTxid,
    observedFundingVout,
    observedOutpoint,
    pendingIntent: sanitizePendingIntent(raw.pending_intent, raw.revealed_secret_hex),
    noidFundedAtHeight: Number.isSafeInteger(raw.noid_funded_at_height) ? raw.noid_funded_at_height : null,
    noidFundedSlot: Number.isSafeInteger(raw.noid_funded_slot) ? raw.noid_funded_slot : null,
    noidFundedCreationId: Number.isSafeInteger(raw.noid_funded_creation_id) ? raw.noid_funded_creation_id : null,
    noidFundedFinal: raw.noid_funded_final === true,
    lastVerdict,
    lockVerdict,
    submittedNoidTxid:
      typeof raw.submitted_noid_txid === "string" && /^[0-9a-f]{64}$/i.test(raw.submitted_noid_txid)
        ? raw.submitted_noid_txid.toLowerCase()
        : null,
    noidClosedAtHeight: Number.isSafeInteger(raw.noid_closed_at_height) ? raw.noid_closed_at_height : null,
    equivStatus,
    equivVerified: equivStatus.verified,
    hasSealedSecret: Boolean(raw.sealed_secret),
    hasSealedBtcKey: Boolean(raw.sealed_btc_key),
    hasRevealedSecret: typeof raw.revealed_secret_hex === "string" && raw.revealed_secret_hex.length > 0,
    hasSealedWallet: Boolean(raw.wallet && typeof raw.wallet === "object"),
    walletAddress,
    walletPayout:
      raw.wallet && typeof raw.wallet === "object" && typeof raw.wallet.payout === "string"
        ? stripControlChars(raw.wallet.payout)
        : null,
    mainnetBlocked: meta.profile === "btc-mainnet" && !BTC_MAINNET_ENABLED,
    fundNoid,
    history: sanitizeHistory(raw.history, raw.revealed_secret_hex),
  };

  summary.nextAction = deriveNextAction(summary, { nowSec });
  summary.expectedConfirms = {
    lock: expectedConfirmText(summary, "lock"),
    claim: expectedConfirmText(summary, "claim"),
    refund: expectedConfirmText(summary, "refund"),
    claim_noid: expectedConfirmText(summary, "claim_noid"),
    refund_noid: expectedConfirmText(summary, "refund_noid"),
  };

  const redacted = secrets.redactDeep(summary);
  if (secrets.hasSecretField(redacted)) {
    throw btcError("Internal guard: secret field detected in public swap projection", { status: 500 });
  }
  return redacted;
}

/**
 * Scan `btcDir` (non-recursive, skipping symlinks) for `*.btc.json` swap files.
 * @param {string} btcDir
 * @param {{ fs?: object }} [config]
 * @returns {{ swaps: object[], count: number, dir: string }}
 */
function listBtcSwaps(btcDir, config = {}) {
  const fsMod = (config && config.fs) || fs;
  const realDir = assertPlainDirectory(btcDir, "btcDir", fsMod);
  const entries = fsMod.readdirSync(realDir).sort();
  const swaps = [];
  for (const name of entries) {
    if (!SWAP_FILENAME_RE.test(name) || name.includes("..")) continue;
    let contained;
    try {
      contained = containBtcSwapPath(realDir, name, { mustExist: true, fs: fsMod });
    } catch {
      continue;
    }
    try {
      swaps.push(readBtcSwapPublic(contained, { fs: fsMod }));
    } catch (e) {
      swaps.push({
        id: name.slice(0, -".btc.json".length),
        file: name,
        error: scrubUrlCreds((e && e.message) || "Unreadable swap file"),
      });
    }
  }
  swaps.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
  return { swaps, count: swaps.length, dir: realDir };
}

// ------------------------------------------------------------------ Invitation Helpers

function parseBtcInvitationInput(code) {
  const res = btcInvitation.parseBtcInvite(code);
  if (!res.ok) {
    return {
      ok: false,
      code: res.code,
      why: stripControlChars(res.why),
      mainnetBlocked: res.code === "MAINNET_DISABLED",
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
    mainnetBlocked: f.network === "mainnet" && !BTC_MAINNET_ENABLED,
  };
}

function resolveProfileAndNetwork(params) {
  let network = params.network;
  if (params.profile !== undefined) {
    assertBtcMainnetFailClosed(params.profile);
    const mapped = profileMeta(params.profile).network;
    if (network !== undefined) {
      assertBtcMainnetFailClosed(network);
      if (network !== mapped) {
        throw btcError(`profile "${params.profile}" disagrees with network "${network}"`, { status: 400 });
      }
    }
    network = mapped;
  }
  assertBtcMainnetFailClosed(network);
  if (!network || !Object.prototype.hasOwnProperty.call(btcInvitation.BTC_NETWORK_SPECS, network)) {
    throw btcError("Invalid or missing profile/network (expected btc-mainnet, btc-signet, or btc-regtest)", { status: 400 });
  }
  return {
    network,
    profile: btcInvitation.BTC_NETWORK_SPECS[network].profile,
  };
}

function resolveUnitString({ units, decimal, decimals, label }) {
  let fromUnits = null;
  if (units !== undefined && units !== null && units !== "") {
    const s = typeof units === "bigint" ? units.toString() : String(units).trim();
    if (!POS_UINT_RE.test(s)) {
      throw btcError(`${label} must be a positive base-10 integer string`, { status: 400 });
    }
    fromUnits = BigInt(s);
  }
  let fromDec = null;
  if (decimal !== undefined && decimal !== null && decimal !== "") {
    fromDec = parseDecimalToUnits(String(decimal), decimals);
    if (fromDec <= 0n) {
      throw btcError(`${label} must be strictly greater than zero`, { status: 400 });
    }
  }
  if (fromUnits !== null && fromDec !== null && fromUnits !== fromDec) {
    throw btcError(`${label} raw units disagree with decimal amount`, { status: 400 });
  }
  const resolved = fromUnits !== null ? fromUnits : fromDec;
  if (resolved === null) {
    throw btcError(`Missing ${label}`, { status: 400 });
  }
  return resolved.toString();
}

/**
 * Build and encode a canonical `no1dinv1:` v4 Bitcoin invitation.
 * Supports `btc-mainnet`, `btc-signet`, and `btc-regtest` (fails closed with `409 MAINNET_DISABLED` if `BTC_MAINNET_ENABLED` is disabled).
 */
function buildAndEncodeBtcInvitation(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw btcError("Invitation parameters must be a plain object", { status: 400 });
  }
  const { network } = resolveProfileAndNetwork(params);
  assertBtcMainnetFailClosed(network);

  const noidMicronoid = resolveUnitString({
    units: params.noid_micronoid ?? params.noidMicronoid,
    decimal: params.noid_amount ?? params.noidAmount,
    decimals: 6,
    label: "noid_micronoid",
  });
  const btcSats = resolveUnitString({
    units: params.btc_sats ?? params.btcSats ?? params.sats,
    decimal: params.btc_amount ?? params.btcAmount,
    decimals: 8,
    label: "btc_sats",
  });

  const rawPubkey = params.bob_btc_pubkey !== undefined ? params.bob_btc_pubkey : params.bobBtcPubkey;
  const candidate = {
    network,
    contract_version:
      params.contract_version !== undefined
        ? params.contract_version
        : params.contractVersion !== undefined
          ? params.contractVersion
          : 1,
    noid_micronoid: noidMicronoid,
    btc_sats: btcSats,
    bob_noid: params.bob_noid !== undefined ? params.bob_noid : params.bobNoid,
    bob_btc_pubkey: typeof rawPubkey === "string" ? rawPubkey.trim().toLowerCase() : rawPubkey,
  };

  let invite;
  let canonicalCode;
  try {
    invite = btcInvitation.buildBtcInvitation(candidate);
    canonicalCode = btcInvitation.encodeBtcInvite(invite);
  } catch (e) {
    const code = e && typeof e.code === "string" ? e.code : "INVALID_INVITATION";
    throw btcError((e && e.message) || "Invalid Bitcoin invitation parameters", {
      status: code === "MAINNET_DISABLED" ? 409 : 422,
      code,
    });
  }

  const parsed = parseBtcInvitationInput(canonicalCode);
  return {
    ok: true,
    invite,
    code: canonicalCode,
    canonicalCode,
    canonicalJson: parsed.canonicalJson,
    fields: parsed.fields,
    profile: parsed.profile,
    network: parsed.network,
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

function resolveDefaultEquivProve(fsMod = fs) {
  if (process.env.NO1D_DEV_EQUIV_PROVE) return process.env.NO1D_DEV_EQUIV_PROVE;
  const exe = process.platform === "win32" ? "equiv-prove.exe" : "equiv-prove";
  // The Cargo workspace for the prover is `equiv/zkvm` (host crate `equiv-prove`), so its target dir is `equiv/zkvm/target`.
  const rel = path.join(REPO_ROOT, "equiv", "zkvm", "target", "release", exe);
  if (fsMod.existsSync(rel)) return rel;
  const dbg = path.join(REPO_ROOT, "equiv", "zkvm", "target", "debug", exe);
  if (fsMod.existsSync(dbg)) return dbg;
  return rel;
}

function resolveToolPaths(deps = {}) {
  const fsMod = deps.fs || fs;
  return {
    nodePath: deps.nodePath || process.execPath,
    liveJsPath: deps.liveJsPath || path.join(REPO_ROOT, "btc", "scripts", "live.js"),
    swapCliPath: deps.swapCliPath || resolveDefaultSwapCli(fsMod),
    equivProvePath: deps.equivProvePath || resolveDefaultEquivProve(fsMod),
    curlPath: deps.curlPath || (process.platform === "win32" ? null : "/usr/bin/curl"),
  };
}

function assertCleanArgv(args) {
  for (const a of args) {
    if (typeof a !== "string" || a.includes("\0")) {
      throw btcError("Invalid CLI argument", { status: 400 });
    }
  }
  return args;
}

function buildChildEnv(toolKind, opts = {}) {
  if (toolKind === "liveJs" && opts.passphrase !== undefined) {
    throw new Error("Internal invariant: btc/scripts/live.js must NEVER receive SWAP_PASSPHRASE");
  }
  const parent = opts.parentEnv || process.env;
  const env = {};
  for (const k of SAFE_ENV_KEYS) {
    if (typeof parent[k] === "string" && parent[k].length > 0) env[k] = parent[k];
  }
  if (typeof opts.noidSwapHome === "string" && opts.noidSwapHome.length > 0) {
    env.NOID_SWAP_HOME = opts.noidSwapHome;
  }
  if (toolKind === "liveJs") {
    if (process.versions.electron || opts.electronRunAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    if (typeof opts.btcApiUrl === "string" && opts.btcApiUrl.length > 0) {
      env.BTC_API_URL = opts.btcApiUrl;
    }
    if (opts.btcApiFallbackUrl !== undefined) {
      env.BTC_API_FALLBACK_URL = opts.btcApiFallbackUrl === null ? "" : String(opts.btcApiFallbackUrl);
    }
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
    throw btcError(
      "Server passphrase store is locked or unavailable (< 12 chars). Unlock the vault or set SWAP_PASSPHRASE on the server process before sealing or claiming Bitcoin swaps.",
      { status: 409, code: "PASSPHRASE_UNAVAILABLE" }
    );
  }
  return pass;
}

function runSpawnCaptured(
  bin,
  args,
  { env, cwd, stdinBuf, timeoutMs = 120_000, killGraceMs, spawnFn = childProcess.spawn }
) {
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

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              /* ignore */
            }
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                /* ignore */
              }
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
    if (child.stdout)
      child.stdout.once("close", () => {
        streamsOpen--;
        maybeFinish();
      });
    if (child.stderr)
      child.stderr.once("close", () => {
        streamsOpen--;
        maybeFinish();
      });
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
          resolve({
            code: 0,
            signal: null,
            error: null,
            timedOut: false,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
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
  const env =
    opts.env ||
    buildChildEnv(toolKind, {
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

function parseJsonToolOutput(res, label, rawScrubOpts = {}) {
  // Tool output is returned in HTTP error details: always strip the OS temp folder and the repository root, plus
  // whatever local paths (`scrubOpts.paths`) the caller knows about for this run.
  const scrubOpts = {
    ...(rawScrubOpts || {}),
    paths: [
      ...((rawScrubOpts && Array.isArray(rawScrubOpts.paths) && rawScrubOpts.paths) || []),
      ...localPathScrubEntries({}),
    ],
  };
  if (res.error) {
    throw btcError(`${label} could not be started: ${scrubUrlCreds(res.error.message || res.error, scrubOpts)}`, {
      status: 500,
    });
  }
  if (res.timedOut) {
    throw btcError(`${label} timed out`, { status: 504 });
  }
  if (res.code !== 0) {
    const rawDetail =
      res.stderr ||
      (scrubOpts && scrubOpts.suppressStdoutOnError === true ? "" : res.stdout) ||
      `exit ${res.code}`;
    const detail = scrubUrlCreds(rawDetail, scrubOpts);
    throw btcError(`${label} failed (exit ${res.code}): ${detail}`, { status: 400 });
  }
  try {
    return JSON.parse(String(res.stdout || "").trim());
  } catch {
    throw btcError(`${label} produced invalid JSON output`, { status: 500 });
  }
}

// ------------------------------------------------------------------ Temp Secret File Hygiene

/**
 * Write `swap-cli btc secret` stdout pipe Buffer chunks directly to a `0600` fd without JS strings,
 * zero-filling every chunk immediately.
 */
async function writeBtcSecretToFdFromCli({
  tools,
  swapPath,
  passphrase,
  secretFd,
  noidSwapHome,
  fsMod,
  timeoutMs = 120_000,
  deps = {},
}) {
  const spawnFn = deps.spawn || childProcess.spawn;
  const effectiveTimeoutMs = deps.timeoutMs !== undefined ? deps.timeoutMs : timeoutMs;
  const effectiveKillGrace =
    typeof deps.killGraceMs === "number" && deps.killGraceMs >= 0
      ? deps.killGraceMs
      : Math.min(5_000, Math.max(50, effectiveTimeoutMs));

  const env = buildChildEnv("swapCli", { passphrase, noidSwapHome });
  const args = assertCleanArgv(["btc", "secret", "--swap", swapPath, "--passphrase-env", "SWAP_PASSPHRASE"]);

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
      reject(btcError(`swap-cli btc secret failed to start: ${scrubUrlCreds(e.message || e)}`, { status: 500 }));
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

    const timer =
      effectiveTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              /* ignore */
            }
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                /* ignore */
              }
              finishErr(btcError("swap-cli btc secret timed out", { status: 504 }));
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
            writeErr = btcError("Secret output exceeded maximum size", { status: 500 });
            try {
              child.kill("SIGTERM");
            } catch {
              /* ignore */
            }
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
    child.once("error", (e) =>
      finishErr(btcError(`swap-cli btc secret failed: ${scrubUrlCreds(e.message || e)}`, { status: 500 }))
    );
    child.once("close", (code) => {
      const errText = Buffer.concat(errChunks).toString("utf8");
      for (const c of errChunks) c.fill(0);
      if (timedOut) {
        finishErr(btcError("swap-cli btc secret timed out", { status: 504 }));
        return;
      }
      if (writeErr) {
        finishErr(btcError("Failed writing temp secret file", { status: 500 }));
        return;
      }
      if (code !== 0) {
        finishErr(
          btcError(
            `swap-cli btc secret failed (exit ${code}): ${scrubUrlCreds(errText, { secrets: [passphrase] })}`,
            { status: 400 }
          )
        );
        return;
      }
      if (total < 64) {
        finishErr(btcError("swap-cli btc secret produced empty or truncated output", { status: 500 }));
        return;
      }
      try {
        if (typeof fsMod.fsyncSync === "function") fsMod.fsyncSync(secretFd);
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
    try {
      fsMod.closeSync(existingFd);
    } catch {
      /* ignore */
    }
  }
  if (secretFile) {
    let wipeFd = null;
    try {
      let size = 128;
      try {
        const st = fsMod.lstatSync(secretFile);
        if (st && typeof st.size === "number" && st.size > size) size = st.size;
      } catch {
        /* ignore */
      }
      wipeFd = fsMod.openSync(secretFile, "r+");
      const zeros = Buffer.alloc(size, 0);
      fsMod.writeSync(wipeFd, zeros, 0, zeros.length, 0);
      if (typeof fsMod.fsyncSync === "function") fsMod.fsyncSync(wipeFd);
    } catch {
      // Fall through to unlink.
    } finally {
      if (wipeFd !== null) {
        try {
          fsMod.closeSync(wipeFd);
        } catch {
          /* ignore */
        }
      }
    }
    try {
      fsMod.unlinkSync(secretFile);
    } catch {
      /* ignore */
    }
  }
  if (tmpDir) {
    try {
      fsMod.rmdirSync(tmpDir);
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------------ Tip & WIF Keygen

/**
 * Query Bitcoin tip height and dual-explorer freshness via `btc/scripts/live.js tip`.
 */
async function runBtcTip(params = {}, deps = {}) {
  const tools = resolveToolPaths(deps);
  const profile = params.profile || "btc-signet";
  assertBtcMainnetFailClosed(profile);
  const meta = profileMeta(profile);
  if (!meta.liveJsSupported) {
    throw btcError(`btc/scripts/live.js tip only supports btc-signet and btc-mainnet (got ${meta.profile})`, { status: 400 });
  }

  const explorers = validateBtcExplorers({
    apiUrl: params.apiUrl,
    apiFallbackUrl: params.apiFallbackUrl,
    requireDual: meta.network === "mainnet" ? true : params.requireDual === true,
    network: meta.network,
    profile: meta.profile,
  });

  const args = [tools.liveJsPath, "tip", "--network", meta.network];
  if (explorers.requireDual) args.push("--require-dual");

  const res = await execTool(
    tools.nodePath,
    args,
    {
      toolKind: "liveJs",
      btcApiUrl: explorers.primary,
      btcApiFallbackUrl: explorers.fallback === null ? "" : explorers.fallback,
    },
    deps
  );
  const tip = parseJsonToolOutput(res, "live.js tip", { urls: explorers.urls });
  if (Array.isArray(tip.warnings)) {
    tip.warnings = tip.warnings.map((w) => scrubUrlCreds(w, { urls: explorers.urls }));
  }
  const cleanTip = secrets.redactDeep(tip);
  if (secrets.hasSecretField(cleanTip)) {
    throw btcError("Internal guard: secret field leaked from tip output", { status: 500 });
  }
  return { ok: true, network: meta.network, tip: cleanTip };
}

/**
 * Generate an atomic `0600` Bitcoin WIF key file strictly inside `btcDir` via `btc/scripts/live.js keygen`.
 * NEVER returns WIF bytes or absolute filesystem paths — ONLY `{ ok: true, network, address, pubkey, keyFile: basename }`.
 */
async function keygenBtcWif(params = {}, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const profile = params.profile || "btc-signet";
  assertBtcMainnetFailClosed(profile);
  const meta = profileMeta(profile);
  if (!meta.liveJsSupported) {
    throw btcError(`btc/scripts/live.js keygen only supports btc-signet and btc-mainnet (got ${meta.profile})`, { status: 400 });
  }

  const btcDir = params.btcDir || deps.btcDir;
  const keyName = params.keyFile || params.name;
  const filename = normalizeWifFilename(keyName);

  if (typeof deps.beforeCreate === "function") {
    await deps.beforeCreate({ keyFile: filename, profile: meta.profile, action: "keygen" });
  }
  if (typeof deps.ensureBtcDir === "function") {
    await deps.ensureBtcDir(btcDir, { keyFile: filename, action: "keygen" });
  }

  const wifPath = containWifKeyPath(btcDir, filename, { mustExist: false, fs: fsMod });
  if (fsMod.existsSync(wifPath)) {
    throw btcError(`Refusing to overwrite existing WIF key file: ${path.basename(wifPath)}`, { status: 409 });
  }
  const realDir = path.dirname(wifPath);

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(realDir, { keyFile: filename, action: "keygen" });
  }

  const res = await execTool(
    tools.nodePath,
    [tools.liveJsPath, "keygen", "--network", meta.network, "--out", wifPath],
    { toolKind: "liveJs", cwd: realDir },
    deps
  );
  const rawOut = parseJsonToolOutput(res, "live.js keygen");

  // Validate returned pubkey & address against meta.network; NEVER pass through any WIF/key material.
  const pkCheck = btcInvitation.validateCompressedPubkey(rawOut.pubkey);
  if (!pkCheck.ok) {
    throw btcError(`live.js keygen returned invalid pubkey: ${pkCheck.reason}`, { status: 500 });
  }
  const addrCheck = btcInvitation.validateBtcAddress(rawOut.address, meta.network);
  if (!addrCheck.ok) {
    throw btcError(`live.js keygen returned invalid ${meta.network} address: ${addrCheck.reason}`, { status: 500 });
  }

  // Verify newly written WIF file permissions if present on disk (0600 on POSIX, non-symlink).
  if (fsMod.existsSync(wifPath)) {
    containWifKeyPath(realDir, path.basename(wifPath), { mustExist: true, fs: fsMod });
  }

  const out = {
    ok: true,
    network: meta.network,
    address: addrCheck.address,
    pubkey: pkCheck.hex,
    keyFile: path.basename(wifPath),
  };
  if (secrets.hasSecretField(out)) {
    throw btcError("Internal guard: secret field leaked from keygen output", { status: 500 });
  }
  return out;
}

// ------------------------------------------------------------------ Swap Creation

function assertValidNoidAddress(addr, fieldName) {
  if (typeof addr !== "string") {
    throw btcError(`${fieldName} must be an o1... Parano1d address`, { status: 400 });
  }
  const dec = decodeBech32m(addr, "o", 32);
  if (!dec.ok) {
    throw btcError(`${fieldName} is invalid: ${dec.reason}`, { status: 400 });
  }
  if (dec.bytes.every((b) => b === 0)) {
    throw btcError(`${fieldName} must not be the all-zero address`, { status: 400 });
  }
  return addr;
}

function assertValidCompressedPubkey(pk, fieldName) {
  const res = btcInvitation.validateCompressedPubkey(pk);
  if (!res.ok) {
    throw btcError(`${fieldName} is invalid: ${res.reason}`, { status: 400 });
  }
  return res.hex;
}

function assertValidLocktime(raw) {
  const s = String(raw ?? "").trim();
  if (!POS_UINT_RE.test(s)) {
    throw btcError(`locktime must be a Bitcoin block height in 1..${btcInvitation.BTC_MAX_LOCKTIME_HEIGHT}`, {
      status: 400,
    });
  }
  const n = BigInt(s);
  if (n < 1n || n > BigInt(btcInvitation.BTC_MAX_LOCKTIME_HEIGHT)) {
    throw btcError(
      `locktime ${s} is outside block-height range 1..${btcInvitation.BTC_MAX_LOCKTIME_HEIGHT} (timestamps >= 500,000,000 are refused)`,
      { status: 400 }
    );
  }
  return s;
}

function assertValidWalletFile(walletPath, fsMod) {
  if (typeof walletPath !== "string" || walletPath.trim() === "" || walletPath.includes("\0")) {
    throw btcError("Invalid Parano1d wallet file path", { status: 400 });
  }
  const resolved = path.resolve(walletPath);
  let wst;
  try {
    wst = fsMod.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw btcError("Configured Parano1d wallet file was not found", { status: 404 });
    }
    throw btcError("Configured Parano1d wallet file cannot be inspected", { status: 400 });
  }
  if (wst.isSymbolicLink() || !wst.isFile()) {
    throw btcError("Refusing symlink or non-regular wallet file", { status: 400 });
  }
  if (process.platform !== "win32" && typeof wst.mode === "number" && (wst.mode & 0o077) !== 0) {
    throw btcError("Refusing wallet file with group/world permissions (must be mode 0600)", { status: 400 });
  }
  return resolved;
}

const PUBLIC_BTC_BUNDLE_KEYS = new Set([
  "version",
  "profile",
  "network",
  "variant",
  "contract_version",
  "hashlock",
  "noid_claim_authority",
  "contract_opening_hex",
  "contract_root",
  "alice_noid",
  "bob_noid",
  "amount_micronoid",
  "max_fee_micronoid",
  "h_create",
  "deadline_height",
  "lock_by_height",
  "sats",
  "locktime",
  "alice_btc_pubkey",
  "bob_btc_pubkey",
  "redeem_script_hex",
  "p2wsh_address",
  "bundle_check",
]);

const PUBLIC_BUNDLE_CHECK_KEYS = new Set(["v", "sha256", "opening_hex_len"]);

function readPublicBtcBundleJson(bundlePath, fsMod = fs) {
  if (!bundlePath || !fsMod.existsSync(bundlePath)) return null;
  const resolved = path.resolve(bundlePath);
  const st = fsMod.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_SWAP_FILE_BYTES) {
    throw btcError("Refusing invalid, symlink, or oversize counterparty bundle file", { status: 500 });
  }
  let text;
  if (typeof fsMod.openSync === "function" && typeof fsMod.fstatSync === "function") {
    let fd = null;
    try {
      fd = fsMod.openSync(resolved, "r");
      const fst = fsMod.fstatSync(fd);
      if (!fst.isFile() || fst.size === 0 || fst.size > MAX_SWAP_FILE_BYTES) {
        throw btcError("Refusing invalid or oversize counterparty bundle file", { status: 500 });
      }
      text = fsMod.readFileSync(fd, "utf8");
    } finally {
      if (fd !== null) {
        try {
          fsMod.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  } else {
    text = fsMod.readFileSync(resolved, "utf8");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw btcError("Generated counterparty bundle file is not valid JSON", { status: 500 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw btcError("Generated counterparty bundle file must be a JSON object", { status: 500 });
  }

  const publicBundle = {};
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (!PUBLIC_BTC_BUNDLE_KEYS.has(key)) continue;
    const val = parsed[key];
    if (key === "bundle_check") {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const cleanCheck = {};
        for (const ck of Object.getOwnPropertyNames(val)) {
          if (!PUBLIC_BUNDLE_CHECK_KEYS.has(ck)) continue;
          const cv = val[ck];
          if (typeof cv === "string") cleanCheck[ck] = stripControlChars(cv);
          else if (typeof cv === "number" && Number.isFinite(cv)) cleanCheck[ck] = cv;
        }
        publicBundle.bundle_check = cleanCheck;
      }
      continue;
    }
    if (key === "contract_opening_hex") {
      if (typeof val === "string" && /^[0-9a-fA-F]{2,8192}$/.test(val)) {
        publicBundle.contract_opening_hex = val.toLowerCase();
      }
      continue;
    }
    if (typeof val === "string") {
      publicBundle[key] = stripControlChars(val);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      publicBundle[key] = val;
    } else if (typeof val === "boolean" || val === null) {
      publicBundle[key] = val;
    }
  }

  // Defense-in-depth: verify ZERO secret fields exist in the sanitized public bundle projection.
  // (`contract_opening_hex` is the public 699-byte Parano1d ObjectOpening verified by `bundle_check`.)
  const nonOpening = { ...publicBundle };
  delete nonOpening.contract_opening_hex;
  if (secrets.hasSecretField(nonOpening)) {
    throw btcError("Internal guard: secret field detected in public counterparty bundle", { status: 500 });
  }

  return JSON.stringify(publicBundle, null, 2);
}

/**
 * Create Alice (`swap-cli btc new-alice`) or Bob (`swap-cli btc new-bob`) `.btc.json` swap file.
 */
async function createBtcSwap(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const btcDir = params.btcDir || deps.btcDir;
  const filename = normalizeBtcSwapFilename(params.id);
  const stem = filename.slice(0, -".btc.json".length);

  const role = params.role;
  if (role !== "alice" && role !== "bob") {
    throw btcError('role must be "alice" or "bob"', { status: 400 });
  }

  assertBtcMainnetFailClosed(params.profile);
  const meta = profileMeta(params.profile);
  const netSpec = btcInvitation.BTC_NETWORK_SPECS[meta.network];

  const amountMicronoid = resolveUnitString({
    units: params.amountMicronoid,
    decimal: params.noidAmount,
    decimals: 6,
    label: "amount_micronoid",
  });
  const satsStr = resolveUnitString({
    units: params.sats !== undefined ? params.sats : params.btcSats,
    decimal: params.btcAmount,
    decimals: 8,
    label: "sats",
  });

  const noidBig = BigInt(amountMicronoid);
  const satsBig = BigInt(satsStr);
  if (noidBig < netSpec.minNoidMicro || noidBig > netSpec.maxNoidMicro) {
    throw btcError(
      `amount_micronoid ${amountMicronoid} is outside ${meta.profile} range [${netSpec.minNoidMicro}, ${netSpec.maxNoidMicro}]`,
      { status: 400 }
    );
  }
  if (satsBig < netSpec.minLockSats || satsBig > netSpec.maxLockSats) {
    throw btcError(
      `sats ${satsStr} is outside ${meta.profile} range [${netSpec.minLockSats}, ${netSpec.maxLockSats}]`,
      { status: 400 }
    );
  }

  // Enforce fail-closed remote Parano1d mode rules (pair, ack, and REMOTE_CAPS on both NOID and BTC).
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
      throw btcError(`Second Parano1d RPC URL rejected: ${secProb}`, { status: 400 });
    }
  }
  if (isRemoteNoid) {
    const pairProb = NR.pairProblem(rawNoidUrls[0], rawNoidUrls[1]);
    if (pairProb) {
      throw btcError(
        `Remote Parano1d mode requires 2 distinct Parano1d RPC URLs (public https://; ${pairProb.key}: ${pairProb.why})`,
        { status: 400 }
      );
    }
    const remoteAck =
      params.remoteNoidAck === true ||
      params.noidRemoteAck === true ||
      (Array.isArray(params.statements) && params.statements.includes("remote_noid_nodes"));
    if (!remoteAck) {
      throw btcError(
        "Remote Parano1d mode requires explicit remote_noid_nodes acknowledgment before creating a Bitcoin swap",
        { status: 400, code: "REMOTE_NOID_ACK_REQUIRED" }
      );
    }
    const maxNoidRemote = NR.capped(netSpec.maxNoidMicro, "NOID", { decimals: 6 });
    if (maxNoidRemote === 0n || noidBig > maxNoidRemote) {
      const capLabel = NR.capTextFor("NOID") || "the remote cap";
      throw btcError(
        `amount_micronoid ${amountMicronoid} exceeds the remote Parano1d mode cap (${capLabel}; max ${maxNoidRemote} micro-NOID)`,
        { status: 400, code: "REMOTE_CAP_EXCEEDED" }
      );
    }
    const maxBtcRemote = NR.capped(netSpec.maxLockSats, "BTC", { decimals: 8 });
    if (maxBtcRemote === 0n || satsBig > maxBtcRemote) {
      const capLabel = NR.capTextFor("BTC") || "the remote cap";
      throw btcError(
        `sats ${satsStr} exceeds the remote Parano1d mode cap for BTC (${capLabel}; max ${maxBtcRemote} sats)`,
        { status: 400, code: "REMOTE_CAP_EXCEEDED" }
      );
    }
  }

  const aliceBtcPubkey = assertValidCompressedPubkey(params.aliceBtcPubkey, "alice_btc_pubkey");
  const bobBtcPubkey = assertValidCompressedPubkey(params.bobBtcPubkey, "bob_btc_pubkey");
  if (aliceBtcPubkey === bobBtcPubkey) {
    throw btcError("alice_btc_pubkey and bob_btc_pubkey must differ", { status: 400 });
  }
  const locktimeStr = assertValidLocktime(params.locktime);

  let variant = "raw";
  if (params.variant !== undefined && params.variant !== null && params.variant !== "") {
    const v = String(params.variant).trim().toLowerCase();
    if (v !== "raw" && v !== "stock") {
      throw btcError('variant must be "raw" or "stock"', { status: 400 });
    }
    variant = v;
  }

  let contractVersion = "1";
  if (params.contractVersion !== undefined && params.contractVersion !== null && params.contractVersion !== "") {
    const cv = String(params.contractVersion).trim();
    if (cv !== "1" && cv !== "2") {
      throw btcError('contract_version must be 1 or 2', { status: 400 });
    }
    contractVersion = cv;
  }

  const needsPassphrase = role === "alice";

  if (typeof deps.beforeCreate === "function") {
    await deps.beforeCreate({ swapId: stem, role, profile: meta.profile, needsPassphrase });
  }
  if (typeof deps.ensureBtcDir === "function") {
    await deps.ensureBtcDir(btcDir, { swapId: stem, role, needsPassphrase });
  }

  const swapPath = containBtcSwapPath(btcDir, filename, { mustExist: false, fs: fsMod });
  if (fsMod.existsSync(swapPath)) {
    throw btcError(`Swap file already exists: ${path.basename(swapPath)}`, { status: 409 });
  }
  const realDir = path.dirname(swapPath);

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(realDir, { swapId: stem, action: "create" });
  }

  const passphrase = needsPassphrase
    ? await resolvePassphrase(deps, { swapId: stem, swapPath, role, action: "create" })
    : undefined;

  let tmpDir = null;
  let tmpBundleFile = null;
  let tmpReceiptFile = null;

  try {
    if (role === "alice") {
      const aliceNoid = assertValidNoidAddress(params.aliceNoid, "alice_noid");
      const bobNoid = assertValidNoidAddress(params.bobNoid, "bob_noid");

      const feeEst =
        params.feeEstimate !== undefined && params.feeEstimate !== null && params.feeEstimate !== ""
          ? String(params.feeEstimate).trim()
          : DEFAULT_FEE_ESTIMATE_MICRONOID;
      if (!UINT_RE.test(feeEst)) {
        throw btcError("fee_estimate must be a non-negative integer", { status: 400 });
      }

      let hCreateRaw = params.hCreate;
      if ((hCreateRaw === undefined || hCreateRaw === null || hCreateRaw === "") && (params.noidRpc || params.noidRpc2)) {
        const isMainnet = meta.profile === "btc-mainnet";
        const useDual = isRemoteNoid || isMainnet || Boolean(params.noidRpc2) || (Array.isArray(params.noidRpc) && params.noidRpc.length > 1);
        if (useDual) {
          const pair = validateRpcPair({
            profile: meta.profile,
            rpc: params.noidRpc,
            rpc2: params.noidRpc2,
            allowSingleNode: false,
            allowPlainHttp: params.allowPlainHttp === true,
            label: "Parano1d",
            remoteNoid: isRemoteNoid,
          });
          if (pair.urls.length < 2) {
            throw btcError(`${meta.profile} requires 2 distinct Parano1d RPC URLs to auto-fetch h_create`, {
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
            throw btcError(
              `Failed to query Parano1d tip height for h_create: ${scrubUrlCreds((e && e.message) || e, {
                urls: pair.urls,
              })}`,
              { status: 502 }
            );
          }
          if (Math.abs(tips[0] - tips[1]) > 2) {
            throw btcError(
              `Parano1d RPC tip heights diverge by more than 2 blocks (${tips[0]} vs ${tips[1]}); refusing to auto-fill h_create`,
              { status: 502, code: "RPC_TIP_DIVERGENCE" }
            );
          }
          hCreateRaw = String(Math.min(tips[0], tips[1]));
        } else {
          const cleanNoidRpc = validateOneRpcUrl(params.noidRpc, params.allowPlainHttp === true, {
            profile: meta.profile,
          });
          const client = new HttpJsonRpc(cleanNoidRpc, "noid", { fetch: deps.fetch });
          try {
            const tip = await client.call("paranoid_blockCount", []);
            if (!Number.isSafeInteger(tip) || tip <= 0) {
              throw new Error("invalid tip height from Parano1d RPC");
            }
            hCreateRaw = String(tip);
          } catch (e) {
            throw btcError(
              `Failed to query Parano1d tip height for h_create: ${scrubUrlCreds((e && e.message) || e, {
                urls: [cleanNoidRpc],
              })}`,
              { status: 502 }
            );
          }
        }
      }
      const hCreate = String(hCreateRaw ?? "").trim();
      if (!POS_UINT_RE.test(hCreate)) {
        throw btcError("h_create must be a positive Parano1d block height", { status: 400 });
      }

      const bundlePath = containSiblingFile(realDir, stem, ".bundle.json", fsMod);
      if (fsMod.existsSync(bundlePath)) {
        throw btcError(`Bundle file already exists: ${path.basename(bundlePath)}`, { status: 409 });
      }

      const args = [
        "btc",
        "new-alice",
        "--out",
        swapPath,
        "--bundle",
        bundlePath,
        "--profile",
        meta.profile,
        "--sats",
        satsStr,
        "--alice-btc-pubkey",
        aliceBtcPubkey,
        "--bob-btc-pubkey",
        bobBtcPubkey,
        "--alice-noid",
        aliceNoid,
        "--bob-noid",
        bobNoid,
        "--amount-micronoid",
        amountMicronoid,
        "--fee-estimate",
        feeEst,
        "--h-create",
        hCreate,
        "--locktime",
        locktimeStr,
        "--variant",
        variant,
        "--contract-version",
        contractVersion,
        "--passphrase-env",
        "SWAP_PASSPHRASE",
      ];

      const walletPath = params.walletPath || deps.walletPath;
      if (walletPath) {
        const resolvedWallet = assertValidWalletFile(walletPath, fsMod);
        args.push("--wallet", resolvedWallet);
        if (params.payout !== undefined && params.payout !== null && params.payout !== "") {
          const payoutAddr = assertValidNoidAddress(params.payout, "payout");
          args.push("--payout", payoutAddr);
        }
      } else if (params.payout !== undefined && params.payout !== null && params.payout !== "") {
        throw btcError("payout requires a server-configured Parano1d wallet", { status: 400 });
      }
      if (deps.fastKdf === true) args.push("--fast-kdf");

      const res = await execTool(
        tools.swapCliPath,
        args,
        { toolKind: "swapCli", passphrase, noidSwapHome: deps.noidSwapHome, cwd: realDir },
        deps
      );
      const cliOut = parseJsonToolOutput(res, "swap-cli btc new-alice", { secrets: [passphrase] });
      const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
      const bundleJson = readPublicBtcBundleJson(bundlePath, fsMod);
      const reply = {
        ok: true,
        swap,
        bundleFile: path.basename(bundlePath),
        bundleJson,
        cli: secrets.redactDeep(cliOut),
      };
      if (secrets.hasSecretField(reply)) {
        throw btcError("Internal guard: secret field leaked from createBtcSwap output", { status: 500 });
      }
      return reply;
    }

    // Bob swap creation
    const bobNoid = assertValidNoidAddress(params.bobNoid, "bob_noid");

    if (params.skipEquivCheckRegtestOnly === true && meta.profile !== "btc-regtest") {
      throw btcError(`skip_equiv_check_regtest_only is forbidden on ${meta.profile} (regtest only)`, { status: 400 });
    }

    let bundlePathToUse;
    if (params.bundleId) {
      const bundleStem = String(params.bundleId).replace(/\.bundle\.json$/i, "");
      bundlePathToUse = containSiblingFile(realDir, bundleStem, ".bundle.json", fsMod);
      if (!fsMod.existsSync(bundlePathToUse)) {
        throw btcError("Referenced bundle file not found", { status: 404 });
      }
    } else if (params.bundlePath && deps.allowBundlePath === true) {
      bundlePathToUse = path.resolve(String(params.bundlePath));
    } else if (params.bundle !== undefined && params.bundle !== null) {
      const bundleText = typeof params.bundle === "string" ? params.bundle : JSON.stringify(params.bundle);
      if (Buffer.byteLength(bundleText, "utf8") > MAX_SWAP_FILE_BYTES) {
        throw btcError("Bundle exceeds maximum allowed size", { status: 400 });
      }
      tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-btc-create-"));
      if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpDir, 0o700);
      tmpBundleFile = path.join(tmpDir, "alice.bundle.json");
      fsMod.writeFileSync(tmpBundleFile, bundleText, { flag: "wx", mode: 0o600 });
      bundlePathToUse = tmpBundleFile;
    } else {
      throw btcError("Bob swap creation requires Alice's bundle", { status: 400 });
    }

    let receiptPathToUse = null;
    if (params.receiptFile) {
      receiptPathToUse = containReceiptFile(realDir, params.receiptFile, fsMod);
    } else if (params.receiptPath && deps.allowReceiptPath === true) {
      receiptPathToUse = path.resolve(String(params.receiptPath));
    } else if (typeof params.receiptBase64 === "string" && params.receiptBase64.length > 0) {
      const buf = Buffer.from(params.receiptBase64, "base64");
      if (buf.length === 0 || buf.length > MAX_RECEIPT_FILE_BYTES) {
        throw btcError("receipt_base64 is empty or exceeds maximum allowed size", { status: 400 });
      }
      if (!tmpDir) {
        tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-btc-create-"));
        if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpDir, 0o700);
      }
      tmpReceiptFile = path.join(tmpDir, "equiv.receipt.bin");
      fsMod.writeFileSync(tmpReceiptFile, buf, { flag: "wx", mode: 0o600 });
      receiptPathToUse = tmpReceiptFile;
    }

    if (receiptPathToUse && params.skipEquivCheckRegtestOnly === true) {
      throw btcError("Do not combine a receipt with skip_equiv_check_regtest_only", { status: 400 });
    }

    const args = [
      "btc",
      "new-bob",
      "--bundle",
      bundlePathToUse,
      "--out",
      swapPath,
      "--profile",
      meta.profile,
      "--sats",
      satsStr,
      "--amount-micronoid",
      amountMicronoid,
      "--bob-noid",
      bobNoid,
      "--alice-btc-pubkey",
      aliceBtcPubkey,
      "--bob-btc-pubkey",
      bobBtcPubkey,
      "--locktime",
      locktimeStr,
    ];
    if (params.variant !== undefined && params.variant !== null && params.variant !== "") {
      args.push("--variant", variant);
    }
    if (params.contractVersion !== undefined && params.contractVersion !== null && params.contractVersion !== "") {
      args.push("--contract-version", contractVersion);
    }
    if (receiptPathToUse) {
      args.push("--receipt", receiptPathToUse, "--equiv-prove", tools.equivProvePath);
    } else if (params.skipEquivCheckRegtestOnly === true) {
      args.push("--skip-equiv-check-regtest-only");
    }

    const res = await execTool(
      tools.swapCliPath,
      args,
      { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: realDir },
      deps
    );
    const cliOut = parseJsonToolOutput(res, "swap-cli btc new-bob", {
      paths: localPathScrubEntries({
        equivProvePath: tools.equivProvePath,
        swapCliPath: tools.swapCliPath,
        swapPath,
        tmpReceiptFile,
        receiptPath: receiptPathToUse,
        tmpBundleFile: bundlePathToUse,
        btcDir: realDir,
        tmpDir,
      }),
    });
    const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
    return { ok: true, swap, cli: secrets.redactDeep(cliOut) };
  } finally {
    for (const f of [tmpBundleFile, tmpReceiptFile]) {
      if (f) {
        try {
          if (fsMod.existsSync(f)) fsMod.unlinkSync(f);
        } catch {
          /* ignore */
        }
      }
    }
    if (tmpDir) {
      try {
        fsMod.rmdirSync(tmpDir);
      } catch {
        /* ignore */
      }
    }
  }
}

// ------------------------------------------------------------------ Verify-Equiv, Intent, Tick, Status

/**
 * Verify Alice's RISC Zero SHA-256 <-> Poseidon2b equivalence receipt against pinned `EQUIV_IMAGE_ID`
 * via `swap-cli btc verify-equiv`.
 */
async function runBtcVerifyEquiv(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);

  if (swap.role !== "bob") {
    throw btcError("verify-equiv is only for Bob's BTC swap file", { status: 400 });
  }
  if (swap.isTerminal) {
    throw btcError(`Swap file is in terminal phase "${swap.phase}"; refusing verify-equiv`, { status: 409 });
  }
  if (swap.equivStatus && swap.equivStatus.verified) {
    throw btcError("Equivalence proof is already verified on this swap file", { status: 409 });
  }

  const realDir = path.dirname(swapPath);
  let tmpDir = null;
  let tmpReceiptFile = null;

  try {
    let receiptPathToUse;
    if (params.receiptFile) {
      receiptPathToUse = containReceiptFile(realDir, params.receiptFile, fsMod);
    } else if (params.receiptPath && deps.allowReceiptPath === true) {
      receiptPathToUse = path.resolve(String(params.receiptPath));
    } else if (typeof params.receiptBase64 === "string" && params.receiptBase64.length > 0) {
      const buf = Buffer.from(params.receiptBase64, "base64");
      if (buf.length === 0 || buf.length > MAX_RECEIPT_FILE_BYTES) {
        throw btcError("receipt_base64 is empty or exceeds maximum allowed size", { status: 400 });
      }
      tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-btc-equiv-"));
      if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpDir, 0o700);
      tmpReceiptFile = path.join(tmpDir, "equiv.receipt.bin");
      fsMod.writeFileSync(tmpReceiptFile, buf, { flag: "wx", mode: 0o600 });
      receiptPathToUse = tmpReceiptFile;
    } else {
      throw btcError("verify-equiv requires receipt_file or receipt_base64", { status: 400 });
    }

    if (typeof deps.checkFolderGuard === "function") {
      await deps.checkFolderGuard(realDir, { swapId: swap.id, action: "verify_equiv" });
    }

    const args = [
      "btc",
      "verify-equiv",
      "--swap",
      swapPath,
      "--receipt",
      receiptPathToUse,
      "--equiv-prove",
      tools.equivProvePath,
    ];
    const res = await execTool(
      tools.swapCliPath,
      args,
      { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: realDir },
      deps
    );
    const result = parseJsonToolOutput(res, "swap-cli btc verify-equiv", {
      paths: localPathScrubEntries({
        equivProvePath: tools.equivProvePath,
        swapCliPath: tools.swapCliPath,
        swapPath,
        tmpReceiptFile,
        receiptPath: receiptPathToUse,
        btcDir: realDir,
        tmpDir,
      }),
    });
    return {
      ok: true,
      result: secrets.redactDeep(result),
      swap: readBtcSwapPublic(swapPath, { fs: fsMod }),
    };
  } finally {
    if (tmpReceiptFile) {
      try {
        if (fsMod.existsSync(tmpReceiptFile)) fsMod.unlinkSync(tmpReceiptFile);
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) {
      try {
        fsMod.rmdirSync(tmpDir);
      } catch {
        /* ignore */
      }
    }
  }
}

async function runBtcIntentSet(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);

  const kind = String(params.kind || "").trim().toLowerCase();
  if (!BTC_INTENT_KINDS.includes(kind)) {
    throw btcError(
      `Invalid pending_intent kind "${stripControlChars(params.kind)}": expected ${BTC_INTENT_KINDS.join(", ")}`,
      { status: 400 }
    );
  }
  const roleOk = swap.role === "alice" ? kind === "reveal_btc" : kind === "lock_btc" || kind === "refund_btc";
  if (!roleOk) {
    throw btcError(`Role "${swap.role}" cannot record pending_intent kind "${kind}"`, { status: 400 });
  }

  let note = null;
  if (params.note !== undefined && params.note !== null && params.note !== "") {
    if (typeof params.note !== "string" || /[\x00-\x1f\x7f]/.test(params.note) || params.note.length > 256) {
      throw btcError("note must be a plain string (max 256 chars, no control characters)", { status: 400 });
    }
    note = params.note;
  }

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "intent_set" });
  }

  const args = ["btc", "intent", "set", "--swap", swapPath, "--kind", kind];
  if (note !== null) args.push("--note", note);

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const result = parseJsonToolOutput(res, "swap-cli btc intent set");
  return {
    ok: true,
    op: "set",
    result: secrets.redactDeep(result),
    swap: readBtcSwapPublic(swapPath, { fs: fsMod }),
  };
}

async function runBtcIntentClear(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "intent_clear" });
  }

  const res = await execTool(
    tools.swapCliPath,
    ["btc", "intent", "clear", "--swap", swapPath],
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const result = parseJsonToolOutput(res, "swap-cli btc intent clear");
  return {
    ok: true,
    op: "clear",
    result: secrets.redactDeep(result),
    swap: readBtcSwapPublic(swapPath, { fs: fsMod }),
  };
}

async function runBtcTick(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);

  const write = params.write === true;
  const meta = profileMeta(swap.profile);
  const isMainnet = meta.profile === "btc-mainnet";
  const allowSingleNode = params.allowSingleNode === true || params.singleNodeOk === true;
  const allowPlainHttp = params.allowPlainHttp === true;
  if (isMainnet && allowSingleNode) {
    throw btcError("btc-mainnet forbids single-node override (--single-node-ok)", { status: 400 });
  }
  if (isMainnet && allowPlainHttp) {
    throw btcError("btc-mainnet forbids --allow-plain-http", { status: 400 });
  }

  if (write && typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: "tick_write" });
  }

  const args = ["btc", "tick", "--swap", swapPath];
  const allUrls = [];
  let noidCount = 0;
  let btcCount = 0;

  // Parano1d source
  if (params.noidFixture && deps.allowFixturePaths === true) {
    args.push("--noid-fixture", path.resolve(String(params.noidFixture)));
    noidCount = 1;
    if (params.noidFixture2) {
      args.push("--noid-fixture-2", path.resolve(String(params.noidFixture2)));
      noidCount = 2;
    }
  } else {
    const noidList = validateRpcPair({
      profile: swap.profile,
      rpc: params.noidRpc,
      rpc2: params.noidRpc2,
      allowSingleNode,
      allowPlainHttp,
      label: "Parano1d",
    });
    if (noidList.remoteNoid === true && isBtcSwapPreLock(swap)) {
      assertBtcSwapWithinRemoteCaps(swap);
    }
    noidCount = noidList.urls.length;
    args.push("--noid-rpc", noidList.urls[0]);
    if (noidList.urls[1]) args.push("--noid-rpc-2", noidList.urls[1]);
    allUrls.push(...noidList.urls);
  }

  // Bitcoin source (exactly one of btc-fixture, btc-rpc, btc-esplora)
  const hasBtcFixture = Boolean(params.btcFixture && deps.allowFixturePaths === true);
  const hasBtcRpc = Boolean(
    (Array.isArray(params.btcRpc) && params.btcRpc.length > 0) ||
      (typeof params.btcRpc === "string" && params.btcRpc.length > 0) ||
      (typeof params.btcRpc2 === "string" && params.btcRpc2.length > 0)
  );
  const hasBtcEsplora = Boolean(
    (Array.isArray(params.btcEsplora) && params.btcEsplora.length > 0) ||
      (typeof params.btcEsplora === "string" && params.btcEsplora.length > 0) ||
      (typeof params.btcEsplora2 === "string" && params.btcEsplora2.length > 0)
  );

  if (hasBtcFixture) {
    if (hasBtcRpc || hasBtcEsplora) {
      throw btcError("Provide exactly one Bitcoin source (esplora, rpc, or fixture)", { status: 400 });
    }
    args.push("--btc-fixture", path.resolve(String(params.btcFixture)));
    btcCount = 1;
    if (params.btcFixture2) {
      args.push("--btc-fixture-2", path.resolve(String(params.btcFixture2)));
      btcCount = 2;
    }
  } else if (hasBtcRpc) {
    if (hasBtcEsplora) {
      throw btcError("Provide either btc_esplora or btc_rpc, not both", { status: 400 });
    }
    const btcRpcList = validateRpcPair({
      profile: swap.profile,
      rpc: params.btcRpc,
      rpc2: params.btcRpc2,
      allowSingleNode,
      allowPlainHttp,
      label: "Bitcoin RPC",
    });
    btcCount = btcRpcList.urls.length;
    args.push("--btc-rpc", btcRpcList.urls[0]);
    if (btcRpcList.urls[1]) args.push("--btc-rpc-2", btcRpcList.urls[1]);
    allUrls.push(...btcRpcList.urls);
  } else {
    // Esplora mode (default for btc-signet: falls back to DEFAULT_PRIMARY_EXPLORER + DEFAULT_FALLBACK_EXPLORER)
    let esploraUrls;
    if (Array.isArray(params.btcEsplora) && params.btcEsplora.length > 2) {
      throw btcError("At most 2 Bitcoin Esplora URLs are supported", { status: 400 });
    }
    if (meta.profile === "btc-signet" || meta.profile === "btc-mainnet") {
      const e1 = Array.isArray(params.btcEsplora) ? params.btcEsplora[0] : params.btcEsplora;
      const e2 =
        params.btcEsplora2 !== undefined
          ? params.btcEsplora2
          : Array.isArray(params.btcEsplora)
            ? params.btcEsplora[1]
            : undefined;
      const validated = validateBtcExplorers({
        apiUrl: e1,
        apiFallbackUrl: e2,
        requireDual: isMainnet ? true : !allowSingleNode,
        network: meta.network,
        profile: meta.profile,
      });
      esploraUrls = validated.urls;
    } else {
      const regList = validateRpcPair({
        profile: swap.profile,
        rpc: params.btcEsplora,
        rpc2: params.btcEsplora2,
        allowSingleNode: true,
        allowPlainHttp,
        label: "Bitcoin Esplora",
      });
      esploraUrls = regList.urls;
    }
    btcCount = esploraUrls.length;
    args.push("--btc-esplora", esploraUrls[0]);
    if (esploraUrls[1]) args.push("--btc-esplora-2", esploraUrls[1]);
    allUrls.push(...esploraUrls);
  }

  const needsSingleNode = noidCount < 2 || btcCount < 2;
  if (meta.requiresDualNode && needsSingleNode && !(allowSingleNode && meta.allowSingleNodeOverride)) {
    throw btcError(
      meta.allowSingleNodeOverride
        ? `${meta.profile} requires 2 distinct nodes per chain unless allow_single_node is explicitly enabled`
        : `${meta.profile} requires 2 distinct nodes per chain (single-node override is forbidden on mainnet)`,
      { status: 400 }
    );
  }
  if (needsSingleNode && !isMainnet) args.push("--single-node-ok");

  if (allUrls.some((u) => u.toLowerCase().startsWith("https://"))) {
    args.push("--transport", "curl");
    if (tools.curlPath) args.push("--curl-path", tools.curlPath);
  }
  if (allowPlainHttp && !isMainnet) args.push("--allow-plain-http");

  if (params.spendTxid !== undefined && params.spendTxid !== null && params.spendTxid !== "") {
    const m = HEX32_RE.exec(String(params.spendTxid).trim());
    if (!m) throw btcError("spend_txid must be a 64-hex Bitcoin txid", { status: 400 });
    args.push("--spend-txid", m[1].toLowerCase());
  }
  if (params.now !== undefined && params.now !== null && deps.allowFixturePaths === true) {
    if (!POS_UINT_RE.test(String(params.now))) throw btcError("now must be a positive integer", { status: 400 });
    args.push("--now", String(params.now));
  }
  if (write) args.push("--write");

  const res = await execTool(
    tools.swapCliPath,
    args,
    { toolKind: "swapCli", noidSwapHome: deps.noidSwapHome, cwd: path.dirname(swapPath) },
    deps
  );
  const tick = parseJsonToolOutput(res, "swap-cli btc tick", { urls: allUrls });
  if (Array.isArray(tick.notes)) {
    tick.notes = tick.notes.map((n) => scrubUrlCreds(n, { urls: allUrls }));
  }
  if (Array.isArray(tick.warnings)) {
    tick.warnings = tick.warnings.map((w) => scrubUrlCreds(w, { urls: allUrls }));
  }
  const cleanTick = secrets.redactDeep(tick);
  if (secrets.hasSecretField(cleanTick)) {
    throw btcError("Internal guard: secret field leaked from tick output", { status: 500 });
  }
  return {
    ok: true,
    tick: cleanTick,
    swap: readBtcSwapPublic(swapPath, { fs: fsMod }),
  };
}

function parseOutpointParam({ lock, txid, vout }) {
  if (lock !== undefined && lock !== null && lock !== "") {
    const m = OUTPOINT_RE.exec(String(lock).trim());
    if (!m) throw btcError("lock must be TXID:VOUT (64 hex chars, colon, non-negative integer)", { status: 400 });
    const parsedTxid = m[1].toLowerCase();
    const parsedVout = Number(m[2]);
    if (!Number.isSafeInteger(parsedVout) || parsedVout < 0) {
      throw btcError("lock vout must be a non-negative integer", { status: 400 });
    }
    if (txid !== undefined && txid !== null && txid !== "" && String(txid).trim().toLowerCase() !== parsedTxid) {
      throw btcError("txid disagrees with lock", { status: 400 });
    }
    if (vout !== undefined && vout !== null && vout !== "" && Number(vout) !== parsedVout) {
      throw btcError("vout disagrees with lock", { status: 400 });
    }
    return `${parsedTxid}:${parsedVout}`;
  }
  if (txid !== undefined && txid !== null && txid !== "") {
    const m = HEX32_RE.exec(String(txid).trim());
    if (!m) throw btcError("txid must be 64 hex chars", { status: 400 });
    const v = vout === undefined || vout === null || vout === "" ? 0 : Number(vout);
    if (!Number.isSafeInteger(v) || v < 0) {
      throw btcError("vout must be a non-negative integer", { status: 400 });
    }
    return `${m[1].toLowerCase()}:${v}`;
  }
  return null;
}

/**
 * `live.js` status/claim/refund need a lock outpoint. A swap file binds one automatically once `tick --write` has
 * observed the funding (observedOutpoint); before that, the raw CLI text ("missing required --txid") tells a Desktop
 * user nothing. Map exactly that case to a plain, actionable 409 and leave every other error untouched.
 */
function mapMissingLockOutpoint(e, swap, explicitLock) {
  if (explicitLock || (swap && swap.observedOutpoint)) return e;
  if (!e || typeof e.message !== "string" || !/missing required --txid/i.test(e.message)) return e;
  return btcError(
    "No Bitcoin lock outpoint is known for this swap yet. Wait until Bob's lock is broadcast, then run Tick (write) so the swap file records it, or enter the lock outpoint as TXID:VOUT.",
    { status: 409, code: "NO_LOCK_OUTPOINT", maybeSent: false }
  );
}

/**
 * Inspect on-chain Bitcoin HTLC status via `btc/scripts/live.js status` (NEVER passes `--print-secret`).
 */
async function runBtcStatus(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);
  const meta = profileMeta(swap.profile);
  if (!meta.liveJsSupported) {
    throw btcError(`btc/scripts/live.js status only supports btc-signet and btc-mainnet (got ${meta.profile})`, { status: 400 });
  }

  const explorers = validateBtcExplorers({
    apiUrl: params.apiUrl,
    apiFallbackUrl: params.apiFallbackUrl,
    requireDual: meta.network === "mainnet" ? true : params.requireDual === true,
    network: meta.network,
    profile: meta.profile,
  });

  const args = [tools.liveJsPath, "status", "--network", meta.network, "--swap", swapPath];
  const explicitLock = parseOutpointParam({ lock: params.lock, txid: params.txid, vout: params.vout });
  if (explicitLock) {
    args.push("--lock", explicitLock);
  }
  if (explorers.requireDual) args.push("--require-dual");

  const res = await execTool(
    tools.nodePath,
    args,
    {
      toolKind: "liveJs",
      cwd: path.dirname(swapPath),
      btcApiUrl: explorers.primary,
      btcApiFallbackUrl: explorers.fallback === null ? "" : explorers.fallback,
    },
    deps
  );
  let rawStatus;
  try {
    rawStatus = parseJsonToolOutput(res, "live.js status", { urls: explorers.urls });
  } catch (e) {
    throw mapMissingLockOutpoint(e, swap, explicitLock);
  }
  delete rawStatus.preimage;
  delete rawStatus.revealedSecret;
  if (Array.isArray(rawStatus.warnings)) {
    rawStatus.warnings = rawStatus.warnings.map((w) => scrubUrlCreds(w, { urls: explorers.urls }));
  }
  const cleanStatus = secrets.redactDeep(rawStatus);
  if (secrets.hasSecretField(cleanStatus)) {
    throw btcError("Internal guard: secret field leaked from status output", { status: 500 });
  }
  return {
    ok: true,
    network: meta.network,
    status: cleanStatus,
    swap,
  };
}

// ------------------------------------------------------------------ Parano1d & Bitcoin Spend Actions

/**
 * Execute `swap-cli btc claim` (Bob's NOID claim or Alice's post-deadline NOID recovery close).
 * Defaults to dry-run (`send !== true`); when `send === true`, enforces `verifyTypedConfirm`
 * (`claim_noid` for Bob, `refund_noid` for Alice) and propagates `maybeSent: true` on ambiguous outcomes.
 */
async function runBtcClaimNoid(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const swapPath = containBtcSwapPath(params.btcDir || deps.btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);

  const send = params.send === true;
  const confirmKind = swap.role === "alice" ? "refund_noid" : "claim_noid";
  const expectedConfirm = expectedConfirmText(swap, confirmKind);
  if (send) {
    const vc = verifyTypedConfirm(swap, confirmKind, params.typedConfirm);
    if (!vc.ok) {
      throw btcError(vc.why, { status: 400, code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
    }
  }

  const meta = profileMeta(swap.profile);
  const isMainnet = meta.profile === "btc-mainnet";
  const allowSingleNode = params.allowSingleNode === true || params.singleNodeOk === true;
  const allowPlainHttp = params.allowPlainHttp === true;
  if (isMainnet && allowSingleNode) {
    throw btcError("btc-mainnet forbids single-node override (--single-node-ok)", { status: 400 });
  }
  if (isMainnet && allowPlainHttp) {
    throw btcError("btc-mainnet forbids --allow-plain-http", { status: 400 });
  }
  const args = ["btc", "claim", "--swap", swapPath];
  const allUrls = [];

  if (params.noidFixture && deps.allowFixturePaths === true) {
    if (send) {
      throw btcError("Fixtures cannot be used with --submit", { status: 400 });
    }
    args.push("--noid-fixture", path.resolve(String(params.noidFixture)));
    if (params.noidFixture2) {
      args.push("--noid-fixture-2", path.resolve(String(params.noidFixture2)));
    } else if (isMainnet) {
      throw btcError("btc-mainnet requires 2 distinct Parano1d sources", { status: 400 });
    } else if (meta.requiresDualNode || allowSingleNode) {
      args.push("--single-node-ok");
    }
  } else {
    const noidList = validateRpcPair({
      profile: swap.profile,
      rpc: params.noidRpc,
      rpc2: params.noidRpc2,
      allowSingleNode,
      allowPlainHttp,
      label: "Parano1d",
    });
    args.push("--noid-rpc", noidList.urls[0]);
    if (noidList.urls[1]) args.push("--noid-rpc-2", noidList.urls[1]);
    if (noidList.singleNode && !isMainnet) args.push("--single-node-ok");
    allUrls.push(...noidList.urls);

    if (Array.isArray(params.submitRpcs)) {
      for (const sr of params.submitRpcs) {
        const clean = validateOneRpcUrl(sr, allowPlainHttp, { profile: swap.profile });
        allUrls.push(clean);
        args.push("--submit-rpc", clean);
      }
    }
    if (allUrls.some((u) => u.toLowerCase().startsWith("https://"))) {
      args.push("--transport", "curl");
      if (tools.curlPath) args.push("--curl-path", tools.curlPath);
    }
    if (allowPlainHttp && !isMainnet) args.push("--allow-plain-http");
  }

  if (params.fee !== undefined && params.fee !== null && params.fee !== "") {
    if (!POS_UINT_RE.test(String(params.fee))) throw btcError("fee must be a positive integer", { status: 400 });
    args.push("--fee", String(params.fee));
  }
  if (params.to !== undefined && params.to !== null && params.to !== "") {
    const toAddr = assertValidNoidAddress(params.to, "to");
    args.push("--to", toAddr);
  }
  if (params.ignoreRotationGuard === true) args.push("--ignore-rotation-guard");

  if (send && typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action: confirmKind });
  }

  let passphrase;
  if (swap.role === "alice") {
    const walletPath = params.walletPath || deps.walletPath;
    if (walletPath) {
      const resolvedWallet = assertValidWalletFile(walletPath, fsMod);
      args.push("--wallet", resolvedWallet);
    } else if (!swap.hasSealedWallet) {
      throw btcError(
        "Alice NOID refund requires a configured server-side walletPath or a sealed wallet inside the swap file",
        { status: 400 }
      );
    }
    passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action: confirmKind });
    args.push("--passphrase-env", "SWAP_PASSPHRASE");
  }

  args.push(send ? "--submit" : "--dry-run");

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
    throw btcError(`swap-cli btc claim could not be started: ${scrubUrlCreds(res.error.message || res.error, scrubOpts)}`, {
      status: 500,
      maybeSent: false,
    });
  }
  if (res.timedOut) {
    throw btcError("swap-cli btc claim timed out", {
      status: 504,
      maybeSent: send,
    });
  }
  if (res.code !== 0) {
    let maybeSent = false;
    if (send) {
      try {
        const parsedOut = JSON.parse(String(res.stdout || "").trim());
        if (parsedOut && typeof parsedOut === "object" && parsedOut.maybe_sent === true) {
          maybeSent = true;
        }
      } catch {
        // stdout not JSON
      }
      if (!maybeSent && /maybe_sent\s*[:=]\s*true/i.test(`${res.stderr || ""}\n${res.stdout || ""}`)) {
        maybeSent = true;
      }
    }
    const detail = scrubUrlCreds(res.stderr || res.stdout || `exit ${res.code}`, scrubOpts);
    throw btcError(`swap-cli btc claim failed (exit ${res.code}): ${detail}`, {
      status: 400,
      ...(maybeSent ? { maybeSent: true } : {}),
    });
  }

  const result = parseJsonToolOutput(res, "swap-cli btc claim", scrubOpts);
  if (Array.isArray(result.warnings)) {
    result.warnings = result.warnings.map((w) => scrubUrlCreds(w, scrubOpts));
  }
  const cleanResult = secrets.redactDeep(result);
  if (secrets.hasSecretField(cleanResult)) {
    throw btcError("Internal guard: secret field leaked from btc claim output", { status: 500 });
  }
  return {
    ok: true,
    action: "claim_noid",
    confirmKind,
    dryRun: !send,
    sent: Boolean(cleanResult.submitted),
    maybeSent: Boolean(cleanResult.maybe_sent),
    expectedConfirm,
    result: cleanResult,
    swap: send ? readBtcSwapPublic(swapPath, { fs: fsMod }) : swap,
  };
}

function assertPendingIntentCompatible(swap, action, expectedIntentKind) {
  const pi = swap.pendingIntent;
  if (!pi) return;
  if (pi.kind !== expectedIntentKind) {
    throw btcError(
      `Swap "${swap.id}" already has pending_intent "${pi.kind}" (expected "${expectedIntentKind}" for "${action}"); resolve via Tick --write or clear pending_intent explicitly before sending.`,
      { status: 409, code: "PENDING_INTENT_CONFLICT", maybeSent: false }
    );
  }
}

function sanitizeLiveHtlcResult(parsed, action, scrubOpts) {
  const copy = { ...parsed };
  delete copy.preimage;
  delete copy.revealedSecret;
  // CRITICAL: ALWAYS withhold raw signed transaction hex across ALL HTLC actions
  // (`lock`, `claim`, `refund` — both dry-run and live send):
  //   - `claim.hex` carries the raw 32-byte swap secret in witness item 2.
  //   - `lock.hex` / `refund.hex` from dry-run would otherwise act as an out-of-band
  //     signing oracle bypassing `typedConfirm`, `pending_intent`, and `.lock-sent`.
  delete copy.hex;
  delete copy.rawTx;
  copy.hexWithheld = true;
  if (Array.isArray(copy.warnings)) {
    copy.warnings = copy.warnings.map((w) => scrubUrlCreds(w, scrubOpts));
  }
  const clean = secrets.redactDeep(copy);
  if (secrets.hasSecretField(clean)) {
    throw btcError("Internal guard: secret field leaked from Bitcoin HTLC action output", { status: 500 });
  }
  return clean;
}

/**
 * Execute `btc/scripts/live.js lock | claim | refund`.
 *
 * Security invariants:
 *   - Dry-run by default (`send !== true`); `send === true` enforces `verifyTypedConfirm`,
 *     Mainnet fail-closed guard, and automatic `swap-cli btc intent set` (`lock_btc`, `reveal_btc`,
 *     `refund_btc`) before broadcast (reusing matching intent, refusing conflicting intent with
 *     `409 PENDING_INTENT_CONFLICT`).
 *   - `keyFile` strictly contained inside `btcDir`, refusing symlinks and non-`0600` POSIX modes.
 *   - For `claim`: streams `swap-cli btc secret` Buffer chunks (immediately zero-filled) into a
 *     `0600` temp file in a `0700` temp dir, passes `--secret-file`, NEVER puts `SWAP_PASSPHRASE`
 *     in `live.js` env, NEVER returns/logs raw `claim.hex`, and zero-overwrites + fsyncs + unlinks
 *     + rmdirs in `finally` plus process exit fallback.
 */
async function runBtcHtlcAction(params, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  const btcDir = params.btcDir || deps.btcDir;
  const action = String(params.action || "").trim().toLowerCase();
  if (!BTC_HTLC_ACTIONS.includes(action)) {
    throw btcError(`Unsupported Bitcoin HTLC action "${stripControlChars(params.action)}"`, { status: 400 });
  }

  const swapPath = containBtcSwapPath(btcDir, params.id, { mustExist: true, fs: fsMod });
  const swap = readBtcSwapPublic(swapPath, { fs: fsMod });
  assertBtcMainnetFailClosed(swap.profile);
  const meta = profileMeta(swap.profile);
  const isMainnet = meta.network === "mainnet";
  if (!meta.liveJsSupported) {
    throw btcError(`btc/scripts/live.js ${action} only supports btc-signet and btc-mainnet (got ${meta.profile})`, { status: 400 });
  }

  const expectedRole = action === "claim" ? "alice" : "bob";
  if (swap.role !== expectedRole) {
    throw btcError(`Action "${action}" requires a "${expectedRole}" swap file, got "${swap.role}"`, { status: 400 });
  }
  // Defense-in-depth Mainnet static flag guards before verdict/process checks.
  if (isMainnet) {
    if (params.allowNoIntent === true) {
      throw btcError("btc-mainnet forbids --allow-no-intent (post-broadcast RBF handles replacement automatically)", {
        status: 400,
      });
    }
    if (action === "claim" && params.allowUnconfirmed === true) {
      throw btcError("btc-mainnet forbids --allow-unconfirmed on claim", { status: 400 });
    }
    if (action === "claim" && params.ignoreCutoff === true) {
      throw btcError("btc-mainnet forbids --ignore-cutoff on claim", { status: 400 });
    }
    if (action === "lock" && params.allowSmallLock === true) {
      throw btcError("btc-mainnet forbids --allow-small-lock on lock", { status: 400 });
    }
  }

  if (action === "lock") {
    const primaryNoidParam = Array.isArray(params.noidRpc) ? params.noidRpc[0] : params.noidRpc;
    if (params.remoteNoid === true || (typeof primaryNoidParam === "string" && NR.isRemoteNoidUrl(primaryNoidParam))) {
      assertBtcSwapWithinRemoteCaps(swap);
    }
    const nowSec = typeof deps.now === "function" ? Math.floor(deps.now() / 1000) : Math.floor(Date.now() / 1000);
    const isPostLockRbf = params.replace === true && swap.phase === "btc_locked";
    if (!isPostLockRbf) {
      // P0-2 (Claude 03:C-2, 03:M-1, AG B-H3): Fail closed on BOTH preview and send unless a fresh
      // engine verdict explicitly approved `lock_btc` with zero blockers.
      const lv = evaluateLockVerdict(swap.lastVerdict, "lock_btc", {
        nowSec,
        maxAgeSecs: BTC_VERDICT_MAX_AGE_SECS,
      });
      if (!lv.ok) {
        throw btcError(lv.reason, {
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
        throw btcError(
          `Refusing BTC lock: Parano1d tip ${swap.lastVerdict.noidTip} exceeds lock_by_height ${swap.lockByHeight} ((I1) violated)`,
          { status: 409, code: "LOCK_BY_EXCEEDED", maybeSent: false }
        );
      }
    } else if (
      swap.lockByHeight !== null &&
      swap.lastVerdict &&
      swap.lastVerdict.noidTip !== null &&
      swap.lastVerdict.noidTip > swap.lockByHeight
    ) {
      throw btcError(
        `Refusing BTC lock --replace: Parano1d tip ${swap.lastVerdict.noidTip} exceeds lock_by_height ${swap.lockByHeight} ((I1) violated)`,
        { status: 409, code: "LOCK_BY_EXCEEDED", maybeSent: false }
      );
    }
  }

  const send = params.send === true;
  const expectedConfirm = expectedConfirmText(swap, action);
  if (send) {
    const vc = verifyTypedConfirm(swap, action, params.typedConfirm);
    if (!vc.ok) {
      throw btcError(vc.why, { status: 400, code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
    }
  }

  const wifPath = containWifKeyPath(btcDir, params.keyFile, { mustExist: true, fs: fsMod });

  let toAddress = null;
  if (action === "claim" || action === "refund") {
    const toCheck = btcInvitation.validateBtcAddress(params.to, meta.network);
    if (!toCheck.ok) {
      throw btcError(`Invalid --to ${meta.network} address: ${toCheck.reason}`, {
        status: toCheck.code === "MAINNET_DISABLED" ? 409 : 400,
        code: toCheck.code,
      });
    }
    toAddress = toCheck.address;
  } else if (params.to !== undefined && params.to !== null && params.to !== "") {
    throw btcError("--to is only valid for claim and refund", { status: 400 });
  }

  const explorers = validateBtcExplorers({
    apiUrl: params.apiUrl,
    apiFallbackUrl: params.apiFallbackUrl,
    requireDual: isMainnet ? true : params.requireDual === true,
    network: meta.network,
    profile: meta.profile,
  });
  const fees = validateFeeRateOptions({
    feeRate: params.feeRate,
    maxFeeRate: params.maxFeeRate,
    network: meta.network,
    profile: meta.profile,
  });

  const baseLiveArgs = [
    action,
    "--network",
    meta.network,
    "--swap",
    swapPath,
    "--key-file",
    wifPath,
    "--max-fee-rate",
    String(fees.maxFeeRate),
  ];
  if (fees.feeRate !== null) baseLiveArgs.push("--fee-rate", String(fees.feeRate));
  if (explorers.requireDual) baseLiveArgs.push("--require-dual");
  if (params.allowNoIntent === true) baseLiveArgs.push("--allow-no-intent");
  if (params.replace === true) baseLiveArgs.push("--replace");
  if (params.allowUnconfirmed === true) baseLiveArgs.push("--allow-unconfirmed");

  if (action === "lock") {
    if (params.allowSmallLock === true) baseLiveArgs.push("--allow-small-lock");
    if (params.replace === true && params.txid !== undefined && params.txid !== null && params.txid !== "") {
      const m = HEX32_RE.exec(String(params.txid).trim());
      if (!m) throw btcError("txid must be 64 hex chars", { status: 400 });
      baseLiveArgs.push("--txid", m[1].toLowerCase());
    }
  } else {
    baseLiveArgs.push("--to", toAddress);
    const explicitLock = parseOutpointParam({ lock: params.lock, txid: params.txid, vout: params.vout });
    if (explicitLock) baseLiveArgs.push("--lock", explicitLock);
    if (action === "claim") {
      if (params.ignoreCutoff === true) baseLiveArgs.push("--ignore-cutoff");
      if (params.minConfirmations !== undefined && params.minConfirmations !== null && params.minConfirmations !== "") {
        const mc = Number(String(params.minConfirmations).trim());
        if (!Number.isSafeInteger(mc) || mc < 1 || mc > 100) {
          throw btcError("min_confirmations must be an integer in 1..100", { status: 400 });
        }
        if (isMainnet && mc < 3) {
          throw btcError("btc-mainnet requires min_confirmations >= 3 on claim", { status: 400 });
        }
        baseLiveArgs.push("--min-confirmations", String(mc));
      }
    }
  }

  const expectedIntentKind = ACTION_TO_INTENT_KIND[action];
  if (send && params.allowNoIntent !== true && swap.pendingIntent) {
    assertPendingIntentCompatible(swap, action, expectedIntentKind);
  }

  if (typeof deps.checkFolderGuard === "function") {
    await deps.checkFolderGuard(path.dirname(swapPath), { swapId: swap.id, action, send });
  }

  let passphrase;
  if (action === "claim") {
    passphrase = await resolvePassphrase(deps, { swapId: swap.id, swapPath, role: swap.role, action });
  }

  const scrubOpts = { urls: explorers.urls, secrets: passphrase ? [passphrase] : [] };
  const liveEnvOpts = {
    toolKind: "liveJs",
    cwd: path.dirname(swapPath),
    btcApiUrl: explorers.primary,
    btcApiFallbackUrl: explorers.fallback === null ? "" : explorers.fallback,
  };

  let tmpSecDir = null;
  let secretFile = null;
  let secretFd = null;
  let trackedSecretEntry = null;

  try {
    if (action === "claim") {
      tmpSecDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "noid-btc-sec-"));
      if (typeof fsMod.chmodSync === "function") fsMod.chmodSync(tmpSecDir, 0o700);
      secretFile = path.join(tmpSecDir, "secret.hex");
      secretFd = fsMod.openSync(secretFile, "wx", 0o600);
      if (typeof fsMod.fchmodSync === "function") fsMod.fchmodSync(secretFd, 0o600);

      trackedSecretEntry = { secretFile, tmpDir: tmpSecDir, fd: secretFd, fsMod };
      ACTIVE_TEMP_SECRET_FILES.add(trackedSecretEntry);
      ensureExitSecretCleanupHook();

      await writeBtcSecretToFdFromCli({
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

    const isPostBroadcastRbf =
      params.replace === true &&
      ((action === "claim" && swap.phase === "btc_claimed") ||
        (action === "lock" && swap.phase === "btc_locked"));
    const extraLiveSendArgs = [];

    if (send && isPostBroadcastRbf) {
      // Post-broadcast RBF replacement (`lock --replace` in `btc_locked` or `claim --replace` in `btc_claimed`):
      // `swap-cli` forbids recording a new `pending_intent` in these phases, so dry-run first and verify
      // `bip125.replaces` proves an active pending RBF mempool tx before passing `--allow-no-intent --send`.
      const dryRes = await execTool(tools.nodePath, [tools.liveJsPath, ...baseLiveArgs], liveEnvOpts, deps);
      const dryParsed = parseJsonToolOutput(dryRes, `live.js ${action} (pre-replace dry-run)`, {
        ...scrubOpts,
        suppressStdoutOnError: action === "claim",
      });
      delete dryParsed.hex;
      delete dryParsed.rawTx;
      if (
        !dryParsed ||
        !dryParsed.bip125 ||
        typeof dryParsed.bip125.replaces !== "string" ||
        !/^[0-9a-f]{64}$/i.test(dryParsed.bip125.replaces)
      ) {
        throw btcError(
          `Refusing --replace in phase "${swap.phase}": dry-run did not verify a pending BIP-125 replacement tx (bip125.replaces missing)`,
          { status: 409, code: "RBF_TARGET_UNVERIFIED", maybeSent: false }
        );
      }
      if (!baseLiveArgs.includes("--allow-no-intent")) {
        extraLiveSendArgs.push("--allow-no-intent");
      }
    } else if (send && params.allowNoIntent !== true && !swap.pendingIntent) {
      // Automatically record matching `pending_intent` via `swap-cli btc intent set` before `--send`
      // if none is set yet (unless `--allow-no-intent` was explicitly passed).
      const dryRes = await execTool(tools.nodePath, [tools.liveJsPath, ...baseLiveArgs], liveEnvOpts, deps);
      const dryParsed = parseJsonToolOutput(dryRes, `live.js ${action} (pre-intent dry-run)`, {
        ...scrubOpts,
        suppressStdoutOnError: action === "claim",
      });
      delete dryParsed.hex;
      delete dryParsed.rawTx;
      const note =
        typeof dryParsed.txid === "string" && /^[0-9a-f]{64}$/i.test(dryParsed.txid)
          ? `txid:${dryParsed.txid.toLowerCase()}`
          : undefined;
      await runBtcIntentSet(
        {
          btcDir,
          id: swap.id,
          kind: expectedIntentKind,
          note,
        },
        deps
      );
    }

    const finalArgs = send
      ? [tools.liveJsPath, ...baseLiveArgs, ...extraLiveSendArgs, "--send"]
      : [tools.liveJsPath, ...baseLiveArgs];
    const finalRes = await execTool(tools.nodePath, finalArgs, liveEnvOpts, deps);
    if (finalRes.timedOut) {
      throw btcError(`live.js ${action} timed out`, { status: 504, maybeSent: send });
    }
    if (finalRes.error) {
      throw btcError(
        `live.js ${action} could not be started: ${scrubUrlCreds(finalRes.error.message || finalRes.error, scrubOpts)}`,
        { status: 500, maybeSent: false }
      );
    }
    if (finalRes.code !== 0) {
      const rawErr = finalRes.stderr || (action === "claim" ? "" : finalRes.stdout) || `exit ${finalRes.code}`;
      const detail = scrubUrlCreds(rawErr, scrubOpts);
      const failure = btcError(`live.js ${action} failed (exit ${finalRes.code}): ${detail}`, {
        status: 400,
        maybeSent: send,
      });
      // Only claim and refund spend an existing lock outpoint; for `lock --replace` a missing --txid means the funding to replace, not this.
      throw action === "lock" ? failure : mapMissingLockOutpoint(failure, swap, Boolean(params.lock || params.txid));
    }

    const parsed = parseJsonToolOutput(finalRes, `live.js ${action}`, {
      ...scrubOpts,
      suppressStdoutOnError: action === "claim",
    });
    const cleanResult = sanitizeLiveHtlcResult(parsed, action, scrubOpts);
    const latestSwap = send ? readBtcSwapPublic(swapPath, { fs: fsMod }) : swap;

    return {
      ok: true,
      network: meta.network,
      action,
      confirmKind: action,
      dryRun: !send,
      sent: Boolean(cleanResult.sent),
      expectedConfirm,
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

function getCapabilities(btcDir, deps = {}) {
  const fsMod = deps.fs || fs;
  const tools = resolveToolPaths(deps);
  let swapList = { swaps: [], count: 0, dir: null };
  let btcDirExists = false;
  if (btcDir) {
    try {
      swapList = listBtcSwaps(btcDir, { fs: fsMod });
      btcDirExists = true;
    } catch (e) {
      if (!e || e.status !== 404) throw e;
    }
  }

  const profiles = {};
  for (const p of BTC_PROFILES) {
    const meta = PROFILE_META[p];
    const netSpec = btcInvitation.BTC_NETWORK_SPECS[meta.network];
    profiles[p] = {
      profile: p,
      network: meta.network,
      genesisHash: netSpec.genesisHash,
      bech32Hrp: netSpec.bech32Hrp,
      p2wshPrefix: netSpec.p2wshPrefix,
      mainnetBlocked: p === "btc-mainnet" && !BTC_MAINNET_ENABLED,
      requiresDualNode: meta.requiresDualNode,
      liveJsSupported: meta.liveJsSupported,
      dOffset: netSpec.dOffset,
      tBOffsetBlocks: netSpec.tBOffsetBlocks,
      kRefund: netSpec.kRefund,
      aliceCutoffBlocks: netSpec.aliceCutoffBlocks,
      minConfirmations: netSpec.minConfirmations,
      minLockSats: netSpec.minLockSats.toString(),
      maxLockSats: netSpec.maxLockSats.toString(),
      minLockBtc: btcInvitation.formatSatsToBtc(netSpec.minLockSats),
      maxLockBtc: btcInvitation.formatSatsToBtc(netSpec.maxLockSats),
      defaultPrimaryExplorer: p === "btc-mainnet" ? MAINNET_PRIMARY_EXPLORER : p === "btc-signet" ? DEFAULT_PRIMARY_EXPLORER : null,
      defaultFallbackExplorer: p === "btc-mainnet" ? MAINNET_FALLBACK_EXPLORER : p === "btc-signet" ? DEFAULT_FALLBACK_EXPLORER : null,
      defaultMaxFeeRate: p === "btc-mainnet" ? MAINNET_DEFAULT_MAX_FEE_RATE : DEFAULT_MAX_FEE_RATE,
      minNoid: formatUnits(netSpec.minNoidMicro, 6),
      maxNoid: formatUnits(netSpec.maxNoidMicro, 6),
    };
  }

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
      passphraseStatus = { ready: true, mode: "provider", reason: null };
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
    mainnetEnabled: BTC_MAINNET_ENABLED,
    mainnetBlocked: !BTC_MAINNET_ENABLED,
    equivImageId: EQUIV_IMAGE_ID_HEX,
    defaultPrimaryExplorer: DEFAULT_PRIMARY_EXPLORER,
    defaultFallbackExplorer: DEFAULT_FALLBACK_EXPLORER,
    mainnetPrimaryExplorer: MAINNET_PRIMARY_EXPLORER,
    mainnetFallbackExplorer: MAINNET_FALLBACK_EXPLORER,
    minFeeRate: MIN_FEE_RATE,
    defaultMaxFeeRate: DEFAULT_MAX_FEE_RATE,
    mainnetDefaultMaxFeeRate: MAINNET_DEFAULT_MAX_FEE_RATE,
    maxFeeRate: MAX_FEE_RATE,
    profiles,
    tools: {
      swapCliAvailable: isFile(tools.swapCliPath),
      liveJsAvailable: isFile(tools.liveJsPath),
      equivProveAvailable: isFile(tools.equivProvePath),
    },
    swaps: swapList.swaps,
    count: swapList.count,
    btcDirExists,
    btcDirConfigured: Boolean(btcDir),
    walletConfigured: Boolean(deps.walletPath),
    passphraseReady: Boolean(passphraseStatus.ready),
    passphraseStatus,
    programMode: Boolean(deps.programMode),
  };
}

function createBtcOps(deps = {}) {
  const btcDir = deps.btcDir;
  const withBtcDir = (p = {}) => ({ ...p, btcDir: p.btcDir || btcDir });
  return {
    BTC_MAINNET_ENABLED,
    EQUIV_IMAGE_ID_HEX,
    BTC_PROFILES,
    DEFAULT_PRIMARY_EXPLORER,
    DEFAULT_FALLBACK_EXPLORER,
    MAINNET_PRIMARY_EXPLORER,
    MAINNET_FALLBACK_EXPLORER,
    DEFAULT_MAX_FEE_RATE,
    MAINNET_DEFAULT_MAX_FEE_RATE,
    containBtcSwapPath: (idOrFile, opts) => containBtcSwapPath(btcDir, idOrFile, { fs: deps.fs, ...(opts || {}) }),
    containSiblingFile: (stem, suffix) => containSiblingFile(assertPlainDirectory(btcDir, "btcDir", deps.fs || fs), stem, suffix, deps.fs || fs),
    containWifKeyPath: (keyFile, opts) => containWifKeyPath(btcDir, keyFile, { fs: deps.fs, ...(opts || {}) }),
    scrubUrlCreds,
    stripControlChars,
    readBtcSwapPublic: (filePath) => readBtcSwapPublic(filePath, { fs: deps.fs }),
    parseDecimalToUnits,
    formatUnits,
    expectedConfirmText,
    verifyTypedConfirm,
    parseBtcInvitationInput,
    buildAndEncodeBtcInvitation,
    listBtcSwaps: (config) => listBtcSwaps(btcDir, { fs: deps.fs, ...(config || {}) }),
    getCapabilities: () => getCapabilities(btcDir, deps),
    getSwap: (id) => {
      const p = containBtcSwapPath(btcDir, id, { mustExist: true, fs: deps.fs });
      return readBtcSwapPublic(p, { fs: deps.fs });
    },
    runBtcTip: (params) => runBtcTip(params, deps),
    keygenBtcWif: (params) => keygenBtcWif(withBtcDir(params), deps),
    createBtcSwap: (params) => createBtcSwap(withBtcDir(params), deps),
    runBtcVerifyEquiv: (params) => runBtcVerifyEquiv(withBtcDir(params), deps),
    runBtcIntentSet: (params) => runBtcIntentSet(withBtcDir(params), deps),
    runBtcIntentClear: (params) => runBtcIntentClear(withBtcDir(params), deps),
    runBtcTick: (params) => runBtcTick(withBtcDir(params), deps),
    runBtcStatus: (params) => runBtcStatus(withBtcDir(params), deps),
    runBtcClaimNoid: (params) => runBtcClaimNoid(withBtcDir(params), deps),
    runBtcHtlcAction: (params) => runBtcHtlcAction(withBtcDir(params), deps),
  };
}

module.exports = {
  // Constants
  BTC_MAINNET_ENABLED,
  EQUIV_IMAGE_ID_HEX,
  DEFAULT_PRIMARY_EXPLORER,
  DEFAULT_FALLBACK_EXPLORER,
  MAINNET_PRIMARY_EXPLORER,
  MAINNET_FALLBACK_EXPLORER,
  MIN_FEE_RATE,
  DEFAULT_MAX_FEE_RATE,
  MAINNET_DEFAULT_MAX_FEE_RATE,
  MAX_FEE_RATE,
  DEFAULT_FEE_ESTIMATE_MICRONOID,
  BTC_PROFILES,
  BTC_HTLC_ACTIONS,
  BTC_ALL_ACTIONS,
  BTC_CONFIRM_KINDS,
  BTC_INTENT_KINDS,
  BTC_PHASES,
  BTC_VERDICT_MAX_AGE_SECS,

  // Containment, sanitization & decimals
  sanitizeLastVerdict,
  evaluateLockVerdict,
  containBtcSwapPath,
  containSiblingFile,
  containWifKeyPath,
  scrubUrlCreds,
  scrubLocalPaths,
  scrubOsPaths,
  resolveDefaultEquivProve,
  stripControlChars,
  readBtcSwapPublic,
  parseDecimalToUnits,
  formatUnits,
  assertBtcMainnetFailClosed,
  validateBtcExplorerUrl,
  validateSignetExplorerUrl,
  validateBtcExplorers,
  validateFeeRateOptions,
  validateRpcPair,

  // Confirmations
  expectedConfirmText,
  verifyTypedConfirm,

  // Invitations
  parseBtcInvitationInput,
  buildAndEncodeBtcInvitation,

  // Discovery & runners
  listBtcSwaps,
  getCapabilities,
  runBtcTip,
  keygenBtcWif,
  createBtcSwap,
  runBtcVerifyEquiv,
  runBtcIntentSet,
  runBtcIntentClear,
  runBtcTick,
  runBtcStatus,
  runBtcClaimNoid,
  runBtcHtlcAction,

  // Process helpers (exported for unit tests)
  isBtcSwapPreLock,
  assertBtcSwapWithinRemoteCaps,
  buildChildEnv,
  runSpawnCaptured,
  ACTIVE_TEMP_SECRET_FILES,

  // Factory
  createBtcOps,
};
