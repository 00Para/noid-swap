"use strict";
/*
 * Modular HTTP API route handlers for the Two-Sided Orderbook (`/api/orderbook/*`).
 *
 * Zero external dependencies: uses only Node.js built-ins + `./orderbook` + `./orderbook-view`.
 * Designed to sit strictly behind `server.js`'s loopback Host guard, `x-swap-token` auth,
 * `crossSiteRead` / Origin guard, `application/json` check, and per-route body size limits.
 *
 * Security invariants:
 *   - Every POST body is validated against a strict key allowlist with recursive
 *     prototype-pollution rejection (`__proto__`, `constructor`, `prototype`, symbol keys).
 *   - `dir` on `/post` and `/status` is strictly contained within `defaultDataDir` (rejecting
 *     `..`, null bytes, absolute escapes, and symlink escapes via `fs.lstatSync` + `realpathSync`).
 *   - `assertLock` is checked before every state-mutating `/post` and `/status` call.
 *   - `/status` binds optional `d` to the active sidecar's `d` (matching M-04 in `offerpost`).
 *   - Responses and errors NEVER leak secrets, private keys, stack traces, or raw filesystem paths.
 */

const fs = require("node:fs");
const path = require("node:path");
const ob = require("./orderbook");
const { buildOrderbookView } = require("./orderbook-view");

const ORDERBOOK_BODY_MAX = Object.freeze({
  "/api/orderbook/ingest": 16384,
  "/api/orderbook/preview": 4096,
  "/api/orderbook/post": 4096,
  "/api/orderbook/status": 1024,
});

const ORDERBOOK_POST_PATHS = new Set(Object.keys(ORDERBOOK_BODY_MAX));
const MAX_INGEST_BATCH = 10;
const WARN_BPS_MIN = 50;
const WARN_BPS_MAX = 5000;
const MAX_DIR_LEN = 512;
const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const RAW_PATH_RE = /(?:^|[\s(['":;])(?:\/[^\s)'"\]]{2,}|\\\\[^\s)'"\]]+|[A-Za-z]:[\\/][^\s)'"\]]+)/;

const FORBIDDEN_PROTO_KEY_SET = new Set(["__proto__", "constructor", "prototype"]);

const SNAPSHOT_QUERY_KEYS = new Set(["chain", "network", "asset", "warn_bps"]);
const SNAPSHOT_CHAINS = new Set(["eth", "base", "arbitrum", "sol", "btc"]);
const SNAPSHOT_NETWORKS = new Set(["mainnet", "sepolia", "devnet", "localnet", "signet", "regtest"]);
const SNAPSHOT_ASSETS = new Set(["ETH", "USDT", "USDC", "SOL", "BTC"]);
const INGEST_BODY_KEYS = new Set(["event", "events"]);
const PREVIEW_BODY_KEYS = new Set([
  "side",
  "chain",
  "network",
  "asset",
  "noid_micro",
  "quote_units",
  "min_noid_micro",
  "maker_noid",
  "maker_quote_addr",
  "btc_pubkey",
  "btc_address",
  "contract_version",
  "invite",
  "note",
  "mark_taken",
]);
const POST_FLAT_BODY_KEYS = new Set([...PREVIEW_BODY_KEYS, "dir", "confirm"]);
const POST_NESTED_BODY_KEYS = new Set(["dir", "confirm", "order"]);
const STATUS_BODY_KEYS = new Set(["dir", "status", "withdraw", "d", "order_id"]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Recursively check a parsed JSON value for prototype-pollution keys, symbol keys, or excessive depth (fail closed). */
function hasForbiddenKeysDeep(value, depth = 0) {
  if (depth > 16) return true;
  if (value === null || typeof value !== "object") return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKeysDeep(item, depth + 1)) return true;
    }
    return false;
  }
  for (const k of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) return true;
    if (hasForbiddenKeysDeep(value[k], depth + 1)) return true;
  }
  return false;
}

function validateStrictObject(obj, allowedKeys, label) {
  if (!isPlainObject(obj)) {
    return { ok: false, status: 400, error: `${label} must be a JSON object.` };
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    return { ok: false, status: 400, error: `${label} contains disallowed keys.` };
  }
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      return { ok: false, status: 400, error: `${label} contains a forbidden key.` };
    }
    if (!allowedKeys.has(k)) {
      return { ok: false, status: 400, error: `Unexpected field "${ob.sanitizeDisplayText(k, 32)}" in ${label}.` };
    }
  }
  return { ok: true };
}

