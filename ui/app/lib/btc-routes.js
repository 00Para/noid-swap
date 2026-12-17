"use strict";
/*
 * HTTP / private-scheme route handlers for Bitcoin (`BTC`) atomic swaps.
 *
 * Compatible with both `server.js` (`createServer` & `programRequestHandler`) and
 * standalone route testing. Enforces:
 *   - Recursive prototype-pollution rejection (`__proto__`, `constructor`, `prototype`)
 *   - Secret/passphrase/WIF/preimage rejection in HTTP request bodies
 *   - Strict per-route key allowlists & type checks (unknown fields -> 400)
 *   - Strict dry-run default on actions (`send: true` requires exact `typedConfirm`)
 *   - `409 MAINNET_DISABLED` fail-closed enforcement on any Mainnet request while `BTC_MAINNET_ENABLED === false`
 *   - Pause hook (`opts.beforeEncode`) on `/api/btc/invitation/encode`
 *   - Auth/CSRF (`Host`, `Origin`, `Sec-Fetch-Site`, `x-swap-token` via `timingSafeEqual`)
 *   - CSP, `no-store`, `nosniff`, `same-origin`, `no-referrer` response headers
 */

const crypto = require("node:crypto");
const btcOpsModule = require("./btc-ops");
const programsettings = require("./programsettings");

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
  "preimage",
  "wif",
  "seed",
  "seedhex",
  "seed_hex",
  "mnemonic",
  "private_key",
  "privatekey",
  "privkey",
  "sealed",
  "sealed_secret",
  "sealed_btc_key",
  "wallet_secret",
  "wallet_path",
  "walletpath",
  "equiv_prove",
  "equivprove",
  "equiv_prove_path",
  "equivprovepath",
]);

const BTC_GET_ROUTES = Object.freeze(["/api/btc/state", "/api/btc/swaps/:id"]);
const BTC_POST_ROUTES = Object.freeze([
  "/api/btc/invitation/parse",
  "/api/btc/invitation/encode",
  "/api/btc/tip",
  "/api/btc/keygen",
  "/api/btc/swaps/create",
  "/api/btc/swaps/intent",
  "/api/btc/swaps/verify-equiv",
  "/api/btc/swaps/tick",
  "/api/btc/swaps/status",
  "/api/btc/swaps/action",
]);

const BTC_BODY_MAX = Object.freeze({
  "/api/btc/invitation/parse": 8192,
  "/api/btc/invitation/encode": 4096,
  "/api/btc/tip": 2048,
  "/api/btc/keygen": 2048,
  "/api/btc/swaps/create": 4 * 1024 * 1024,
  "/api/btc/swaps/intent": 2048,
  "/api/btc/swaps/verify-equiv": 4 * 1024 * 1024,
  "/api/btc/swaps/tick": 4096,
  "/api/btc/swaps/status": 4096,
  "/api/btc/swaps/action": 4096,
});

const BTC_ALWAYS_MUTATING_POSTS = new Set([
  "/api/btc/keygen",
  "/api/btc/swaps/create",
  "/api/btc/swaps/intent",
  "/api/btc/swaps/verify-equiv",
  "/api/btc/swaps/action",
]);

function isBtcMutatingPost(pathname, body) {
  if (BTC_ALWAYS_MUTATING_POSTS.has(pathname)) return true;
  if (pathname === "/api/btc/swaps/tick") return Boolean(body && body.write === true);
  return false;
}

