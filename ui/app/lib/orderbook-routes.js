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
  "contract_version",
  "invite",
  "note",
  "mark_taken",
]);
const POST_FLAT_BODY_KEYS = new Set([...PREVIEW_BODY_KEYS, "dir", "confirm"]);
const POST_NESTED_BODY_KEYS = new Set(["dir", "confirm", "order"]);
const STATUS_BODY_KEYS = new Set(["dir", "status", "withdraw", "d"]);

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
  const computed = ob.refPriceFromMarketRef(refObj, {
    asset,
    nowMs: now * 1000,
    ...(solUsd !== undefined ? { solUsd } : {}),
  });
  if (!computed.ok || computed.stale) return null;
  return computed.refPriceScaled;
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
    });

  const marketRef = typeof opts.marketRef === "function" ? opts.marketRef : null;
  const assertLock = typeof opts.assertLock === "function" ? opts.assertLock : null;
  const auditLog = typeof opts.auditLog === "function" ? opts.auditLog : null;
  const defaultDataDir = opts.defaultDataDir ?? null;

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

      const chain = params.get("chain");
      const network = params.get("network");
      const asset = params.get("asset");
      if (!chain || !network || !asset) {
        return {
          status: 400,
          body: { ok: false, error: "Query parameters chain, network, and asset are required." },
        };
      }

      const specRes = ob.resolveOrderSpec(chain, network, asset, policyOpts);
      if (!specRes.ok) {
        return {
          status: 409,
          body: { ok: false, error: sanitizeErrorMessage(specRes.why), code: specRes.code },
        };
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

      const refPriceScaled = await resolveSnapshotRefPrice(marketRef, { chain, network, asset, now: ts });
      const snap = book.snapshot({
        chain,
        network,
        asset,
        now: ts,
        ...(refPriceScaled !== null ? { refPriceScaled } : {}),
        warnDeviationBps: warnBps,
      });

      const view = buildOrderbookView(snap, { now: ts });
      return { status: 200, body: { ok: true, view } };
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

        if (body.status !== "taken" && body.status !== "closed") {
          return { status: 400, body: { ok: false, error: 'status must be "taken" or "closed".' } };
        }
        if (body.withdraw !== undefined && typeof body.withdraw !== "boolean") {
          return { status: 400, body: { ok: false, error: "withdraw must be a boolean." } };
        }

        // Bind optional `d` strictly to the active sidecar's `d` (prevents stale/wrong-order cancellation).
        if (body.d !== undefined && body.d !== null) {
          const active = ob.readOrderbookState(dirCheck.dir);
          if (typeof body.d !== "string" || !HEX32_RE.test(body.d) || !active || active.d !== body.d) {
            return {
              status: 409,
              body: { ok: false, error: "This order is no longer the active order for this directory." },
            };
          }
        }

        const posted = await poster.setStatus({
          dir: dirCheck.dir,
          status: body.status,
          withdraw: body.status === "closed" && body.withdraw === true,
        });

        emitAudit({
          action: "orderbook-status",
          d: posted.d,
          side: posted.side,
          chain: posted.chain,
          network: posted.network,
          asset: posted.asset,
          status: posted.status,
          withdraw: body.status === "closed" && body.withdraw === true,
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
  sanitizeErrorMessage,
  resolveContainedDir,
  createOrderbookRoutes,
};