function sanitizeErrorMessage(msg) {
  if (typeof msg !== "string" || !msg) return "The orderbook request could not be completed.";
  // Strip any accidental POSIX, UNC, or Windows path segments before returning to HTTP callers.
  const cleaned = ob.sanitizeDisplayText(msg, 240);
  if (RAW_PATH_RE.test(cleaned)) {
    return "The orderbook request was refused.";
  }
  return cleaned || "The orderbook request could not be completed.";
}

function errorResponse(err) {
  if (err instanceof ob.OrderbookError) {
    return {
      status: err.status,
      body: { ok: false, error: sanitizeErrorMessage(err.message), code: err.code },
    };
  }
  if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    return {
      status: err.status,
      body: { ok: false, error: sanitizeErrorMessage(err.message) },
    };
  }
  return {
    status: 500,
    body: { ok: false, error: "The orderbook request could not be completed." },
  };
}

// ------------------------------------------------------------------ Directory Containment Guard

function normalizeAllowedRoots(defaultDataDir) {
  const list = Array.isArray(defaultDataDir) ? defaultDataDir : defaultDataDir ? [defaultDataDir] : [];
  const roots = [];
  for (const item of list) {
    if (typeof item !== "string" || !item || item.includes("\0")) continue;
    const resolved = path.resolve(item);
    let real = null;
    try {
      const st = fs.lstatSync(resolved);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        real = fs.realpathSync(resolved);
      }
    } catch {
      real = null;
    }
    roots.push({ resolved, real });
  }
  return roots;
}

function isInsideRoot(targetPath, rootPath) {
  if (targetPath === rootPath) return true;
  const prefix = rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep;
  return targetPath.startsWith(prefix);
}

/**
 * Strictly resolve `rawDir` inside `allowedRoots`, refusing null bytes, `..` traversal,
 * escapes outside `allowedRoots`, and symlink targets pointing outside `allowedRoots`.
 * Never echoes filesystem paths in returned errors.
 *
 * @param {unknown} rawDir
 * @param {string | string[] | null | undefined} defaultDataDir
 * @returns {{ ok: true, dir: string } | { ok: false, status: number, error: string }}
 */
function resolveContainedDir(rawDir, defaultDataDir) {
  const roots = normalizeAllowedRoots(defaultDataDir);
  if (roots.length === 0) {
    return { ok: false, status: 409, error: "Orderbook posting directory is not configured." };
  }
  const primary = roots[0];

  let candidate;
  if (rawDir === undefined || rawDir === null) {
    candidate = primary.resolved;
  } else {
    if (typeof rawDir !== "string" || rawDir.length === 0 || rawDir.length > MAX_DIR_LEN || rawDir.includes("\0")) {
      return { ok: false, status: 400, error: "dir must be a valid directory path." };
    }
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawDir)) {
      return { ok: false, status: 403, error: "Directory traversal is not allowed." };
    }
    candidate = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(primary.resolved, rawDir);
  }

  // First enforce lexical containment against at least one configured root.
  const matchingRoots = roots.filter((r) => isInsideRoot(candidate, r.resolved));
  if (matchingRoots.length === 0) {
    return { ok: false, status: 403, error: "Directory is outside the allowed data folder." };
  }

  // Enforce physical (non-symlink) containment via lstatSync + realpathSync.
  let st;
  try {
    st = fs.lstatSync(candidate);
  } catch {
    return { ok: false, status: 409, error: "Target orderbook directory does not exist." };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, status: 403, error: "Target orderbook path must be a regular directory." };
  }

  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { ok: false, status: 403, error: "Target orderbook directory cannot be verified." };
  }

  const realAllowed = matchingRoots.some((r) => r.real !== null && isInsideRoot(realCandidate, r.real));
  if (!realAllowed) {
    return { ok: false, status: 403, error: "Directory resolves outside the allowed data folder." };
  }
  return { ok: true, dir: realCandidate };
}

// ------------------------------------------------------------------ Reference Price Extraction