const ROUTE_ALLOWLISTS = Object.freeze({
  "/api/btc/invitation/parse": new Set(["code"]),
  "/api/btc/invitation/encode": new Set([
    "profile",
    "network",
    "contract_version",
    "contractVersion",
    "noid_micronoid",
    "noidMicronoid",
    "noid_amount",
    "noidAmount",
    "btc_sats",
    "btcSats",
    "sats",
    "btc_amount",
    "btcAmount",
    "bob_noid",
    "bobNoid",
    "bob_btc_pubkey",
    "bobBtcPubkey",
  ]),
  "/api/btc/tip": new Set([
    "profile",
    "api_url",
    "apiUrl",
    "api_fallback_url",
    "apiFallbackUrl",
    "require_dual",
    "requireDual",
  ]),
  "/api/btc/keygen": new Set(["profile", "name", "key_file", "keyFile"]),
  "/api/btc/swaps/create": new Set([
    "id",
    "role",
    "profile",
    "variant",
    "contract_version",
    "contractVersion",
    "alice_btc_pubkey",
    "aliceBtcPubkey",
    "bob_btc_pubkey",
    "bobBtcPubkey",
    "alice_noid",
    "aliceNoid",
    "bob_noid",
    "bobNoid",
    "amount_micronoid",
    "amountMicronoid",
    "noid_amount",
    "noidAmount",
    "sats",
    "btc_sats",
    "btcSats",
    "btc_amount",
    "btcAmount",
    "fee_estimate",
    "feeEstimate",
    "h_create",
    "hCreate",
    "locktime",
    "bundle",
    "bundle_id",
    "bundleId",
    "receipt_file",
    "receiptFile",
    "receipt_base64",
    "receiptBase64",
    "skip_equiv_check_regtest_only",
    "skipEquivCheckRegtestOnly",
    "payout",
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
  "/api/btc/swaps/intent": new Set(["id", "op", "kind", "note"]),
  "/api/btc/swaps/verify-equiv": new Set([
    "id",
    "receipt_file",
    "receiptFile",
    "receipt_base64",
    "receiptBase64",
  ]),
  "/api/btc/swaps/tick": new Set([
    "id",
    "write",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "btc_esplora",
    "btcEsplora",
    "btc_esplora_2",
    "btcEsplora2",
    "btc_rpc",
    "btcRpc",
    "btc_rpc_2",
    "btcRpc2",
    "allow_single_node",
    "allowSingleNode",
    "single_node_ok",
    "singleNodeOk",
    "allow_plain_http",
    "allowPlainHttp",
    "spend_txid",
    "spendTxid",
  ]),
  "/api/btc/swaps/status": new Set([
    "id",
    "api_url",
    "apiUrl",
    "api_fallback_url",
    "apiFallbackUrl",
    "require_dual",
    "requireDual",
    "lock",
    "txid",
    "vout",
  ]),
  "/api/btc/swaps/action": new Set([
    "id",
    "action",
    "send",
    "typedConfirm",
    "typed_confirm",
    "key_file",
    "keyFile",
    "to",
    "api_url",
    "apiUrl",
    "api_fallback_url",
    "apiFallbackUrl",
    "require_dual",
    "requireDual",
    "fee_rate",
    "feeRate",
    "max_fee_rate",
    "maxFeeRate",
    "lock",
    "txid",
    "vout",
    "replace",
    "allow_unconfirmed",
    "allowUnconfirmed",
    "allow_small_lock",
    "allowSmallLock",
    "ignore_cutoff",
    "ignoreCutoff",
    "min_confirmations",
    "minConfirmations",
    "allow_no_intent",
    "allowNoIntent",
    "noid_rpc",
    "noidRpc",
    "noid_rpc_2",
    "noidRpc2",
    "submit_rpcs",
    "submitRpcs",
    "allow_single_node",
    "allowSingleNode",
    "single_node_ok",
    "singleNodeOk",
    "allow_plain_http",
    "allowPlainHttp",
    "fee",
    "ignore_rotation_guard",
    "ignoreRotationGuard",
  ]),
});

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

/**
 * Recursively reject `__proto__`, `constructor`, `prototype`, symbol keys,
 * non-plain objects, and secret/passphrase/WIF/preimage fields anywhere in a request payload.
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
        throw httpError(400, `Forbidden secret/passphrase/key field "${key}" in HTTP body`);
      }
      if ((lower === "opening_hex" || lower === "contract_opening_hex") && !inBundle) {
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
      throw httpError(400, `Unknown field "${btcOpsModule.stripControlChars(key).slice(0, 64)}"`);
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
      throw httpError(
        400,
        `Provide only one of ${names.map((n) => `"${n}"`).join(", ")}, not conflicting values`
      );
    }
  }
  return first;
}

function optString(val, fieldName) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") throw httpError(400, `${fieldName} must be a string`);
  return val;
}

function optNullableString(val, fieldName) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (typeof val !== "string") throw httpError(400, `${fieldName} must be a string or null`);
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
      return { status: 403, body: { ok: false, error: "unexpected Host header" } };
    }
  }
  const ownOrigin = opts.expectedOrigin || `http://${headers.host}`;
  if (method === "POST") {
    const origin = headers.origin;
    if (!origin || origin !== ownOrigin) {
      return { status: 403, body: { ok: false, error: "cross-origin or missing Origin" } };
    }
    const sfs = headers["sec-fetch-site"];
    if (sfs !== undefined && sfs !== "same-origin") {
      return { status: 403, body: { ok: false, error: "cross-site request refused" } };
    }
  } else {
    const sfs = headers["sec-fetch-site"];
    if (sfs !== undefined && sfs !== "same-origin" && sfs !== "none") {
      return { status: 403, body: { ok: false, error: "cross-site read refused" } };
    }
    if (headers.origin !== undefined && headers.origin !== ownOrigin) {
      return { status: 403, body: { ok: false, error: "cross-origin read refused" } };
    }
  }

  const got = Buffer.from(String(headers["x-swap-token"] || ""));
  const want = Buffer.from(String(tokenExpected));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return {
      status: method === "POST" ? 403 : 401,
      body: { ok: false, error: "missing or wrong token" },
    };
  }
  return null;
}

/**
 * Create Bitcoin UI backend route handlers.
 * @param {object} [opts]
 */
function createBtcRoutes(opts = {}) {
  const ops = opts.btcOps || btcOpsModule.createBtcOps(opts);
  const sendFn = typeof opts.send === "function" ? opts.send : defaultSend(opts.csp || DEFAULT_CSP);
  const scrub = typeof ops.scrubUrlCreds === "function" ? ops.scrubUrlCreds : btcOpsModule.scrubUrlCreds;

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
    };
  }

  async function dispatchGet(pathname) {
    if (pathname === "/api/btc/state") {
      return { status: 200, body: ops.getCapabilities() };
    }
    const match = /^\/api\/btc\/swaps\/([^/]+)$/.exec(pathname);
    if (match) {
      let decoded;
      try {
        decoded = decodeURIComponent(match[1]);
      } catch {
        throw httpError(400, "Malformed swap id encoding");
      }
      const swap = ops.getSwap(decoded);
      return {
        status: 200,
        body: {
          ok: true,
          swap,
          nextAction: swap.nextAction,
          fundNoid: swap.fundNoid,
          equivStatus: swap.equivStatus,
          expectedConfirms: swap.expectedConfirms,
        },
      };
    }
    return null;
  }

  async function dispatchPost(pathname, body) {
    if (!Object.prototype.hasOwnProperty.call(ROUTE_ALLOWLISTS, pathname)) {
      return null;
    }
    assertNoProtoPollution(body);
    validateAllowedKeys(body, ROUTE_ALLOWLISTS[pathname]);

    switch (pathname) {
      case "/api/btc/invitation/parse": {
        if (typeof body.code !== "string") {
          throw httpError(400, "code must be a string");
        }
        const parsed = ops.parseBtcInvitationInput(body.code);
        if (!parsed.ok) {
          return {
            status: parsed.code === "MAINNET_DISABLED" ? 409 : 422,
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

      case "/api/btc/invitation/encode": {
        if (typeof opts.beforeEncode === "function") {
          await opts.beforeEncode(body);
        }
        if (body.profile !== undefined) btcOpsModule.assertBtcMainnetFailClosed(body.profile);
        if (body.network !== undefined) btcOpsModule.assertBtcMainnetFailClosed(body.network);
        const res = ops.buildAndEncodeBtcInvitation({
          profile: optString(body.profile, "profile"),
          network: optString(body.network, "network"),
          contract_version: pickAlias(body, "contract_version", "contractVersion"),
          noid_micronoid: optIntOrNumericStr(pickAlias(body, "noid_micronoid", "noidMicronoid"), "noid_micronoid"),
          noid_amount: optString(pickAlias(body, "noid_amount", "noidAmount"), "noid_amount"),
          btc_sats: optIntOrNumericStr(pickAliasMulti(body, ["btc_sats", "btcSats", "sats"]), "btc_sats"),
          btc_amount: optString(pickAlias(body, "btc_amount", "btcAmount"), "btc_amount"),
          bob_noid: reqString(pickAlias(body, "bob_noid", "bobNoid"), "bob_noid"),
          bob_btc_pubkey: reqString(pickAlias(body, "bob_btc_pubkey", "bobBtcPubkey"), "bob_btc_pubkey"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/tip": {
        const profile = optString(body.profile, "profile") || "btc-signet";
        btcOpsModule.assertBtcMainnetFailClosed(profile);
        const res = await ops.runBtcTip({
          profile,
          apiUrl: optString(pickAlias(body, "api_url", "apiUrl"), "api_url"),
          apiFallbackUrl: optNullableString(pickAlias(body, "api_fallback_url", "apiFallbackUrl"), "api_fallback_url"),
          requireDual: optBool(pickAlias(body, "require_dual", "requireDual"), "require_dual"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/keygen": {
        const profile = optString(body.profile, "profile") || "btc-signet";
        btcOpsModule.assertBtcMainnetFailClosed(profile);
        const res = await ops.keygenBtcWif({
          profile,
          keyFile: reqString(pickAliasMulti(body, ["key_file", "keyFile", "name"]), "name"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/swaps/create": {
        const profile = reqString(body.profile, "profile");
        btcOpsModule.assertBtcMainnetFailClosed(profile);
        const bundleVal = body.bundle;
        if (
          bundleVal !== undefined &&
          bundleVal !== null &&
          typeof bundleVal !== "string" &&
          (typeof bundleVal !== "object" || Array.isArray(bundleVal))
        ) {
          throw httpError(400, "bundle must be a JSON object or JSON string");
        }
        const receiptBase64 = optString(pickAlias(body, "receipt_base64", "receiptBase64"), "receipt_base64");
        if (receiptBase64 !== undefined && opts.allowReceiptBase64 === false) {
          throw httpError(
            400,
            "In Program Mode, place the receipt inside the Bitcoin swap folder and pass receipt_file instead of receipt_base64."
          );
        }
        const progRemote = resolveProgramRemoteNoid();
        const bodyNoidRpc = optString(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const bodyRemoteNoid = optBool(pickAlias(body, "remote_noid", "remoteNoid"), "remote_noid");
        const bodyRemoteNoidAck = optBool(pickAlias(body, "remote_noid_ack", "remoteNoidAck"), "remote_noid_ack");
        const res = await ops.createBtcSwap({
          id: reqString(body.id, "id"),
          role: reqString(body.role, "role"),
          profile,
          variant: optString(body.variant, "variant"),
          contractVersion: optIntOrNumericStr(pickAlias(body, "contract_version", "contractVersion"), "contract_version"),
          aliceBtcPubkey: reqString(pickAlias(body, "alice_btc_pubkey", "aliceBtcPubkey"), "alice_btc_pubkey"),
          bobBtcPubkey: reqString(pickAlias(body, "bob_btc_pubkey", "bobBtcPubkey"), "bob_btc_pubkey"),
          aliceNoid: optString(pickAlias(body, "alice_noid", "aliceNoid"), "alice_noid"),
          bobNoid: reqString(pickAlias(body, "bob_noid", "bobNoid"), "bob_noid"),
          amountMicronoid: optIntOrNumericStr(pickAlias(body, "amount_micronoid", "amountMicronoid"), "amount_micronoid"),
          noidAmount: optString(pickAlias(body, "noid_amount", "noidAmount"), "noid_amount"),
          sats: optIntOrNumericStr(pickAliasMulti(body, ["sats", "btc_sats", "btcSats"]), "sats"),
          btcAmount: optString(pickAlias(body, "btc_amount", "btcAmount"), "btc_amount"),
          feeEstimate: optIntOrNumericStr(pickAlias(body, "fee_estimate", "feeEstimate"), "fee_estimate"),
          hCreate: optIntOrNumericStr(pickAlias(body, "h_create", "hCreate"), "h_create"),
          locktime: optIntOrNumericStr(body.locktime, "locktime"),
          bundle: bundleVal,
          bundleId: optString(pickAlias(body, "bundle_id", "bundleId"), "bundle_id"),
          receiptFile: optString(pickAlias(body, "receipt_file", "receiptFile"), "receipt_file"),
          receiptBase64,
          skipEquivCheckRegtestOnly: optBool(
            pickAlias(body, "skip_equiv_check_regtest_only", "skipEquivCheckRegtestOnly"),
            "skip_equiv_check_regtest_only"
          ),
          payout: optString(body.payout, "payout"),
          noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
          noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
          remoteNoid: progRemote ? true : bodyRemoteNoid,
          remoteNoidAck: progRemote ? progRemote.remoteNoidAck : bodyRemoteNoidAck,
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/swaps/intent": {
        const id = reqString(body.id, "id");
        const op = reqString(body.op, "op").trim().toLowerCase();
        if (op === "set") {
          const res = await ops.runBtcIntentSet({
            id,
            kind: reqString(body.kind, "kind"),
            note: optString(body.note, "note"),
          });
          return { status: 200, body: res };
        }
        if (op === "clear") {
          for (const extra of ["kind", "note"]) {
            if (body[extra] !== undefined) {
              throw httpError(400, `"${extra}" is only valid for op="set"`);
            }
          }
          const res = await ops.runBtcIntentClear({ id });
          return { status: 200, body: res };
        }
        throw httpError(400, 'op must be "set" or "clear"');
      }

      case "/api/btc/swaps/verify-equiv": {
        const receiptBase64 = optString(pickAlias(body, "receipt_base64", "receiptBase64"), "receipt_base64");
        if (receiptBase64 !== undefined && opts.allowReceiptBase64 === false) {
          throw httpError(
            400,
            "In Program Mode, place the receipt inside the Bitcoin swap folder and pass receipt_file instead of receipt_base64."
          );
        }
        const res = await ops.runBtcVerifyEquiv({
          id: reqString(body.id, "id"),
          receiptFile: optString(pickAlias(body, "receipt_file", "receiptFile"), "receipt_file"),
          receiptBase64,
        });
        return { status: 200, body: res };
      }

      case "/api/btc/swaps/tick": {
        const progRemote = resolveProgramRemoteNoid();
        const bodyNoidRpc = optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc");
        const bodyNoidRpc2 = optString(pickAlias(body, "noid_rpc_2", "noidRpc2"), "noid_rpc_2");
        const allowSingleNode = optBool(
          pickAliasMulti(body, ["allow_single_node", "allowSingleNode", "single_node_ok", "singleNodeOk"]),
          "allow_single_node"
        );
        const res = await ops.runBtcTick({
          id: reqString(body.id, "id"),
          write: optBool(body.write, "write"),
          noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
          noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
          btcEsplora: optRpcInput(pickAlias(body, "btc_esplora", "btcEsplora"), "btc_esplora"),
          btcEsplora2: optNullableString(pickAlias(body, "btc_esplora_2", "btcEsplora2"), "btc_esplora_2"),
          btcRpc: optRpcInput(pickAlias(body, "btc_rpc", "btcRpc"), "btc_rpc"),
          btcRpc2: optString(pickAlias(body, "btc_rpc_2", "btcRpc2"), "btc_rpc_2"),
          allowSingleNode,
          allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
          spendTxid: optString(pickAlias(body, "spend_txid", "spendTxid"), "spend_txid"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/swaps/status": {
        const res = await ops.runBtcStatus({
          id: reqString(body.id, "id"),
          apiUrl: optString(pickAlias(body, "api_url", "apiUrl"), "api_url"),
          apiFallbackUrl: optNullableString(pickAlias(body, "api_fallback_url", "apiFallbackUrl"), "api_fallback_url"),
          requireDual: optBool(pickAlias(body, "require_dual", "requireDual"), "require_dual"),
          lock: optString(body.lock, "lock"),
          txid: optString(body.txid, "txid"),
          vout: optIntOrNumericStr(body.vout, "vout"),
        });
        return { status: 200, body: res };
      }

      case "/api/btc/swaps/action": {
        const id = reqString(body.id, "id");
        const action = reqString(body.action, "action").trim().toLowerCase();
        if (!btcOpsModule.BTC_ALL_ACTIONS.includes(action)) {
          throw httpError(400, `action must be one of ${btcOpsModule.BTC_ALL_ACTIONS.join(", ")}`);
        }
        const send = optBool(body.send, "send") === true;
        const typedConfirm = optString(pickAlias(body, "typedConfirm", "typed_confirm"), "typedConfirm");

        // Pre-validate Mainnet fail-closed guard & typedConfirm at the route layer.
        const swap = ops.getSwap(id);
        btcOpsModule.assertBtcMainnetFailClosed(swap.profile);
        const confirmKind =
          action === "claim_noid" ? (swap.role === "alice" ? "refund_noid" : "claim_noid") : action;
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
          const allowSingleNode = optBool(
            pickAliasMulti(body, ["allow_single_node", "allowSingleNode", "single_node_ok", "singleNodeOk"]),
            "allow_single_node"
          );
          const res = await ops.runBtcClaimNoid({
            id,
            send,
            typedConfirm,
            noidRpc: bodyNoidRpc || (progRemote ? progRemote.noidRpc : undefined),
            noidRpc2: bodyNoidRpc2 || (!bodyNoidRpc && progRemote ? progRemote.noidRpc2 : undefined),
            submitRpcs: optStringArray(pickAlias(body, "submit_rpcs", "submitRpcs"), "submit_rpcs"),
            allowSingleNode,
            allowPlainHttp: optBool(pickAlias(body, "allow_plain_http", "allowPlainHttp"), "allow_plain_http"),
            fee: optIntOrNumericStr(body.fee, "fee"),
            to: optString(body.to, "to"),
            ignoreRotationGuard: optBool(
              pickAlias(body, "ignore_rotation_guard", "ignoreRotationGuard"),
              "ignore_rotation_guard"
            ),
          });
          return { status: 200, body: res };
        }

        const progRemoteHtlc = action === "lock" ? resolveProgramRemoteNoid() : null;
        const res = await ops.runBtcHtlcAction({
          id,
          action,
          send,
          typedConfirm,
          noidRpc: optRpcInput(pickAlias(body, "noid_rpc", "noidRpc"), "noid_rpc"),
          ...(progRemoteHtlc ? { remoteNoid: true } : {}),
          keyFile: reqString(pickAlias(body, "key_file", "keyFile"), "key_file"),
          to: optString(body.to, "to"),
          apiUrl: optString(pickAlias(body, "api_url", "apiUrl"), "api_url"),
          apiFallbackUrl: optNullableString(pickAlias(body, "api_fallback_url", "apiFallbackUrl"), "api_fallback_url"),
          requireDual: optBool(pickAlias(body, "require_dual", "requireDual"), "require_dual"),
          feeRate: optIntOrNumericStr(pickAlias(body, "fee_rate", "feeRate"), "fee_rate"),
          maxFeeRate: optIntOrNumericStr(pickAlias(body, "max_fee_rate", "maxFeeRate"), "max_fee_rate"),
          lock: optString(body.lock, "lock"),
          txid: optString(body.txid, "txid"),
          vout: optIntOrNumericStr(body.vout, "vout"),
          replace: optBool(body.replace, "replace"),
          allowUnconfirmed: optBool(pickAlias(body, "allow_unconfirmed", "allowUnconfirmed"), "allow_unconfirmed"),
          allowSmallLock: optBool(pickAlias(body, "allow_small_lock", "allowSmallLock"), "allow_small_lock"),
          ignoreCutoff: optBool(pickAlias(body, "ignore_cutoff", "ignoreCutoff"), "ignore_cutoff"),
          minConfirmations: optIntOrNumericStr(
            pickAlias(body, "min_confirmations", "minConfirmations"),
            "min_confirmations"
          ),
          allowNoIntent: optBool(pickAlias(body, "allow_no_intent", "allowNoIntent"), "allow_no_intent"),
        });
        return { status: 200, body: res };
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
    const rawMsg = (e && e.message) || "Bitcoin request failed";
    const scrubbed = btcOpsModule.scrubOsPaths(scrub(rawMsg)).replace(ERROR_URL_RE, "[redacted-url]");
    const body = {
      ok: false,
      error: scrubbed,
    };
    if (e && typeof e.code === "string") body.code = e.code;
    if (e && typeof e.expectedConfirm === "string") body.expectedConfirm = e.expectedConfirm;
    if (e && typeof e.maybeSent === "boolean") body.maybeSent = e.maybeSent;
    return { status, body };
  }

  async function handleGet(req, res, pathname) {
    if (typeof pathname !== "string" || !pathname.startsWith("/api/btc/")) return false;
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
    if (typeof pathname !== "string" || !pathname.startsWith("/api/btc/")) return false;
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
    BTC_BODY_MAX,
    BTC_ALWAYS_MUTATING_POSTS,
    isBtcMutatingPost,
  };
}

module.exports = {
  BTC_GET_ROUTES,
  BTC_POST_ROUTES,
  BTC_BODY_MAX,
  BTC_ALWAYS_MUTATING_POSTS,
  isBtcMutatingPost,
  ROUTE_ALLOWLISTS,
  assertNoProtoPollution,
  validateAllowedKeys,
  createBtcRoutes,
};
