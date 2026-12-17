"use strict";
/*
 * HTTP / private-scheme route handlers for Solana (`SOL`, `USDC`, `USDT`) swaps.
 *
 * Compatible with both `server.js` (`createServer` & `programRequestHandler`) and
 * standalone route testing. Enforces:
 *   - Recursive prototype-pollution rejection (`__proto__`, `constructor`, `prototype`)
 *   - Secret/passphrase rejection in HTTP request bodies
 *   - Strict per-route key allowlists & type checks (unknown fields -> 400)
 *   - Strict dry-run default on actions (`send: true` requires `typedConfirm` + non-Mainnet)
 *   - Mainnet fail-closed enforcement while `SOL_PINNED_PROGRAMS.mainnet === null`
 *   - CSP, `no-store`, `nosniff`, `same-origin`, `no-referrer` response headers
 */

const crypto = require("node:crypto");
const solOpsModule = require("./sol-ops");
const programsettings = require("./programsettings");
const NR = require("./noidremote");

const DEFAULT_CSP =
  "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HTTP_SECRET_KEYS = new Set([
  "passphrase",
  "password",
  "secret",
  "secret_hex",
  "revealed_secret_hex",
  "revealedsecret",
  "seed",
  "seedhex",
  "seed_hex",
  "mnemonic",
  "private_key",
  "privatekey",
  "privkey",
  "sealed",
  "sealed_secret",
  "master_secret",
  "wallet_secret",
  "wallet_path",
  "walletpath",
]);

const SOL_GET_ROUTES = Object.freeze([
  "/api/sol/state",
  "/api/sol/swaps/:id",
  "/api/sol/swaps/:id/bundle",
  "/api/sol/swaps/:id/autopilot",
]);
const SOL_POST_ROUTES = Object.freeze([
  "/api/sol/invitation/parse",
  "/api/sol/invitation/encode",
  "/api/sol/check-program",
  "/api/sol/swaps/create",
  "/api/sol/swaps/intent",
  "/api/sol/swaps/selftest",
  "/api/sol/swaps/tick",
  "/api/sol/swaps/status",
  "/api/sol/swaps/balance",
  "/api/sol/swaps/noid-balance",
  "/api/sol/swaps/deposit-plan",
  "/api/sol/swaps/action",
  "/api/sol/swaps/sweep",
  "/api/sol/swaps/autopilot/arm",
  "/api/sol/swaps/autopilot/disarm",
  "/api/sol/swaps/autopilot/clear-needs-you",
  "/api/sol/swaps/backup",
]);

const ROUTE_ALLOWLISTS = Object.freeze({
  "/api/sol/invitation/parse": new Set(["code"]),
  "/api/sol/invitation/encode": new Set([
    "profile",
    "network",
    "asset",
    "mint",
    "program",
    "program_id",
    "programId",
    "contract_version",
    "noid_micronoid",
    "noidMicronoid",
    "noid_amount",
    "noidAmount",
    "sol_amount_units",
    "solAmountUnits",
    "sol_amount",
    "solAmount",
    "bob_noid",
    "bobNoid",
    "bob_sol",
    "bobSol",
  ]),
  "/api/sol/check-program": new Set([
    "profile",
    "program_id",
    "programId",
    "rpc",
    "rpc2",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "commitment",
    "genesis_hash",
    "genesisHash",
  ]),
  "/api/sol/swaps/create": new Set([
    "id",
    "role",
    "profile",
    "asset",
    "program_id",
    "programId",
    "alice_receiver",
    "aliceReceiver",
    "bob_sender",
    "bobSender",
    "alice_noid",
    "aliceNoid",
    "bob_noid",
    "bobNoid",
    "amount_micronoid",
    "amountMicronoid",
    "noid_amount",
    "noidAmount",
    "sol_amount_units",
    "solAmountUnits",
    "sol_amount",
    "solAmount",
    "fee_estimate",
    "feeEstimate",
    "h_create",
    "hCreate",
    "timelock",
    "generate_sol_key",
    "generateSolKey",
    "generate_noid_wallet",
    "generateNoidWallet",
    "noid_payout",
    "noidPayout",
    "offer",
    "bundle",
    "bundle_id",
    "bundleId",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "remote_noid",
    "remoteNoid",
    "remote_noid_ack",
    "remoteNoidAck",
    "allow_plain_http",
    "allowPlainHttp",
  ]),
  "/api/sol/swaps/intent": new Set([
    "id",
    "op",
    "kind",
    "lock_id",
    "lockId",
    "escrow_pda",
    "escrowPda",
    "timelock",
    "signature",
    "force",
  ]),
  "/api/sol/swaps/selftest": new Set([
    "id",
    "call_height",
    "callHeight",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "remote_noid",
    "remoteNoid",
    "remote_noid_ack",
    "remoteNoidAck",
    "allow_plain_http",
    "allowPlainHttp",
  ]),
  "/api/sol/swaps/tick": new Set([
    "id",
    "write",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "noid_rpc2_is_remote",
    "noidRpc2IsRemote",
    "sol_rpc",
    "solRpc",
    "sol_rpc_2",
    "solRpc2",
    "sol_rpc2_is_remote",
    "solRpc2IsRemote",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "lock_id",
    "lockId",
    "escrow_pda",
    "escrowPda",
    "closed_by",
    "closedBy",
    "genesis_hash",
    "genesisHash",
  ]),
  "/api/sol/swaps/status": new Set([
    "id",
    "rpc",
    "rpc2",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "commitment",
    "genesis_hash",
    "genesisHash",
    "lock_id",
    "lockId",
    "claim_cutoff_secs",
    "claimCutoffSecs",
  ]),
  "/api/sol/swaps/balance": new Set([
    "id",
    "asset",
    "rpc",
    "rpc2",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "commitment",
    "genesis_hash",
    "genesisHash",
  ]),
  "/api/sol/swaps/noid-balance": new Set([
    "id",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "noid_rpc2_is_remote",
    "noidRpc2IsRemote",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
  ]),
  "/api/sol/swaps/action": new Set([
    "id",
    "action",
    "send",
    "typedConfirm",
    "typed_confirm",
    "rpc",
    "rpc2",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "noid_rpc2_is_remote",
    "noidRpc2IsRemote",
    "submit_rpcs",
    "submitRpcs",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "commitment",
    "genesis_hash",
    "genesisHash",
    "timelock",
    "min_lock_secs",
    "minLockSecs",
    "claim_cutoff_secs",
    "claimCutoffSecs",
    "max_priority_fee",
    "maxPriorityFee",
    "priority_fee",
    "priorityFee",
    "max_attempts",
    "maxAttempts",
    "and_close",
    "andClose",
    "allow_no_intent",
    "allowNoIntent",
    "fee",
    "ignore_rotation_guard",
    "ignoreRotationGuard",
  ]),
  "/api/sol/swaps/sweep": new Set([
    "id",
    "to",
    "asset",
    "close_ata",
    "closeAta",
    "force_sol_with_tokens",
    "forceSolWithTokens",
    "send",
    "typed_confirm",
    "typedConfirm",
    "rpc",
    "rpc2",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "commitment",
    "genesis_hash",
    "genesisHash",
    "priority_fee",
    "priorityFee",
    "max_priority_fee",
    "maxPriorityFee",
  ]),
  "/api/sol/swaps/deposit-plan": new Set([
    "id",
    "sol_rpc",
    "solRpc",
    "sol_rpc_2",
    "solRpc2",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
    "priority_fee",
    "priorityFee",
    "max_priority_fee",
    "maxPriorityFee",
  ]),
  "/api/sol/swaps/autopilot/arm": new Set([
    "id",
    "statements",
    "typed_amount",
    "typedAmount",
    "auto_sweep",
    "autoSweep",
    "sweep_to",
    "sweepTo",
    "sol_rpc",
    "solRpc",
    "sol_rpc_2",
    "solRpc2",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "noid_rpc2_is_remote",
    "noidRpc2IsRemote",
    "sol_rpc2_is_remote",
    "solRpc2IsRemote",
    "allow_single_rpc",
    "allowSingleRpc",
    "allow_plain_http",
    "allowPlainHttp",
  ]),
  "/api/sol/swaps/autopilot/disarm": new Set(["id"]),
  "/api/sol/swaps/autopilot/clear-needs-you": new Set(["id"]),
  "/api/sol/swaps/backup": new Set(["id"]),
});

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