async function resolveSnapshotRefPrice(marketRef, { chain, network, asset, now }) {
  if (typeof marketRef !== "function") return null;
  let raw;
  try {
    raw = await marketRef({ chain, network, asset, now });
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  // Allow tests/callers to supply an already-computed positive BigInt refPriceScaled directly.
  if (typeof raw.refPriceScaled === "bigint" && raw.refPriceScaled > 0n) {
    return raw.refPriceScaled;
  }

  // Unwrap `marketfetch` `{ state, ref }` shape if present.
  const refObj = raw.ref && typeof raw.ref === "object" ? raw.ref : raw;
  const solUsd = raw.solUsd !== undefined ? raw.solUsd : refObj.sol_usd;
  const btcUsd = raw.btcUsd !== undefined ? raw.btcUsd : refObj.btc_usd;
  const computed = ob.refPriceFromMarketRef(refObj, {
    asset,
    nowMs: now * 1000,
    ...(solUsd !== undefined ? { solUsd } : {}),
    ...(btcUsd !== undefined ? { btcUsd } : {}),
  });
  if (!computed.ok || computed.stale) return null;
  return computed.refPriceScaled;
}

// ------------------------------------------------------------------ Strict Maker Snapshot Adapter

const MAKER_STALE_AFTER_S = 600;
const MAKER_MAX_QUOTES = 256;
const MAKER_MAX_WITHDRAWS = 256;
const MAKER_MAX_HALT_REASONS = 64;
const MAKER_POSITIVE_INT_RE = /^[1-9][0-9]{0,39}$/;
const MAKER_FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|swap[_-]?key|btc[_-]?key|eth[_-]?key|sol[_-]?key|seed[_-]?hex|seedhex|revealed[_-]?secret/i;

function hasUnsafeMakerValueDeep(value, depth = 0) {
  if (depth > 12) return true;
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") return true;
  if (value === null || typeof value !== "object") return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasUnsafeMakerValueDeep(item, depth + 1)) return true;
    }
    return false;
  }
  if (!isPlainObject(value)) return true;
  for (const k of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k) || MAKER_FORBIDDEN_SECRET_KEY_RE.test(k)) return true;
    if (hasUnsafeMakerValueDeep(value[k], depth + 1)) return true;
  }
  return false;
}

function makeUnavailableMakerSnapshot(reason) {
  return {
    version: 1,
    mode: "dry-run",
    simulated: true,
    halted: true,
    stale: true,
    generated_at: null,
    quotes: [],
    withdraw_quote_ids: [],
    halt_reasons: [sanitizeErrorMessage(reason || "Maker quotes unavailable.")],
  };
}

function projectMakerQuote(q, policyOpts = {}) {
  if (!isPlainObject(q)) return null;
  const quoteId = typeof q.quote_id === "string" ? ob.sanitizeDisplayText(q.quote_id, 128) : "";
  const side = q.side === "buy-noid" || q.side === "sell-noid" ? q.side : null;
  const chain = typeof q.chain === "string" && SNAPSHOT_CHAINS.has(q.chain) ? q.chain : null;
  const network = typeof q.network === "string" && SNAPSHOT_NETWORKS.has(q.network) ? q.network : null;
  const rawAsset = typeof q.asset === "string" ? q.asset.trim().toUpperCase() : "";
  const asset = SNAPSHOT_ASSETS.has(rawAsset) ? rawAsset : null;
  if (!quoteId || !side || !chain || !network || !asset) return null;

  // Enforce orderbook policy fail-closed (drops btc/mainnet, sol/mainnet, non-BTC on btc, BTC on eth/sol, sol/devnet USDT).
  const specRes = ob.resolveOrderSpec(chain, network, asset, policyOpts);
  if (!specRes.ok) return null;
  const { netSpec, assetSpec } = specRes;

  // Strictly validate base-unit amounts (when present) as positive base-10 integer strings within profile floors & caps.
  let noidMicroStr = null;
  if (Object.prototype.hasOwnProperty.call(q, "noid_micro") && q.noid_micro !== undefined) {
    if (typeof q.noid_micro !== "string" || !MAKER_POSITIVE_INT_RE.test(q.noid_micro)) return null;
    const noidVal = BigInt(q.noid_micro);
    if (noidVal < netSpec.minNoidMicro || noidVal > netSpec.maxNoidMicro) return null;
    noidMicroStr = q.noid_micro;
  }
  let quoteUnitsStr = null;
  if (Object.prototype.hasOwnProperty.call(q, "quote_units") && q.quote_units !== undefined) {
    if (typeof q.quote_units !== "string" || !MAKER_POSITIVE_INT_RE.test(q.quote_units)) return null;
    const quoteVal = BigInt(q.quote_units);
    if (quoteVal < assetSpec.minQuoteUnits || quoteVal > assetSpec.maxQuoteUnits) return null;
    quoteUnitsStr = q.quote_units;
  }

  const hasBtcPubkey = Object.prototype.hasOwnProperty.call(q, "btc_pubkey") && q.btc_pubkey !== undefined;
  const hasBtcAddress = Object.prototype.hasOwnProperty.call(q, "btc_address") && q.btc_address !== undefined;
  if (chain !== "btc" && (hasBtcPubkey || hasBtcAddress)) return null;

  let btcPubkey = null;
  let btcAddress = null;
  if (chain === "btc") {
    if (hasBtcPubkey) {
      const pkRes = ob.validateBtcPubkey(q.btc_pubkey);
      if (!pkRes.ok) return null;
      btcPubkey = pkRes.hex;
    }
    if (hasBtcAddress) {
      const addrRes = ob.validateBtcAddress(q.btc_address, network);
      if (!addrRes.ok) return null;
      btcAddress = addrRes.address;
    }
  }

  const out = {
    quote_id: quoteId,
    side,
    chain,
    network,
    asset,
  };
  if (noidMicroStr !== null) out.noid_micro = noidMicroStr;
  if (quoteUnitsStr !== null) out.quote_units = quoteUnitsStr;
  if (typeof q.noid_display === "string") out.noid_display = ob.sanitizeDisplayText(q.noid_display, 48);
  if (typeof q.quote_display === "string") out.quote_display = ob.sanitizeDisplayText(q.quote_display, 48);
  if (typeof q.price_scaled === "string") out.price_scaled = ob.sanitizeDisplayText(q.price_scaled, 48);
  if (typeof q.price_display === "string") out.price_display = ob.sanitizeDisplayText(q.price_display, 64);
  if (typeof q.tier_index === "number" && Number.isInteger(q.tier_index) && q.tier_index >= 0 && q.tier_index < 32) {
    out.tier_index = q.tier_index;
  }
  if (typeof q.tier_usd_cents === "string") out.tier_usd_cents = ob.sanitizeDisplayText(q.tier_usd_cents, 32);
  else if (typeof q.tier_usd_cents === "number" && Number.isSafeInteger(q.tier_usd_cents) && q.tier_usd_cents > 0) {
    out.tier_usd_cents = String(q.tier_usd_cents);
  }
  if (typeof q.eff_price_e8 === "string") out.eff_price_e8 = ob.sanitizeDisplayText(q.eff_price_e8, 32);
  else if (typeof q.eff_price_e8 === "number" && Number.isSafeInteger(q.eff_price_e8) && q.eff_price_e8 > 0) {
    out.eff_price_e8 = String(q.eff_price_e8);
  }
  if (typeof q.expires_at === "number" && Number.isSafeInteger(q.expires_at) && q.expires_at > 0) {
    out.expires_at = q.expires_at;
  }
  if (btcPubkey) out.btc_pubkey = btcPubkey;
  if (btcAddress) out.btc_address = btcAddress;
  return out;
}