/**
 * Recursively reject `__proto__`, `constructor`, `prototype`, symbol keys,
 * non-plain objects, and secret/passphrase fields anywhere in a request payload.
 */
function assertNoProtoPollution(value, opts = {}) {
  const maxDepth = opts.maxDepth || 16;
  const allowOpeningHexInBundle = opts.allowOpeningHexInBundle === true;

  const walk = (node, depth, inBundle) => {
    if (depth > maxDepth) {
      throw httpError(400, "Request body exceeds maximum nesting depth");
    }
    if (node === null || node === undefined) return;
    if (typeof node !== "object") return;

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], depth + 1, inBundle);
      }
      return;
    }

    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) {
      throw httpError(400, "Request body contains invalid object prototype");
    }
    if (Object.getOwnPropertySymbols(node).length > 0) {
      throw httpError(400, "Request body must not contain symbol keys");
    }
    for (const key of Object.getOwnPropertyNames(node)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw httpError(400, `Forbidden key "${key}" in request body`);
      }
      const lower = key.toLowerCase();
      if (FORBIDDEN_HTTP_SECRET_KEYS.has(lower)) {
        throw httpError(400, `Forbidden secret/passphrase field "${key}" in HTTP body`);
      }
      if (lower === "opening_hex" && !inBundle) {
        throw httpError(400, `Forbidden field "${key}" in request body`);
      }
      const childInBundle = inBundle || (depth === 0 && key === "bundle");
      walk(node[key], depth + 1, childInBundle);
    }
  };

  walk(value, 0, allowOpeningHexInBundle);
}

/**
 * Enforce strict per-route key allowlist; reject unknown keys with HTTP 400.
 */
function validateAllowedKeys(body, allowSet) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  for (const key of Object.getOwnPropertyNames(body)) {
    if (!allowSet.has(key)) {
      throw httpError(400, `Unknown field "${solOpsModule.stripControlChars(key).slice(0, 64)}"`);
    }
  }
}

function pickAlias(body, snake, camel) {
  const hasSnake = Object.prototype.hasOwnProperty.call(body, snake);
  const hasCamel = camel && Object.prototype.hasOwnProperty.call(body, camel);
  if (hasSnake && hasCamel && body[snake] !== body[camel]) {
    throw httpError(400, `Provide either "${snake}" or "${camel}", not conflicting values`);
  }
  return hasSnake ? body[snake] : hasCamel ? body[camel] : undefined;
}

function pickAliasMulti(body, names) {
  const present = names.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
  if (present.length === 0) return undefined;
  const first = body[present[0]];
  for (let i = 1; i < present.length; i++) {
    if (body[present[i]] !== first) {
      throw httpError(400, `Provide only one of ${names.map((n) => `"${n}"`).join(", ")}, not conflicting values`);
    }
  }
  return first;
}

function optString(val, fieldName) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") throw httpError(400, `${fieldName} must be a string`);
  return val;
}

function reqString(val, fieldName) {
  if (typeof val !== "string" || val.length === 0) {
    throw httpError(400, `${fieldName} must be a non-empty string`);
  }
  return val;
}

function optBool(val, fieldName) {
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") throw httpError(400, `${fieldName} must be true or false`);
  return val;
}

function optIntOrNumericStr(val, fieldName) {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val) || val < 0) {
      throw httpError(400, `${fieldName} must be a non-negative integer`);
    }
    return String(val);
  }
  if (typeof val === "string") {
    if (!/^(?:0|[1-9][0-9]{0,29})$/.test(val.trim())) {
      throw httpError(400, `${fieldName} must be a non-negative base-10 integer string`);
    }
    return val.trim();
  }
  throw httpError(400, `${fieldName} must be an integer or integer string`);
}

function optRpcInput(val, fieldName) {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val;
  if (Array.isArray(val) && val.every((x) => typeof x === "string")) return val;
  throw httpError(400, `${fieldName} must be a URL string or array of URL strings`);
}

function normalizeRpcPair(rpc, rpc2, label = "RPC") {
  const urls = [];
  if (Array.isArray(rpc)) {
    for (const item of rpc) {
      if (typeof item === "string" && item.length > 0) urls.push(item);
    }
  } else if (typeof rpc === "string" && rpc.length > 0) {
    urls.push(rpc);
  }
  if (typeof rpc2 === "string" && rpc2.length > 0) {
    urls.push(rpc2);
  }
  if (urls.length > 2) {
    throw httpError(400, `At most 2 ${label} RPC URLs are supported`);
  }
  return {
    rpc: urls[0] || undefined,
    rpc2: urls[1] || undefined,
    urls,
  };
}

function optStringArray(val, fieldName) {
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
    throw httpError(400, `${fieldName} must be an array of strings`);
  }
  return val;
}

function defaultSend(csp) {
  return (res, status, body) => {
    const data = JSON.stringify(body, null, 2);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": csp,
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
    });
    res.end(data);
  };
}

function checkAuth(req, method, opts) {
  const tokenExpected = typeof opts.getToken === "function" ? opts.getToken() : opts.authToken;
  if (!tokenExpected) return null;

  const headers = (req && req.headers) || {};
  if (opts.checkHost !== false) {
    const h = String(headers.host || "").toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(h)) {
      return { status: 403, body: { error: "unexpected Host header" } };
    }
  }
  if (method === "POST") {
    const origin = headers.origin;
    if (!origin || origin !== `http://${headers.host}`) {
      return { status: 403, body: { error: "cross-origin or missing Origin" } };
    }
    const sfs = headers["sec-fetch-site"];
    if (sfs !== undefined && sfs !== "same-origin") {
      return { status: 403, body: { error: "cross-site request refused" } };
    }
  } else {
    const sfs = headers["sec-fetch-site"];
    if (sfs !== undefined && sfs !== "same-origin" && sfs !== "none") {
      return { status: 403, body: { error: "cross-site read refused" } };
    }
  }

  const got = Buffer.from(String(headers["x-swap-token"] || ""));
  const want = Buffer.from(String(tokenExpected));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return {
      status: method === "POST" ? 403 : 401,
      body: { error: "missing or wrong token" },
    };
  }
  return null;
}

function sanitizeSolHandoverView(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.stopped === true) return null;
  const isVerified = raw.verified === true || raw.sig_verified === true;
  if (!isVerified) return null;
  const rawLine =
    typeof raw.check_line === "string"
      ? raw.check_line.trim().toLowerCase()
      : typeof raw.checked_digest === "string" && /^[0-9a-f]{64}$/.test(raw.checked_digest)
        ? raw.checked_digest.slice(0, 16)
        : "";
  if (!/^[0-9a-f]{16}$/.test(rawLine)) return null;
  return { verified: true, check_line: rawLine };
}

/**
 * Create Solana UI backend route handlers.
 * @param {object} [opts]
 * @returns {{ handleGet, handlePost, dispatchGet, dispatchPost }}
 */