/**
 * Strictly sanitize, filter, and project an untrusted or file-read maker quotes snapshot
 * before exposing it on `GET /api/orderbook/snapshot`.
 *
 * - Unwraps `{ ok: true, data }` (from `parseMakerQuotesFile`/`parseMakerQuotesJson`) or accepts a plain object.
 * - Converts `{ ok: false, error/reason }` into a path-redacted halted/stale maker status object.
 * - Rejects arrays, non-plain objects, prototype-pollution keys, secret keys, and BigInt values.
 * - Filters expired quotes (`expires_at <= now`) and filters quotes to `(chain, network, asset)`.
 * - Marks `stale: true` if `raw.stale === true`, `now - generated_at > 600`, or all quotes expired.
 */
function normalizeMakerSnapshot(raw, { now, chain = null, network = null, asset = null, policyOpts = {} } = {}) {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) {
    return makeUnavailableMakerSnapshot("Maker quotes unavailable.");
  }
  if (raw.ok === false) {
    return makeUnavailableMakerSnapshot(raw.error || raw.reason || "Maker quotes unavailable.");
  }
  const doc = raw.ok === true && isPlainObject(raw.data) ? raw.data : raw;
  if (hasUnsafeMakerValueDeep(doc)) {
    return makeUnavailableMakerSnapshot("Maker quotes snapshot rejected.");
  }

  const ts = typeof now === "number" && Number.isSafeInteger(now) ? now : Math.floor(Date.now() / 1000);
  const mode = doc.mode === "live" ? "live" : "dry-run";
  const simulated = typeof doc.simulated === "boolean" ? doc.simulated : mode !== "live";
  if ((mode === "live" && simulated === true) || (mode === "dry-run" && simulated === false)) {
    return makeUnavailableMakerSnapshot("Maker quotes snapshot rejected.");
  }
  const halted = doc.halted === true;
  const generatedAt =
    typeof doc.generated_at === "number" && Number.isSafeInteger(doc.generated_at) && doc.generated_at > 0
      ? doc.generated_at
      : null;

  const rawQuotes = halted ? [] : Array.isArray(doc.quotes) ? doc.quotes.slice(0, MAKER_MAX_QUOTES) : [];
  const unexpiredQuotes = [];
  for (const rawQ of rawQuotes) {
    const q = projectMakerQuote(rawQ, policyOpts);
    if (!q) continue;
    if (q.expires_at !== undefined && q.expires_at <= ts) continue;
    unexpiredQuotes.push(q);
  }

  const filteredQuotes = halted
    ? []
    : unexpiredQuotes.filter((q) => {
        if (chain && q.chain !== chain) return false;
        if (network && q.network !== network) return false;
        if (asset && q.asset !== asset) return false;
        return true;
      });

  const withdrawIds = [];
  if (Array.isArray(doc.withdraw_quote_ids)) {
    const seen = new Set();
    for (const rawId of doc.withdraw_quote_ids.slice(0, MAKER_MAX_WITHDRAWS)) {
      if (typeof rawId !== "string") continue;
      const cleanId = ob.sanitizeDisplayText(rawId, 128);
      if (cleanId && !seen.has(cleanId)) {
        seen.add(cleanId);
        withdrawIds.push(cleanId);
      }
    }
  }

  const haltReasons = [];
  if (Array.isArray(doc.halt_reasons)) {
    for (const r of doc.halt_reasons.slice(0, MAKER_MAX_HALT_REASONS)) {
      if (typeof r !== "string") continue;
      const clean = sanitizeErrorMessage(r);
      if (clean) haltReasons.push(clean);
    }
  }

  const allExpired = rawQuotes.length > 0 && unexpiredQuotes.length === 0;
  const ageStale = generatedAt !== null && ts - generatedAt > MAKER_STALE_AFTER_S;
  const stale = doc.stale === true || ageStale || allExpired;

  return {
    version: 1,
    mode,
    simulated,
    halted,
    stale,
    generated_at: generatedAt,
    quotes: filteredQuotes,
    withdraw_quote_ids: withdrawIds,
    halt_reasons: haltReasons,
  };
}

// ------------------------------------------------------------------ Route Handler Factory

/**
 * Create modular `/api/orderbook/*` GET & POST route handlers backed by a single bounded
 * `createOrderbook()` instance and `createOrderbookPoster(...)`.
 *
 * @param {object} [opts]
 * @param {object} [opts.book] existing `createOrderbook()` instance
 * @param {object} [opts.poster] existing `createOrderbookPoster()` instance
 * @param {(ctx:{chain:string,network:string,asset:string,now:number})=>any} [opts.marketRef]
 * @param {(action:string)=>void} [opts.assertLock]
 * @param {(entry:object)=>void} [opts.auditLog]
 * @param {()=>number} [opts.now] unix seconds clock
 * @param {string | string[] | null} [opts.defaultDataDir] allowed root directory(s) for sidecars
 * @param {object} [opts.pinnedPrograms] devnet/localnet test pins only (mainnet unconditionally fails closed)
 * @param {number} [opts.powBits] mining difficulty for poster (default `MIN_POW_BITS = 18`)
 * @param {number} [opts.minPowBits] verification difficulty for book (default `MIN_POW_BITS = 18`)
 */
function createOrderbookRoutes(opts = {}) {
  const nowS = typeof opts.now === "function" ? opts.now : () => Math.floor(Date.now() / 1000);
  const policyOpts = opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {};

  const book =
    opts.book ||
    ob.createOrderbook({
      now: nowS,
      ...(opts.minPowBits !== undefined ? { minPowBits: opts.minPowBits } : {}),
      ...(opts.pinnedPrograms !== undefined ? { pinnedPrograms: opts.pinnedPrograms } : {}),
    });

  const poster =
    opts.poster ||
    ob.createOrderbookPoster({
      publish: opts.publish || ob.relayPublisher(),
      now: nowS,
      ...(opts.powBits !== undefined ? { powBits: opts.powBits } : {}),
      ...(opts.pinnedPrograms !== undefined ? { pinnedPrograms: opts.pinnedPrograms } : {}),
      ...(opts.allowReplaceClosed === true ? { allowReplaceClosed: true } : {}),
    });

  const marketRef = typeof opts.marketRef === "function" ? opts.marketRef : null;
  const makerQuotes = typeof opts.makerQuotes === "function" ? opts.makerQuotes : null;
  const assertLock = typeof opts.assertLock === "function" ? opts.assertLock : null;
  const auditLog = typeof opts.auditLog === "function" ? opts.auditLog : null;
  // v0.8.0: whether the in-app taker can take a row ({ ok, code } or null): the board shows Take only where the review would accept the offer
  const takeVerdict = typeof opts.takeVerdict === "function" ? opts.takeVerdict : null;
  const defaultDataDir = opts.defaultDataDir ?? null;
  const previewPowBits = opts.powBits !== undefined ? opts.powBits : ob.MIN_POW_BITS;

  function emitAudit(entry) {
    if (!auditLog) return;
    try {
      auditLog(entry);
    } catch {
      /* audit logging failure must never undo or crash an orderbook response */
    }
  }

  /** Handle `GET /api/orderbook/snapshot`. */
  async function handleGet(pathname, searchParams) {
    try {
      if (pathname !== "/api/orderbook/snapshot") {
        return { status: 404, body: { ok: false, error: "not found" } };
      }
      const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams || "");
      const seenParams = new Set();
      for (const k of params.keys()) {
        if (!SNAPSHOT_QUERY_KEYS.has(k)) {
          return {
            status: 400,
            body: { ok: false, error: `Unexpected query parameter "${ob.sanitizeDisplayText(k, 32)}".` },
          };
        }
        if (seenParams.has(k)) {
          return {
            status: 400,
            body: { ok: false, error: `Duplicate query parameter "${ob.sanitizeDisplayText(k, 32)}".` },
          };
        }
        seenParams.add(k);
      }

      const chain = params.get("chain") || null;
      const network = params.get("network") || null;
      const asset = params.get("asset") || null;

      if (chain && !SNAPSHOT_CHAINS.has(chain)) {
        return { status: 400, body: { ok: false, error: "Unsupported chain filter." } };
      }
      if (network && !SNAPSHOT_NETWORKS.has(network)) {
        return { status: 400, body: { ok: false, error: "Unsupported network filter." } };
      }
      if (asset && !SNAPSHOT_ASSETS.has(asset)) {
        return { status: 400, body: { ok: false, error: "Unsupported asset filter." } };
      }

      if (chain && network && asset) {
        const specRes = ob.resolveOrderSpec(chain, network, asset, policyOpts);
        if (!specRes.ok) {
          return {
            status: 409,
            body: { ok: false, error: sanitizeErrorMessage(specRes.why), code: specRes.code },
          };
        }
      } else if (chain === "sol" && network === "mainnet") {
        const specRes = ob.resolveOrderSpec("sol", "mainnet", "SOL", policyOpts);
        if (!specRes.ok) {
          return {
            status: 409,
            body: { ok: false, error: sanitizeErrorMessage(specRes.why), code: specRes.code },
          };
        }
      } else if (chain === "btc" && network === "mainnet") {
        const specRes = ob.resolveOrderSpec("btc", "mainnet", "BTC", policyOpts);
        if (!specRes.ok) {
          return {
            status: 409,
            body: { ok: false, error: sanitizeErrorMessage(specRes.why), code: specRes.code },
          };
        }
      } else if (chain && network) {
        const chainSpec = ob.CHAIN_SPECS[chain];
        if (!chainSpec || !(network in chainSpec.networks)) {
          return {
            status: 409,
            body: { ok: false, error: `Unsupported network "${network}" for chain "${chain}".`, code: "UNSUPPORTED_NETWORK" },
          };
        }
      } else if (chain && asset) {
        const chainSpec = ob.CHAIN_SPECS[chain];
        const supportedOnChain =
          chainSpec &&
          Object.values(chainSpec.networks).some((netSpec) => asset in netSpec.assets);
        if (!supportedOnChain) {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Asset "${asset}" is not supported on chain "${chain}".`,
              code: "UNSUPPORTED_ASSET",
            },
          };
        }
      } else if (network === "signet" || network === "regtest") {
        if (asset && asset !== "BTC") {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Asset "${asset}" is not supported on btc/${network}.`,
              code: "UNSUPPORTED_ASSET",
            },
          };
        }
      } else if (asset === "BTC" && network === "mainnet") {
        const specRes = ob.resolveOrderSpec("btc", "mainnet", "BTC", policyOpts);
        if (!specRes.ok) {
          return {
            status: 409,
            body: { ok: false, error: sanitizeErrorMessage(specRes.why), code: specRes.code },
          };
        }
      }

      let warnBps = ob.DEFAULT_WARN_DEVIATION_BPS;
      const rawWarn = params.get("warn_bps");
      if (rawWarn !== null && rawWarn !== "") {
        if (!/^\d{1,5}$/.test(rawWarn)) {
          return { status: 400, body: { ok: false, error: "warn_bps must be a whole number." } };
        }
        const n = Number(rawWarn);
        warnBps = Math.min(WARN_BPS_MAX, Math.max(WARN_BPS_MIN, n));
      }

      const ts = nowS();
      book.prune(ts);

      const refPriceScaled =
        chain && network && asset
          ? await resolveSnapshotRefPrice(marketRef, { chain, network, asset, now: ts })
          : null;
      const snap = book.snapshot({
        ...(chain ? { chain } : {}),
        ...(network ? { network } : {}),
        ...(asset ? { asset } : {}),
        now: ts,
        ...(refPriceScaled !== null ? { refPriceScaled } : {}),
        warnDeviationBps: warnBps,
      });

      const view = buildOrderbookView(snap, { now: ts });
      if (takeVerdict && view && view.sides) {
        for (const row of [...(view.sides.bids || []), ...(view.sides.asks || [])]) {
          if (!row || row.side !== "sell-noid" || row.has_invite) continue;
          let v = null;
          try {
            v = takeVerdict(row.pubkey, row.d, row.id);
          } catch {
            v = null;
          }
          if (v && typeof v === "object") row.take_v2 = { ok: v.ok === true, code: typeof v.code === "string" ? v.code.slice(0, 40) : null };
        }
      }
      let maker = null;
      if (makerQuotes) {
        try {
          const m = await makerQuotes({ chain, network, asset, now: ts });
          maker = normalizeMakerSnapshot(m, { now: ts, chain, network, asset, policyOpts });
        } catch (err) {
          maker = makeUnavailableMakerSnapshot(err && err.message ? err.message : "Maker quotes unavailable.");
        }
      }

      // Secret-free view of the active sidecar (if any) so the UI panel can re-hydrate Withdraw controls across reloads.
      let activeOrder = null;
      const primaryDir = Array.isArray(defaultDataDir) ? defaultDataDir[0] : defaultDataDir;
      if (typeof primaryDir === "string" && primaryDir && typeof poster.view === "function") {
        try {
          const check = resolveContainedDir(undefined, primaryDir);
          if (check.ok) {
            const v = poster.view(check.dir);
            if (v && !v.expired) activeOrder = v;
          }
        } catch {
          activeOrder = null;
        }
      }

      return { status: 200, body: { ok: true, view, active_order: activeOrder, ...(maker ? { maker } : {}) } };
    } catch (e) {
      return errorResponse(e);
    }
  }

  /** Handle `POST /api/orderbook/{ingest,preview,post,status}`. */
  async function handlePost(pathname, body) {
    try {
      if (!ORDERBOOK_POST_PATHS.has(pathname)) {
        return { status: 404, body: { ok: false, error: "not found" } };
      }
      if (!isPlainObject(body) || hasForbiddenKeysDeep(body)) {
        return { status: 400, body: { ok: false, error: "Body must be a plain JSON object without reserved keys." } };
      }

      // -------------------------------------------------- POST /api/orderbook/ingest
      if (pathname === "/api/orderbook/ingest") {
        const keyCheck = validateStrictObject(body, INGEST_BODY_KEYS, "ingest request");
        if (!keyCheck.ok) return { status: keyCheck.status, body: { ok: false, error: keyCheck.error } };

        const hasSingle = Object.prototype.hasOwnProperty.call(body, "event");
        const hasBatch = Object.prototype.hasOwnProperty.call(body, "events");
        if (hasSingle === hasBatch) {
          return {
            status: 400,
            body: { ok: false, error: 'Body must provide exactly one of "event" or "events".' },
          };
        }

        let events;
        if (hasSingle) {
          events = [body.event];
        } else {
          if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > MAX_INGEST_BATCH) {
            return {
              status: 400,
              body: { ok: false, error: `events must be an array of 1 to ${MAX_INGEST_BATCH} events.` },
            };
          }
          events = body.events;
        }

        const ts = nowS();
        const results = events.map((ev) => {
          const res = book.ingest(ev, { now: ts });
          const rawEvId = ev && typeof ev === "object" && typeof ev.id === "string" ? ev.id : null;
          const evId =
            rawEvId === null
              ? null
              : HEX64_RE.test(rawEvId)
                ? rawEvId
                : ob.sanitizeDisplayText(rawEvId, 64);
          return {
            ok: res.ok === true,
            id: res.ok && res.id ? res.id : evId,
            action: res.ok ? res.action || null : null,
            status: res.ok && res.status ? res.status : null,
            reason: res.ok ? null : sanitizeErrorMessage(res.reason || "rejected"),
          };
        });
        return { status: 200, body: { ok: true, results } };
      }

      // -------------------------------------------------- POST /api/orderbook/preview
      if (pathname === "/api/orderbook/preview") {
        const keyCheck = validateStrictObject(body, PREVIEW_BODY_KEYS, "preview request");
        if (!keyCheck.ok) return { status: keyCheck.status, body: { ok: false, error: keyCheck.error } };
        const pv = ob.previewOrder(body, policyOpts);
        const safePreview = {
          ...pv,
          pow_bits: previewPowBits,
          priceQuoteUnitsPerNoidScaled: pv.priceQuoteUnitsPerNoidScaled.toString(),
        };
        return { status: 200, body: { ok: true, preview: safePreview } };
      }

      // -------------------------------------------------- POST /api/orderbook/post
      if (pathname === "/api/orderbook/post") {
        const hasNested = Object.prototype.hasOwnProperty.call(body, "order");
        const allowed = hasNested ? POST_NESTED_BODY_KEYS : POST_FLAT_BODY_KEYS;
        const keyCheck = validateStrictObject(body, allowed, "post request");
        if (!keyCheck.ok) return { status: keyCheck.status, body: { ok: false, error: keyCheck.error } };

        if (assertLock) assertLock("orderbook-post");

        const dirCheck = resolveContainedDir(body.dir, defaultDataDir);
        if (!dirCheck.ok) return { status: dirCheck.status, body: { ok: false, error: dirCheck.error } };

        let orderInput;
        if (hasNested) {
          const nestedCheck = validateStrictObject(body.order, PREVIEW_BODY_KEYS, "order");
          if (!nestedCheck.ok) return { status: nestedCheck.status, body: { ok: false, error: nestedCheck.error } };
          orderInput = body.order;
        } else {
          orderInput = {};
          for (const k of Object.getOwnPropertyNames(body)) {
            if (k === "dir" || k === "confirm") continue;
            Object.defineProperty(orderInput, k, {
              value: body[k],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }

        const posted = await poster.post({
          dir: dirCheck.dir,
          order: orderInput,
          confirm: body.confirm,
        });

        emitAudit({
          action: "orderbook-post",
          d: posted.d,
          side: posted.side,
          chain: posted.chain,
          network: posted.network,
          asset: posted.asset,
          status: posted.status,
          accepted: posted.accepted,
          total: posted.total,
        });

        return { status: 200, body: { ok: true, posted } };
      }

      // -------------------------------------------------- POST /api/orderbook/status
      if (pathname === "/api/orderbook/status") {
        const keyCheck = validateStrictObject(body, STATUS_BODY_KEYS, "status request");
        if (!keyCheck.ok) return { status: keyCheck.status, body: { ok: false, error: keyCheck.error } };

        if (assertLock) assertLock("orderbook-status");

        const dirCheck = resolveContainedDir(body.dir, defaultDataDir);
        if (!dirCheck.ok) return { status: dirCheck.status, body: { ok: false, error: dirCheck.error } };

        if (body.status !== "taken" && body.status !== "closed" && body.status !== "withdrawn") {
          return { status: 400, body: { ok: false, error: 'status must be "taken", "closed", or "withdrawn".' } };
        }
        if (body.withdraw !== undefined && typeof body.withdraw !== "boolean") {
          return { status: 400, body: { ok: false, error: "withdraw must be a boolean." } };
        }

        const hasD = body.d !== undefined && body.d !== null;
        const hasOrderId = body.order_id !== undefined && body.order_id !== null;
        if (hasD && hasOrderId && body.d !== body.order_id) {
          return { status: 400, body: { ok: false, error: "d and order_id must match when both are provided." } };
        }
        const targetD = hasD ? body.d : hasOrderId ? body.order_id : null;

        // Fast format validation; atomic `old.d === expectedD` check executes inside poster.setStatus's per-dir lock.
        if (targetD !== null && (typeof targetD !== "string" || !HEX32_RE.test(targetD))) {
          return {
            status: 409,
            body: { ok: false, error: "This order is no longer the active order for this directory." },
          };
        }

        const resolvedStatus = body.status === "withdrawn" ? "closed" : body.status;
        const doWithdraw = body.status === "withdrawn" || (resolvedStatus === "closed" && body.withdraw === true);

        const posted = await poster.setStatus({
          dir: dirCheck.dir,
          status: resolvedStatus,
          withdraw: doWithdraw,
          ...(targetD !== null ? { expectedD: targetD } : {}),
        });

        emitAudit({
          action: "orderbook-status",
          d: posted.d,
          side: posted.side,
          chain: posted.chain,
          network: posted.network,
          asset: posted.asset,
          status: posted.status,
          withdraw: doWithdraw,
          accepted: posted.accepted,
          total: posted.total,
        });

        return { status: 200, body: { ok: true, posted } };
      }

      return { status: 404, body: { ok: false, error: "not found" } };
    } catch (e) {
      return errorResponse(e);
    }
  }

  return {
    handleGet,
    handlePost,
    book,
    poster,
  };
}

module.exports = {
  ORDERBOOK_BODY_MAX,
  ORDERBOOK_POST_PATHS,
  MAX_INGEST_BATCH,
  WARN_BPS_MIN,
  WARN_BPS_MAX,
  MAKER_STALE_AFTER_S,
  sanitizeErrorMessage,
  normalizeMakerSnapshot,
  resolveContainedDir,
  createOrderbookRoutes,
};