function createSolRoutes(opts = {}) {
  const ops = opts.solOps || solOpsModule.createSolOps(opts);
  const sendFn = typeof opts.send === "function" ? opts.send : defaultSend(opts.csp || DEFAULT_CSP);
  const scrub = typeof ops.scrubUrlCreds === "function" ? ops.scrubUrlCreds : solOpsModule.scrubUrlCreds;

  function assertNotAutopilotArmedForManualSend(id) {
    const ap = opts.solAutopilot;
    if (ap && typeof ap.isArmed === "function" && ap.isArmed(id)) {
      throw httpError(
        409,
        "Solana Autopilot is currently ON for this swap. Turn off Autopilot before sending manual transactions.",
        { code: "autopilot_armed" }
      );
    }
  }

  async function withAutopilotSwapLock(id, fn) {
    const ap = opts.solAutopilot;
    if (!ap) return fn();
    if (typeof ap.withSwapLock === "function") {
      let called = false;
      let result;
      const lockRes = await ap.withSwapLock(id, async () => {
        called = true;
        result = await fn();
        return result;
      });
      if (!called && lockRes && lockRes.busy === true) {
        return {
          status: 409,
          body: {
            ok: false,
            code: (typeof lockRes.code === "string" && lockRes.code) || "swap_busy",
            error: scrub(
              (typeof lockRes.error === "string" && lockRes.error) ||
                "A Solana swap operation is already running for this swap."
            ),
          },
        };
      }
      return called ? result : lockRes;
    }
    if (typeof ap.isInFlight === "function" && ap.isInFlight(id)) {
      return {
        status: 409,
        body: {
          ok: false,
          code: "swap_busy",
          error: "A Solana swap operation is already running for this swap.",
        },
      };
    }
    return fn();
  }

  async function dispatchGet(pathname) {
    if (pathname === "/api/sol/state") {
      return { status: 200, body: ops.getCapabilities() };
    }
    const bundleMatch = /^\/api\/sol\/swaps\/([^/]+)\/bundle$/.exec(pathname);
    if (bundleMatch) {
      let decoded;
      try {
        decoded = decodeURIComponent(bundleMatch[1]);
      } catch {
        throw httpError(400, "Malformed swap id encoding");
      }
      return {
        status: 200,
        body: ops.readSolBundle({ id: decoded }),
      };
    }
    const autopilotMatch = /^\/api\/sol\/swaps\/([^/]+)\/autopilot$/.exec(pathname);
    if (autopilotMatch) {
      let decoded;
      try {
        decoded = decodeURIComponent(autopilotMatch[1]);
      } catch {
        throw httpError(400, "Malformed swap id encoding");
      }
      if (!opts.solAutopilot || typeof opts.solAutopilot.status !== "function") {
        return {
          status: 503,
          body: { ok: false, error: "Solana autopilot is not enabled in this session." },
        };
      }
      const isRemote = Boolean(resolveProgramRemoteNoid());
      const rawAutopilot = opts.solAutopilot.status(decoded, { remoteNoid: isRemote });
      const autopilot = attachRemoteStatementIfNeeded(rawAutopilot, isRemote);
      return {
        status: 200,
        body: { ok: true, autopilot },
      };
    }
    const match = /^\/api\/sol\/swaps\/([^/]+)$/.exec(pathname);
    if (match) {
      let decoded;
      try {
        decoded = decodeURIComponent(match[1]);
      } catch {
        throw httpError(400, "Malformed swap id encoding");
      }
      const swap = ops.getSwap(decoded);
      let handover = null;
      if (typeof opts.readSolHandover === "function") {
        try {
          handover = sanitizeSolHandoverView(await opts.readSolHandover(decoded, swap));
        } catch {
          handover = null;
        }
      }
      const swapOut = handover ? { ...swap, handover } : swap;
      return {
        status: 200,
        body: {
          ok: true,
          swap: swapOut,
          ...(handover ? { handover } : {}),
          nextAction: swap.nextAction,
          fundNoid: swap.fundNoid,
          expectedConfirms: swap.expectedConfirms,
          freezeWarning: swap.freezeWarning,
          stablecoinIssuerFreezeRisk: swap.stablecoinIssuerFreezeRisk,
        },
      };
    }
    return null;
  }

  // The fields a swap made from a posted offer takes from the offer itself: a caller may not name them (a different amount or address would not be the offer's swap).
  const OFFER_OWN_FIELDS = [
    "id", "profile", "asset", "program_id", "programId", "bob_sender", "bobSender", "alice_noid", "aliceNoid", "bob_noid", "bobNoid", "amount_micronoid", "amountMicronoid",
    "noid_amount", "noidAmount", "sol_amount_units", "solAmountUnits", "sol_amount", "solAmount", "fee_estimate", "feeEstimate", "h_create", "hCreate", "generate_sol_key", "generateSolKey",
    "generate_noid_wallet", "generateNoidWallet", "noid_payout", "noidPayout",
  ];
  function resolveProgramRemoteNoid() {
    if (typeof opts.getProgramSettings !== "function") return null;
    let ps;
    try {
      ps = opts.getProgramSettings();
    } catch {
      return null;
    }
    if (!ps || typeof ps !== "object" || ps.noid_mode !== "remote") return null;
    const eff = programsettings.effectiveNoid(ps);
    if (!eff) {
      throw httpError(
        409,
        "Remote Parano1d mode is enabled in Settings, but two distinct public https:// nodes and acknowledgment are not configured."
      );
    }
    return {
      remoteNoid: true,
      remoteNoidAck: ps.noid_remote_ack === true,
      noidRpc: eff.noid_rpc,
      noidRpc2: eff.noid_rpc2,
      noidRpc2IsRemote: true,
    };
  }

  function hasRemoteStatementConfirmed(statements) {
    if (Array.isArray(statements)) return statements.includes("remote_noid_nodes");
    if (statements && typeof statements === "object") return statements.remote_noid_nodes === true;
    return false;
  }

  function attachRemoteStatementIfNeeded(ap, isRemote) {
    if (!isRemote || !ap || typeof ap !== "object") return ap;
    const base = Array.isArray(ap.statements_required) ? ap.statements_required : [];
    if (base.some((s) => s && s.id === "remote_noid_nodes")) return ap;
    return {
      ...ap,
      statements_required: [...base, { id: "remote_noid_nodes", text: NR.REMOTE_STATEMENT }],
    };
  }

  /** Bob's swap file from one of his own posted offers (0.4.1): the name, the terms, the Solana address and the sealed key all come from the offer's folder. */
  async function createFromOffer(body, bundleVal) {
    const offers = opts.offerKeys;
    if (!offers || typeof offers.keyFor !== "function") throw httpError(409, "Offers are not available here.");
    const offerId = reqString(body.offer, "offer");
    if (reqString(body.role, "role") !== "bob") throw httpError(400, "A swap made from an offer is Bob's: the person who gives SOL or USDC.");
    for (const k of OFFER_OWN_FIELDS) if (body[k] !== undefined) throw httpError(400, `A swap made from an offer takes its ${k} from the offer.`);
    const progRemote = resolveProgramRemoteNoid();
    const k = offers.keyFor(offerId);
    const bodyNoidRpc = optString(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
    const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
    const bodyRemoteNoid = optBool(pickAlias(body, "remote_noid", "remoteNoid"), "remote_noid");
    const bodyRemoteNoidAck = optBool(pickAlias(body, "remote_noid_ack", "remoteNoidAck"), "remote_noid_ack");
    return ops.keygenAndCreateSwap({
      id: k.swapId,
      role: "bob",
      profile: "sol-mainnet",
      asset: k.asset.toLowerCase(),
      programId: k.program,
      bobSender: k.pubkey,
      bobNoid: k.bobNoid,
      amountMicronoid: k.noidMicronoid,
      solAmountUnits: k.solAmountUnits,
      aliceReceiver: optString(pickAlias(body, "alice_receiver", "aliceReceiver"), "alice_receiver"),
      timelock: optIntOrNumericStr(body.timelock, "timelock"),
      offerKey: { keyFile: k.keyFile, pubkey: k.pubkey },
      bundle: bundleVal,
      bundleId: optString(pickAlias(body, "bundle_id", "bundleId"), "bundle_id"),
      noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
      noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
      remoteNoid: progRemote ? true : bodyRemoteNoid,
      remoteNoidAck: progRemote ? progRemote.remoteNoidAck : bodyRemoteNoidAck,
      allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
    });
  }

  async function dispatchPost(pathname, body) {
    if (!Object.prototype.hasOwnProperty.call(ROUTE_ALLOWLISTS, pathname)) {
      return null;
    }
    assertNoProtoPollution(body);
    validateAllowedKeys(body, ROUTE_ALLOWLISTS[pathname]);

    switch (pathname) {
      case "/api/sol/invitation/parse": {
        if (typeof body.code !== "string") {
          throw httpError(400, "code must be a string");
        }
        const parsed = ops.parseSolInvitationInput(body.code);
        if (!parsed.ok) {
          return {
            status: 422,
            body: {
              ok: false,
              code: parsed.code,
              error: parsed.why,
              mainnetBlocked: Boolean(parsed.mainnetBlocked),
            },
          };
        }
        return { status: 200, body: parsed };
      }

      case "/api/sol/invitation/encode": {
        if (typeof opts.beforeEncode === "function") {
          await opts.beforeEncode(body);
        }
        const res = ops.buildAndEncodeSolInvitation({
          profile: optString(body.profile, "profile"),
          network: optString(body.network, "network"),
          asset: reqString(body.asset, "asset"),
          mint: body.mint === null ? null : optString(body.mint, "mint"),
          program: optString(pickAliasMulti(body, ["program", "program_id", "programId"]), "program"),
          contract_version: body.contract_version,
          noid_micronoid: optIntOrNumericStr(pickAlias(body, "noid_micronoid", "noidMicronoid"), "noid_micronoid"),
          noid_amount: optString(pickAlias(body, "noid_amount", "noidAmount"), "noid_amount"),
          sol_amount_units: optIntOrNumericStr(pickAlias(body, "sol_amount_units", "solAmountUnits"), "sol_amount_units"),
          sol_amount: optString(pickAlias(body, "sol_amount", "solAmount"), "sol_amount"),
          bob_noid: reqString(pickAlias(body, "bob_noid", "bobNoid"), "bob_noid"),
          bob_sol: reqString(pickAlias(body, "bob_sol", "bobSol"), "bob_sol"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/check-program": {
        const res = await ops.runSolCheckProgram({
          profile: optString(body.profile, "profile") || "sol-devnet",
          programId: optString(pickAlias(body, "program_id", "programId"), "program_id"),
          rpc: optRpcInput(body.rpc, "rpc"),
          rpc2: optString(body.rpc2, "rpc2"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          commitment: optString(body.commitment, "commitment"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/swaps/create": {
        const bundleVal = body.bundle;
        if (
          bundleVal !== undefined &&
          bundleVal !== null &&
          typeof bundleVal !== "string" &&
          (typeof bundleVal !== "object" || Array.isArray(bundleVal))
        ) {
          throw httpError(400, "bundle must be a JSON object or JSON string");
        }
        if (body.offer !== undefined) return { status: 200, body: await createFromOffer(body, bundleVal) };
        const progRemote = resolveProgramRemoteNoid();
        const bodyNoidRpc = optString(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const bodyRemoteNoid = optBool(pickAlias(body, "remote_noid", "remoteNoid"), "remote_noid");
        const bodyRemoteNoidAck = optBool(pickAlias(body, "remote_noid_ack", "remoteNoidAck"), "remote_noid_ack");
        const res = await ops.keygenAndCreateSwap({
          id: reqString(body.id, "id"),
          role: reqString(body.role, "role"),
          profile: reqString(body.profile, "profile"),
          asset: reqString(body.asset, "asset"),
          programId: optString(pickAlias(body, "program_id", "programId"), "program_id"),
          aliceReceiver: optString(pickAlias(body, "alice_receiver", "aliceReceiver"), "alice_receiver"),
          bobSender: optString(pickAlias(body, "bob_sender", "bobSender"), "bob_sender"),
          aliceNoid: optString(pickAlias(body, "alice_noid", "aliceNoid"), "alice_noid"),
          bobNoid: reqString(pickAlias(body, "bob_noid", "bobNoid"), "bob_noid"),
          amountMicronoid: optIntOrNumericStr(pickAlias(body, "amount_micronoid", "amountMicronoid"), "amount_micronoid"),
          noidAmount: optString(pickAlias(body, "noid_amount", "noidAmount"), "noid_amount"),
          solAmountUnits: optIntOrNumericStr(pickAlias(body, "sol_amount_units", "solAmountUnits"), "sol_amount_units"),
          solAmount: optString(pickAlias(body, "sol_amount", "solAmount"), "sol_amount"),
          feeEstimate: optIntOrNumericStr(pickAlias(body, "fee_estimate", "feeEstimate"), "fee_estimate"),
          hCreate: optIntOrNumericStr(pickAlias(body, "h_create", "hCreate"), "h_create"),
          timelock: optIntOrNumericStr(body.timelock, "timelock"),
          generateSolKey: optBool(pickAlias(body, "generate_sol_key", "generateSolKey"), "generate_sol_key"),
          generateNoidWallet: optBool(pickAlias(body, "generate_noid_wallet", "generateNoidWallet"), "generate_noid_wallet"),
          noidPayout: optString(pickAlias(body, "noid_payout", "noidPayout"), "noid_payout"),
          bundle: bundleVal,
          bundleId: optString(pickAlias(body, "bundle_id", "bundleId"), "bundle_id"),
          noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
          noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
          remoteNoid: progRemote ? true : bodyRemoteNoid,
          remoteNoidAck: progRemote ? progRemote.remoteNoidAck : bodyRemoteNoidAck,
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/swaps/intent": {
        const id = reqString(body.id, "id");
        const op = reqString(body.op, "op").trim().toLowerCase();
        if (op === "set") {
          if (body.force !== undefined) {
            throw httpError(400, '"force" is only valid for op="clear"');
          }
          const params = {
            id,
            kind: reqString(body.kind, "kind"),
            lockId: reqString(pickAlias(body, "lock_id", "lockId"), "lock_id"),
            escrowPda: reqString(pickAlias(body, "escrow_pda", "escrowPda"), "escrow_pda"),
            timelock: optIntOrNumericStr(body.timelock, "timelock"),
            signature: optString(body.signature, "signature"),
          };
          return withAutopilotSwapLock(id, async () => {
            const res = await ops.runSolIntentSet(params);
            return { status: 200, body: res };
          });
        }
        if (op === "clear") {
          for (const extra of ["kind", "lock_id", "lockId", "escrow_pda", "escrowPda", "timelock", "signature"]) {
            if (body[extra] !== undefined) {
              throw httpError(400, `"${extra}" is only valid for op="set"`);
            }
          }
          const force = optBool(body.force, "force");
          return withAutopilotSwapLock(id, async () => {
            const res = await ops.runSolIntentClear({ id, force });
            return { status: 200, body: res };
          });
        }
        throw httpError(400, 'op must be "set" or "clear"');
      }

      case "/api/sol/swaps/selftest": {
        const id = reqString(body.id, "id");
        const params = {
          id,
          callHeight: optIntOrNumericStr(pickAlias(body, "call_height", "callHeight"), "call_height"),
          noidRpc: optString(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
        };
        return withAutopilotSwapLock(id, async () => {
          const res = await ops.runSolSelftest(params);
          return { status: 200, body: res };
        });
      }

      case "/api/sol/swaps/tick": {
        const progRemote = resolveProgramRemoteNoid();
        const bodyNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const bodyNoidRpc2IsRemote = optBool(pickAlias(body, "noid_rpc2_is_remote", "noidRpc2IsRemote"), "noid_rpc2_is_remote");
        const tickParams = {
          id: reqString(body.id, "id"),
          write: optBool(body.write, "write"),
          noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
          noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
          noidRpc2IsRemote: bodyNoidRpc2IsRemote ?? (progRemote ? true : undefined),
          solRpc: optRpcInput(pickAlias(body, "sol_rpc", "solRpc"), "sol_rpc"),
          solRpc2: optString(pickAlias(body, "sol_rpc_2", "solRpc2"), "sol_rpc_2"),
          solRpc2IsRemote: optBool(pickAlias(body, "sol_rpc2_is_remote", "solRpc2IsRemote"), "sol_rpc2_is_remote"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          lockId: optString(pickAlias(body, "lock_id", "lockId"), "lock_id"),
          escrowPda: optString(pickAlias(body, "escrow_pda", "escrowPda"), "escrow_pda"),
          closedBy: optString(pickAlias(body, "closed_by", "closedBy"), "closed_by"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
        };
        const execTick = async () => {
          const res = await ops.runSolTick(tickParams);
          if (typeof opts.onSolRpcHint === "function" && res && res.swap) {
            opts.onSolRpcHint(res.swap.profile, tickParams);
          }
          return { status: 200, body: res };
        };
        return tickParams.write === true ? withAutopilotSwapLock(tickParams.id, execTick) : execTick();
      }

      case "/api/sol/swaps/status": {
        const res = await ops.runSolStatus({
          id: reqString(body.id, "id"),
          rpc: optRpcInput(body.rpc, "rpc"),
          rpc2: optString(body.rpc2, "rpc2"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          commitment: optString(body.commitment, "commitment"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
          lockId: optString(pickAlias(body, "lock_id", "lockId"), "lock_id"),
          claimCutoffSecs: optIntOrNumericStr(pickAlias(body, "claim_cutoff_secs", "claimCutoffSecs"), "claim_cutoff_secs"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/swaps/balance": {
        const res = await ops.runSolBalance({
          id: reqString(body.id, "id"),
          asset: optString(body.asset, "asset"),
          rpc: optRpcInput(body.rpc, "rpc"),
          rpc2: optString(body.rpc2, "rpc2"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          commitment: optString(body.commitment, "commitment"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/swaps/noid-balance": {
        const progRemote = resolveProgramRemoteNoid();
        const bodyNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const bodyNoidRpc2IsRemote = optBool(pickAlias(body, "noid_rpc2_is_remote", "noidRpc2IsRemote"), "noid_rpc2_is_remote");
        const res = await ops.runSolNoidWalletBalance({
          id: reqString(body.id, "id"),
          noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
          noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
          noidRpc2IsRemote: bodyNoidRpc2IsRemote ?? (progRemote ? true : undefined),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
        });
        return { status: 200, body: res };
      }

      case "/api/sol/swaps/deposit-plan": {
        const planParams = {
          id: reqString(body.id, "id"),
          solRpc: optRpcInput(pickAlias(body, "sol_rpc", "solRpc"), "sol_rpc"),
          solRpc2: optString(pickAlias(body, "sol_rpc_2", "solRpc2"), "sol_rpc_2"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          priorityFee: optIntOrNumericStr(pickAlias(body, "priority_fee", "priorityFee"), "priority_fee"),
          maxPriorityFee: optIntOrNumericStr(pickAlias(body, "max_priority_fee", "maxPriorityFee"), "max_priority_fee"),
        };
        const res = await ops.runSolDepositPlan(planParams);
        if (!res || res.ok !== true) {
          const code = res && typeof res.code === "string" ? res.code : undefined;
          const status =
            res && Number.isInteger(res.status) && res.status >= 400 && res.status < 600
              ? res.status
              : code === "SWAP_NOT_FOUND"
                ? 404
                : code === "MAINNET_NOT_DEPLOYED"
                  ? 409
                  : code === "TIMEOUT"
                    ? 504
                    : 400;
          if (status >= 500) {
            return {
              status,
              body: {
                ok: false,
                error: SAFE_INTERNAL_ERROR,
                ...(code ? { code } : {}),
              },
            };
          }
          const rawErr = (res && res.error) || "Solana deposit plan failed";
          return {
            status,
            body: {
              ok: false,
              error: solOpsModule.scrubOsPaths(scrub(rawErr)).replace(ERROR_URL_RE, "[redacted-url]"),
              ...(code ? { code } : {}),
            },
          };
        }
        if (typeof opts.onSolRpcHint === "function" && res.plan) {
          const prof = res.plan.swap && typeof res.plan.swap.profile === "string" ? res.plan.swap.profile : null;
          if (prof) opts.onSolRpcHint(prof, planParams);
        }
        return { status: 200, body: { ok: true, plan: res.plan } };
      }

      case "/api/sol/swaps/autopilot/arm": {
        if (!opts.solAutopilot || typeof opts.solAutopilot.arm !== "function") {
          return {
            status: 503,
            body: { ok: false, error: "Solana autopilot is not enabled in this session." },
          };
        }
        const id = reqString(body.id, "id");
        const statements = body.statements;
        if (statements !== undefined) {
          if (Array.isArray(statements)) {
            if (!statements.every((s) => typeof s === "string")) {
              throw httpError(400, "statements array must contain only string ids");
            }
          } else if (statements !== null && typeof statements === "object") {
            for (const k of Object.getOwnPropertyNames(statements)) {
              if (typeof statements[k] !== "boolean") {
                throw httpError(400, `statements["${solOpsModule.stripControlChars(k).slice(0, 40)}"] must be true or false`);
              }
            }
          } else {
            throw httpError(400, "statements must be an array of statement ids or a boolean map");
          }
        }
        const typedAmount = optString(pickAlias(body, "typed_amount", "typedAmount"), "typed_amount");
        const autoSweep = optBool(pickAlias(body, "auto_sweep", "autoSweep"), "auto_sweep") === true;
        const sweepTo = optString(pickAlias(body, "sweep_to", "sweepTo"), "sweep_to") ?? null;

        const rawSolRpc = optRpcInput(pickAlias(body, "sol_rpc", "solRpc"), "sol_rpc");
        const rawSolRpc2 = optString(pickAlias(body, "sol_rpc_2", "solRpc2"), "sol_rpc_2");
        const rawNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const rawNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const noidRpc2IsRemote = optBool(pickAlias(body, "noid_rpc2_is_remote", "noidRpc2IsRemote"), "noid_rpc2_is_remote");
        const solRpc2IsRemote = optBool(pickAlias(body, "sol_rpc2_is_remote", "solRpc2IsRemote"), "sol_rpc2_is_remote");
        const allowSingleRpc = optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc");
        const allowPlainHttp = optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http");

        const solPair = normalizeRpcPair(rawSolRpc, rawSolRpc2, "Solana");
        const noidPair = normalizeRpcPair(rawNoidRpc, rawNoidRpc2, "Parano1d");
        const solRpc = solPair.rpc;
        const solRpc2 = solPair.rpc2;
        const noidRpc = noidPair.rpc;
        const noidRpc2 = noidPair.rpc2;

        const hasSolRpc = solPair.urls.length > 0;
        const hasNoidRpc = noidPair.urls.length > 0;
        const hasAnyRpcHint =
          hasSolRpc ||
          hasNoidRpc ||
          noidRpc2IsRemote !== undefined ||
          solRpc2IsRemote !== undefined ||
          allowSingleRpc !== undefined ||
          allowPlainHttp !== undefined;

        const progRemote = resolveProgramRemoteNoid();
        let cachedRemote = false;
        if (!progRemote && !(typeof noidRpc === "string" && NR.isRemoteNoidUrl(noidRpc)) && typeof opts.solAutopilot.status === "function") {
          try {
            const preStatus = opts.solAutopilot.status(id);
            if (
              preStatus &&
              typeof preStatus === "object" &&
              (preStatus.remote_noid === true ||
                (Array.isArray(preStatus.statements_required) &&
                  preStatus.statements_required.some((s) => s && s.id === "remote_noid_nodes")))
            ) {
              cachedRemote = true;
            }
          } catch {
            /* let ops.getSwap / solAutopilot.arm report missing/invalid swap errors */
          }
        }
        const isRemoteArm =
          Boolean(progRemote) ||
          (typeof noidRpc === "string" && NR.isRemoteNoidUrl(noidRpc)) ||
          cachedRemote;

        if (hasAnyRpcHint || isRemoteArm) {
          const swap = ops.getSwap(id);
          if (swap.profile === "sol-mainnet") {
            if (allowSingleRpc === true) {
              throw httpError(400, "sol-mainnet forbids allow_single_rpc");
            }
            if (allowPlainHttp === true) {
              throw httpError(400, "sol-mainnet forbids allow_plain_http");
            }
          }
          if (hasSolRpc) {
            const checkedSol = solOpsModule.validateRpcList({
              profile: swap.profile,
              rpc: solRpc,
              rpc2: solRpc2,
              allowSingleRpc: allowSingleRpc === true,
              allowPlainHttp: allowPlainHttp === true,
              label: "Solana",
            });
            if (swap.profile === "sol-mainnet" && checkedSol.urls.some((u) => u.toLowerCase().startsWith("http://"))) {
              throw httpError(400, "sol-mainnet requires https:// Solana RPC endpoints (plain http:// refused)");
            }
          }
          if (hasNoidRpc) {
            solOpsModule.validateRpcList({
              profile: swap.profile,
              rpc: noidRpc,
              rpc2: noidRpc2,
              allowSingleRpc: allowSingleRpc === true,
              allowPlainHttp: allowPlainHttp === true,
              label: "Parano1d",
            });
          }
          if (isRemoteArm) {
            if (!hasRemoteStatementConfirmed(statements)) {
              throw httpError(
                422,
                "Remote Parano1d mode requires confirming the remote_noid_nodes disclosure statement before arming autopilot.",
                { code: "REMOTE_NOID_ACK_REQUIRED" }
              );
            }
            // Enforce remote caps before arming any pre-lock swap (in-flight post-lock swaps may still be armed for recovery).
            if (solOpsModule.isSolSwapPreLock(swap)) {
              solOpsModule.assertSolSwapWithinRemoteCaps(swap);
            }
          }
        }

        const rawAutopilot = opts.solAutopilot.arm({
          swapId: id,
          statements,
          typedAmount,
          autoSweep,
          sweepTo,
          remoteNoid: isRemoteArm,
        });
        const autopilot = attachRemoteStatementIfNeeded(rawAutopilot, isRemoteArm);

        if (hasAnyRpcHint && typeof opts.setSolRpcConfig === "function") {
          opts.setSolRpcConfig(id, {
            ...(hasSolRpc ? { solRpc, solRpc2: solRpc2 || null } : {}),
            ...(hasNoidRpc ? { noidRpc, noidRpc2: noidRpc2 || null } : {}),
            ...(noidRpc2IsRemote !== undefined ? { noidRpc2IsRemote } : {}),
            ...(solRpc2IsRemote !== undefined ? { solRpc2IsRemote } : {}),
            ...(allowSingleRpc !== undefined ? { allowSingleRpc } : {}),
            ...(allowPlainHttp !== undefined ? { allowPlainHttp } : {}),
          });
        }

        return { status: 200, body: { ok: true, autopilot } };
      }

      case "/api/sol/swaps/autopilot/disarm": {
        if (!opts.solAutopilot || typeof opts.solAutopilot.disarm !== "function") {
          return {
            status: 503,
            body: { ok: false, error: "Solana autopilot is not enabled in this session." },
          };
        }
        const id = reqString(body.id, "id");
        const autopilot = opts.solAutopilot.disarm(id, "user");
        return { status: 200, body: { ok: true, autopilot } };
      }

      case "/api/sol/swaps/autopilot/clear-needs-you": {
        if (!opts.solAutopilot || typeof opts.solAutopilot.clearNeedsYou !== "function") {
          return {
            status: 503,
            body: { ok: false, error: "Solana autopilot is not enabled in this session." },
          };
        }
        const id = reqString(body.id, "id");
        const autopilot = opts.solAutopilot.clearNeedsYou(id);
        return { status: 200, body: { ok: true, autopilot } };
      }

      case "/api/sol/swaps/backup": {
        const id = reqString(body.id, "id");
        if (typeof opts.backupSolSwap !== "function") {
          return {
            status: 409,
            body: { ok: false, error: "Backup saving is available in the desktop program only." },
          };
        }
        const out = await opts.backupSolSwap(id);
        if (out && typeof out === "object" && Number.isInteger(out.status) && out.body && typeof out.body === "object") {
          return { status: out.status, body: out.body };
        }
        if (out && typeof out === "object" && out.ok === false) {
          const st = Number.isInteger(out.httpStatus) && out.httpStatus >= 400 && out.httpStatus < 600 ? out.httpStatus : 409;
          return {
            status: st,
            body: { ok: false, error: scrub(out.error || "Solana swap backup failed") },
          };
        }
        const statusStr = out && typeof out.status === "string" ? out.status : "saved";
        return { status: 200, body: { ok: true, status: statusStr } };
      }

      case "/api/sol/swaps/action": {
        const id = reqString(body.id, "id");
        const action = reqString(body.action, "action").trim().toLowerCase();
        if (!solOpsModule.SOL_ALL_ACTIONS.includes(action)) {
          throw httpError(400, `action must be one of ${solOpsModule.SOL_ALL_ACTIONS.join(", ")}`);
        }
        const send = optBool(body.send, "send") === true;
        const andClose = optBool(pickAlias(body, "and_close", "andClose"), "and_close");
        const typedConfirm = optString(pickAlias(body, "typedConfirm", "typed_confirm"), "typedConfirm");

        // Pre-validate typedConfirm, autopilot armed guard, & Mainnet fail-closed guard at route layer too.
        const swap = ops.getSwap(id);
        solOpsModule.assertMainnetFailClosed(swap.profile);
        if (send) {
          assertNotAutopilotArmedForManualSend(id);
        }
        const confirmKind =
          action === "refund" && andClose === true
            ? "refund_close"
            : action === "claim_noid"
              ? (swap.role === "alice" ? "refund_noid" : "claim_noid")
              : action;
        if (send) {
          if (typeof typedConfirm !== "string" || typedConfirm.trim().length === 0) {
            const expected = ops.expectedConfirmText(swap, confirmKind);
            throw httpError(400, `typedConfirm is required when send=true (expected: ${expected})`, {
              code: "CONFIRM_REQUIRED",
              expectedConfirm: expected,
            });
          }
          const vc = ops.verifyTypedConfirm(swap, confirmKind, typedConfirm);
          if (!vc.ok) {
            throw httpError(400, vc.why, { code: "CONFIRM_REQUIRED", expectedConfirm: vc.expected });
          }
        }

        if (action === "claim_noid") {
          const progRemote = resolveProgramRemoteNoid();
          const bodyNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
          const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
          const bodyNoidRpc2IsRemote = optBool(pickAlias(body, "noid_rpc2_is_remote", "noidRpc2IsRemote"), "noid_rpc2_is_remote");
          const claimParams = {
            id,
            send,
            typedConfirm,
            noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
            noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
            noidRpc2IsRemote: bodyNoidRpc2IsRemote ?? (progRemote ? true : undefined),
            submitRpcs: optStringArray(pickAlias(body, "submit_rpcs", "submitRpcs"), "submit_rpcs"),
            allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
            allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
            fee: optIntOrNumericStr(body.fee, "fee"),
            ignoreRotationGuard: optBool(pickAlias(body, "ignore_rotation_guard", "ignoreRotationGuard"), "ignore_rotation_guard"),
          };
          return withAutopilotSwapLock(id, async () => {
            if (send) assertNotAutopilotArmedForManualSend(id);
            const res = await ops.runSolClaimNoid(claimParams);
            return { status: 200, body: res };
          });
        }

        if (action === "fund_noid" || action === "refund_noid" || action === "sweep_noid") {
          const progRemote = resolveProgramRemoteNoid();
          const bodyNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
          const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
          const bodyNoidRpc2IsRemote = optBool(pickAlias(body, "noid_rpc2_is_remote", "noidRpc2IsRemote"), "noid_rpc2_is_remote");
          const walletParams = {
            id,
            send,
            typedConfirm,
            noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
            noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
            noidRpc2IsRemote: bodyNoidRpc2IsRemote ?? (progRemote ? true : undefined),
            submitRpcs: optStringArray(pickAlias(body, "submit_rpcs", "submitRpcs"), "submit_rpcs"),
            allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
            allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          };
          return withAutopilotSwapLock(id, async () => {
            if (send) assertNotAutopilotArmedForManualSend(id);
            const runner =
              action === "fund_noid"
                ? ops.runSolFundNoid
                : action === "refund_noid"
                  ? ops.runSolRecoverNoid
                  : ops.runSolSweepNoid;
            const res = await runner(walletParams);
            if (res && (res.maybeSent === true || (res.result && res.result.outcome === "maybe_sent"))) {
              return {
                status: 504,
                body: {
                  ok: false,
                  code: "MAYBE_SENT",
                  maybeSent: true,
                  error: scrub((res && res.error) || `${action} broadcast outcome is uncertain (maybe_sent)`),
                },
              };
            }
            return { status: 200, body: res };
          });
        }

        const progRemoteHtlc = action === "lock" ? resolveProgramRemoteNoid() : null;
        const htlcParams = {
          id,
          action,
          send,
          typedConfirm,
          rpc: optRpcInput(body.rpc, "rpc"),
          rpc2: optString(body.rpc2, "rpc2"),
          noidRpc: optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc"),
          ...(progRemoteHtlc ? { remoteNoid: true } : {}),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          commitment: optString(body.commitment, "commitment"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
          timelock: optIntOrNumericStr(body.timelock, "timelock"),
          minLockSecs: optIntOrNumericStr(pickAlias(body, "min_lock_secs", "minLockSecs"), "min_lock_secs"),
          claimCutoffSecs: optIntOrNumericStr(pickAlias(body, "claim_cutoff_secs", "claimCutoffSecs"), "claim_cutoff_secs"),
          maxPriorityFee: optIntOrNumericStr(pickAlias(body, "max_priority_fee", "maxPriorityFee"), "max_priority_fee"),
          priorityFee: optIntOrNumericStr(pickAlias(body, "priority_fee", "priorityFee"), "priority_fee"),
          maxAttempts: optIntOrNumericStr(pickAlias(body, "max_attempts", "maxAttempts"), "max_attempts"),
          andClose,
          allowNoIntent: optBool(pickAlias(body, "allow_no_intent", "allowNoIntent"), "allow_no_intent"),
        };
        return withAutopilotSwapLock(id, async () => {
          if (send) assertNotAutopilotArmedForManualSend(id);
          const res = await ops.runSolHtlcAction(htlcParams);
          return { status: 200, body: res };
        });
      }

      case "/api/sol/swaps/sweep": {
        const id = reqString(body.id, "id");
        const to = reqString(body.to, "to");
        const asset = optString(body.asset, "asset") || "sol";
        const send = optBool(body.send, "send") === true;
        const typedConfirm = optString(pickAlias(body, "typedConfirm", "typed_confirm"), "typedConfirm");

        const swap = ops.getSwap(id);
        solOpsModule.assertMainnetFailClosed(swap.profile);
        if (send) {
          assertNotAutopilotArmedForManualSend(id);
        }
        if (send) {
          const expected = ops.expectedSweepConfirmText(swap, { asset, to });
          if (typeof typedConfirm !== "string" || typedConfirm.trim() !== expected) {
            throw httpError(400, `typedConfirm is required when send=true (expected: ${expected})`, {
              code: "CONFIRM_REQUIRED",
              expectedConfirm: expected,
            });
          }
        }

        const sweepParams = {
          id,
          to,
          asset,
          send,
          typedConfirm,
          closeAta: optBool(pickAlias(body, "close_ata", "closeAta"), "close_ata"),
          forceSolWithTokens: optBool(pickAlias(body, "force_sol_with_tokens", "forceSolWithTokens"), "force_sol_with_tokens"),
          rpc: optRpcInput(body.rpc, "rpc"),
          rpc2: optString(body.rpc2, "rpc2"),
          allowSingleRpc: optBool(pickAlias(body, "allow_single_rpc", "allowSingleRpc"), "allow_single_rpc"),
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          commitment: optString(body.commitment, "commitment"),
          genesisHash: optString(pickAlias(body, "genesis_hash", "genesisHash"), "genesis_hash"),
          priorityFee: optIntOrNumericStr(pickAlias(body, "priority_fee", "priorityFee"), "priority_fee"),
          maxPriorityFee: optIntOrNumericStr(pickAlias(body, "max_priority_fee", "maxPriorityFee"), "max_priority_fee"),
        };
        return withAutopilotSwapLock(id, async () => {
          if (send) assertNotAutopilotArmedForManualSend(id);
          const res = await ops.runSolSweep(sweepParams);
          return { status: 200, body: res };
        });
      }

      default:
        return null;
    }
  }

  const SAFE_INTERNAL_ERROR = "the program could not answer this request";
  const ERROR_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;

  function toErrorReply(e) {
    const status = e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) {
      const body = {
        ok: false,
        error: SAFE_INTERNAL_ERROR,
      };
      if (e && typeof e.code === "string") body.code = e.code;
      if (e && typeof e.maybeSent === "boolean") body.maybeSent = e.maybeSent;
      return { status: e && e.status === 504 && e.maybeSent === true ? 504 : 500, body };
    }
    const rawMsg = (e && e.message) || "Solana request failed";
    const scrubbed = solOpsModule.scrubOsPaths(scrub(rawMsg)).replace(ERROR_URL_RE, "[redacted-url]");
    const body = {
      ok: false,
      error: scrubbed,
    };
    if (e && typeof e.code === "string") body.code = e.code;
    if (e && typeof e.expectedConfirm === "string") body.expectedConfirm = e.expectedConfirm;
    if (e && typeof e.expected === "string") body.expected = e.expected;
    if (e && Array.isArray(e.missing)) body.missing = e.missing;
    if (e && typeof e.maybeSent === "boolean") body.maybeSent = e.maybeSent;
    return { status, body };
  }

  async function handleGet(req, res, pathname) {
    if (typeof pathname !== "string" || !pathname.startsWith("/api/sol/")) return false;
    const authFail = checkAuth(req, "GET", opts);
    if (authFail) {
      sendFn(res, authFail.status, authFail.body);
      return true;
    }
    try {
      const out = await dispatchGet(pathname);
      if (!out) {
        sendFn(res, 404, { ok: false, error: "not found" });
        return true;
      }
      sendFn(res, out.status, out.body);
      return true;
    } catch (e) {
      const rep = toErrorReply(e);
      sendFn(res, rep.status, rep.body);
      return true;
    }
  }

  async function handlePost(req, res, pathname, body) {
    if (typeof pathname !== "string" || !pathname.startsWith("/api/sol/")) return false;
    const authFail = checkAuth(req, "POST", opts);
    if (authFail) {
      sendFn(res, authFail.status, authFail.body);
      return true;
    }
    try {
      const out = await dispatchPost(pathname, body);
      if (!out) {
        sendFn(res, 404, { ok: false, error: "not found" });
        return true;
      }
      sendFn(res, out.status, out.body);
      return true;
    } catch (e) {
      const rep = toErrorReply(e);
      sendFn(res, rep.status, rep.body);
      return true;
    }
  }

  return {
    handleGet,
    handlePost,
    dispatchGet,
    dispatchPost,
  };
}

module.exports = {
  SOL_GET_ROUTES,
  SOL_POST_ROUTES,
  ROUTE_ALLOWLISTS,
  assertNoProtoPollution,
  validateAllowedKeys,
  createSolRoutes,
};
