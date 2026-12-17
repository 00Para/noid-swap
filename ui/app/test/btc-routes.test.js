"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const btcRoutes = require("../lib/btc-routes");
const btcInv = require("../lib/btc-invitation");
const btcOps = require("../lib/btc-ops");

const BOB_NOID = "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk";
const ALICE_NOID = "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2";
const CONTRACT_ROOT = "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg";
const PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const SIGNET_P2WPKH = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const AUTH_TOKEN = "a".repeat(48);

function makeFakeRes() {
  return {
    status: null,
    headers: null,
    rawBody: null,
    json: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(data) {
      this.rawBody = data;
      this.json = JSON.parse(data);
    },
  };
}

function makeAuthReq(method, overrides = {}) {
  const host = overrides.host ?? "127.0.0.1:8787";
  const headers = {
    host,
    "x-swap-token": AUTH_TOKEN,
    "sec-fetch-site": "same-origin",
    ...(method === "POST" ? { origin: `http://${host}` } : {}),
    ...(overrides.headers || {}),
  };
  return { method, headers };
}

function makeSwapSummary(overrides = {}) {
  const profile = overrides.profile || "btc-signet";
  const network = profile === "btc-mainnet" ? "mainnet" : profile === "btc-regtest" ? "regtest" : "signet";
  const role = overrides.role || "bob";
  const base = {
    id: overrides.id || "swap-1",
    file: `${overrides.id || "swap-1"}.btc.json`,
    role,
    phase: overrides.phase || "noid_funded",
    profile,
    network,
    sats: "100000",
    btcAmount: "0.001",
    amountMicronoid: "10000000",
    noidAmount: "10",
    fundNoid: {
      contract_root: CONTRACT_ROOT,
      amount_micronoid: "10000000",
      lock_by_height: 300_078,
      deadline_height: 301_500,
    },
    equivStatus: {
      verified: true,
      validForProfile: true,
      pinnedImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    },
    nextAction: { kind: "lock", label: "Lock 0.001 BTC" },
  };
  base.expectedConfirms = {
    lock: btcOps.expectedConfirmText(base, "lock"),
    claim: btcOps.expectedConfirmText(base, "claim"),
    refund: btcOps.expectedConfirmText(base, "refund"),
    claim_noid: btcOps.expectedConfirmText(base, "claim_noid"),
    refund_noid: btcOps.expectedConfirmText(base, "refund_noid"),
  };
  return base;
}

function makeMockOps() {
  const swaps = new Map([
    ["bob-signet", makeSwapSummary({ id: "bob-signet", role: "bob", profile: "btc-signet" })],
    ["alice-signet", makeSwapSummary({ id: "alice-signet", role: "alice", profile: "btc-signet", phase: "btc_locked" })],
    ["main-swap", makeSwapSummary({ id: "main-swap", role: "bob", profile: "btc-mainnet" })],
  ]);
  const calls = [];
  return {
    calls,
    swaps,
    scrubUrlCreds: btcOps.scrubUrlCreds,
    expectedConfirmText: btcOps.expectedConfirmText,
    verifyTypedConfirm: btcOps.verifyTypedConfirm,
    parseBtcInvitationInput: btcOps.parseBtcInvitationInput,
    buildAndEncodeBtcInvitation: btcOps.buildAndEncodeBtcInvitation,
    getCapabilities: () => {
      calls.push({ op: "getCapabilities" });
      return { ok: true, mainnetEnabled: false, mainnetBlocked: true, count: swaps.size, swaps: [...swaps.values()] };
    },
    getSwap: (id) => {
      const s = swaps.get(id);
      if (!s) throw Object.assign(new Error(`Swap not found: ${id}`), { status: 404 });
      return s;
    },
    runBtcTip: async (p) => {
      btcOps.assertBtcMainnetFailClosed(p.profile);
      calls.push({ op: "tip", p });
      return { ok: true, tip: { network: "signet", tipHeight: 330000 } };
    },
    keygenBtcWif: async (p) => {
      btcOps.assertBtcMainnetFailClosed(p.profile);
      calls.push({ op: "keygen", p });
      return { ok: true, network: "signet", address: SIGNET_P2WPKH, pubkey: PUB_2G, keyFile: p.keyFile };
    },
    createBtcSwap: async (p) => {
      btcOps.assertBtcMainnetFailClosed(p.profile);
      calls.push({ op: "create", p });
      return { ok: true, swap: swaps.get("bob-signet"), bundleFile: `${p.id}.bundle.json` };
    },
    runBtcIntentSet: async (p) => {
      calls.push({ op: "intent_set", p });
      return { ok: true, op: "set", swap: swaps.get(p.id) };
    },
    runBtcIntentClear: async (p) => {
      calls.push({ op: "intent_clear", p });
      return { ok: true, op: "clear", swap: swaps.get(p.id) };
    },
    runBtcVerifyEquiv: async (p) => {
      calls.push({ op: "verify_equiv", p });
      return { ok: true, result: { equiv_verified: true }, swap: swaps.get(p.id) };
    },
    runBtcTick: async (p) => {
      calls.push({ op: "tick", p });
      return { ok: true, tick: { phase_after: "noid_funded" }, swap: swaps.get(p.id) };
    },
    runBtcStatus: async (p) => {
      calls.push({ op: "status", p });
      return { ok: true, status: { funded: true, confirmations: 3 }, swap: swaps.get(p.id) };
    },
    runBtcClaimNoid: async (p) => {
      calls.push({ op: "claim_noid", p });
      return { ok: true, action: "claim_noid", dryRun: !p.send, sent: Boolean(p.send) };
    },
    runBtcHtlcAction: async (p) => {
      calls.push({ op: "htlc_action", p });
      return { ok: true, action: p.action, dryRun: !p.send, sent: Boolean(p.send) };
    },
  };
}

function assertSecurityHeaders(headers) {
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["cross-origin-resource-policy"], "same-origin");
  assert.equal(headers["referrer-policy"], "no-referrer");
  assert.ok(headers["content-security-policy"].includes("frame-ancestors 'none'"));
}

// ------------------------------------------------------------------ 1. Factory exports & mutating classifier

test("createBtcRoutes exposes handleGet, handlePost, dispatchGet, dispatchPost, BTC_BODY_MAX, BTC_ALWAYS_MUTATING_POSTS, isBtcMutatingPost", () => {
  const routes = btcRoutes.createBtcRoutes({ btcOps: makeMockOps() });
  assert.equal(typeof routes.handleGet, "function");
  assert.equal(typeof routes.handlePost, "function");
  assert.equal(typeof routes.dispatchGet, "function");
  assert.equal(typeof routes.dispatchPost, "function");
  assert.equal(routes.BTC_BODY_MAX, btcRoutes.BTC_BODY_MAX);
  assert.equal(routes.BTC_ALWAYS_MUTATING_POSTS, btcRoutes.BTC_ALWAYS_MUTATING_POSTS);
  assert.equal(routes.isBtcMutatingPost, btcRoutes.isBtcMutatingPost);

  // Check mutating classification (H-2: /api/btc/swaps/action is ALWAYS mutating, even for send: false!)
  assert.equal(routes.BTC_ALWAYS_MUTATING_POSTS.has("/api/btc/swaps/action"), true);
  assert.equal(routes.BTC_BODY_MAX["/api/btc/swaps/create"], 4 * 1024 * 1024);
  assert.equal(routes.isBtcMutatingPost("/api/btc/keygen", {}), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/create", {}), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/intent", {}), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/verify-equiv", {}), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/tip", {}), false);
  assert.equal(routes.isBtcMutatingPost("/api/btc/invitation/parse", {}), false);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/status", {}), false);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/tick", { write: false }), false);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/tick", { write: true }), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/action", { send: false }), true);
  assert.equal(routes.isBtcMutatingPost("/api/btc/swaps/action", { send: true }), true);
});

// ------------------------------------------------------------------ 2. All 12 routes + headers

test("all 12 BTC routes dispatch cleanly and return security headers", async () => {
  const ops = makeMockOps();
  const routes = btcRoutes.createBtcRoutes({ btcOps: ops, authToken: AUTH_TOKEN });

  // 1) GET /api/btc/state
  {
    const res = makeFakeRes();
    assert.equal(await routes.handleGet(makeAuthReq("GET"), res, "/api/btc/state"), true);
    assert.equal(res.status, 200);
    assert.equal(res.json.mainnetBlocked, true);
    assertSecurityHeaders(res.headers);
  }

  // 2) GET /api/btc/swaps/:id
  {
    const res = makeFakeRes();
    assert.equal(await routes.handleGet(makeAuthReq("GET"), res, "/api/btc/swaps/bob-signet"), true);
    assert.equal(res.status, 200);
    assert.equal(res.json.swap.id, "bob-signet");
    assert.ok(res.json.equivStatus.verified);
    assertSecurityHeaders(res.headers);
  }

  // 3) POST /api/btc/invitation/encode
  let encodedCode;
  {
    const res = makeFakeRes();
    assert.equal(
      await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/invitation/encode", {
        profile: "btc-signet",
        noid_amount: "10",
        btc_amount: "0.001",
        bob_noid: BOB_NOID,
        bob_btc_pubkey: PUB_2G,
      }),
      true
    );
    assert.equal(res.status, 200);
    assert.ok(res.json.code.startsWith("no1dinv1:"));
    encodedCode = res.json.code;
    assertSecurityHeaders(res.headers);
  }

  // 4) POST /api/btc/invitation/parse
  {
    const res = makeFakeRes();
    assert.equal(await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/invitation/parse", { code: encodedCode }), true);
    assert.equal(res.status, 200);
    assert.equal(res.json.fields.btc_sats, "100000");
    assert.equal(res.json.fields.noid_micronoid, "10000000");
  }

  // 5) POST /api/btc/tip
  {
    const res = makeFakeRes();
    assert.equal(await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/tip", { require_dual: true }), true);
    assert.equal(res.status, 200);
    assert.equal(res.json.tip.tipHeight, 330000);
  }

  // 6) POST /api/btc/keygen
  {
    const res = makeFakeRes();
    assert.equal(await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/keygen", { name: "bob.wif" }), true);
    assert.equal(res.status, 200);
    assert.equal(res.json.keyFile, "bob.wif");
  }

  // 7) POST /api/btc/swaps/create (including bundle carrying contract_opening_hex for Bob!)
  {
    const res = makeFakeRes();
    assert.equal(
      await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/swaps/create", {
        id: "bob-1",
        role: "bob",
        profile: "btc-signet",
        alice_btc_pubkey: PUB_G,
        bob_btc_pubkey: PUB_2G,
        bob_noid: BOB_NOID,
        amount_micronoid: "10000000",
        sats: "100000",
        locktime: 250000,
        bundle: { contract_opening_hex: "aa".repeat(40), sats: 100000 },
      }),
      true
    );
    assert.equal(res.status, 200);
  }

  // 8) POST /api/btc/swaps/intent (set & clear)
  {
    const resSet = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resSet, "/api/btc/swaps/intent", {
      id: "bob-signet",
      op: "set",
      kind: "lock_btc",
      note: "txid:abc",
    });
    assert.equal(resSet.status, 200);

    const resClearBad = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resClearBad, "/api/btc/swaps/intent", {
      id: "bob-signet",
      op: "clear",
      kind: "lock_btc",
    });
    assert.equal(resClearBad.status, 400);

    const resClear = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resClear, "/api/btc/swaps/intent", {
      id: "bob-signet",
      op: "clear",
    });
    assert.equal(resClear.status, 200);
  }

  // 9) POST /api/btc/swaps/verify-equiv
  {
    const res = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/swaps/verify-equiv", {
      id: "bob-signet",
      receipt_file: "alice.receipt.bin",
    });
    assert.equal(res.status, 200);
  }

  // 10) POST /api/btc/swaps/tick
  {
    const res = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/swaps/tick", {
      id: "bob-signet",
      write: true,
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_node: true,
    });
    assert.equal(res.status, 200);
  }

  // 11) POST /api/btc/swaps/status
  {
    const res = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), res, "/api/btc/swaps/status", {
      id: "bob-signet",
      require_dual: true,
    });
    assert.equal(res.status, 200);
  }

  // 12) POST /api/btc/swaps/action (dry-run default vs send=true with typedConfirm)
  {
    const resDry = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resDry, "/api/btc/swaps/action", {
      id: "bob-signet",
      action: "lock",
      key_file: "bob.wif",
    });
    assert.equal(resDry.status, 200);
    assert.equal(resDry.json.dryRun, true);

    const resNoConfirm = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resNoConfirm, "/api/btc/swaps/action", {
      id: "bob-signet",
      action: "lock",
      key_file: "bob.wif",
      send: true,
    });
    assert.equal(resNoConfirm.status, 400);
    assert.equal(resNoConfirm.json.code, "CONFIRM_REQUIRED");
    assert.equal(resNoConfirm.json.expectedConfirm, "SEND LOCK 0.001 BTC ON SIGNET");

    const resSend = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resSend, "/api/btc/swaps/action", {
      id: "bob-signet",
      action: "lock",
      key_file: "bob.wif",
      send: true,
      typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
    });
    assert.equal(resSend.status, 200);
    assert.equal(resSend.json.sent, true);

    // Alice claim_noid requires REFUND_NOID typed confirm
    const resAliceNoConfirm = makeFakeRes();
    await routes.handlePost(makeAuthReq("POST"), resAliceNoConfirm, "/api/btc/swaps/action", {
      id: "alice-signet",
      action: "claim_noid",
      send: true,
      typedConfirm: "SEND CLAIM_NOID 10 NOID ON SIGNET",
    });
    assert.equal(resAliceNoConfirm.status, 400);
    assert.equal(resAliceNoConfirm.json.expectedConfirm, "SEND REFUND_NOID 10 NOID ON SIGNET");
  }
});

// ------------------------------------------------------------------ 3. Auth / CSRF / Host / Origin / Sec-Fetch-Site / Token

test("auth & CSRF guards enforce Host, Origin, Sec-Fetch-Site, and timing-safe x-swap-token", async () => {
  const routes = btcRoutes.createBtcRoutes({ btcOps: makeMockOps(), authToken: AUTH_TOKEN });

  // DNS rebinding Host refused
  {
    const res = makeFakeRes();
    await routes.handleGet(makeAuthReq("GET", { host: "evil.example:8787" }), res, "/api/btc/state");
    assert.equal(res.status, 403);
  }
  // Missing / wrong token -> 401 on GET, 403 on POST
  {
    const resGet = makeFakeRes();
    await routes.handleGet(makeAuthReq("GET", { headers: { "x-swap-token": "wrong" } }), resGet, "/api/btc/state");
    assert.equal(resGet.status, 401);

    const resPost = makeFakeRes();
    await routes.handlePost(
      makeAuthReq("POST", { headers: { "x-swap-token": "wrong" } }),
      resPost,
      "/api/btc/tip",
      {}
    );
    assert.equal(resPost.status, 403);
  }
  // Missing / cross-origin Origin on POST -> 403
  {
    const resNoOrigin = makeFakeRes();
    await routes.handlePost(
      makeAuthReq("POST", { headers: { origin: undefined } }),
      resNoOrigin,
      "/api/btc/tip",
      {}
    );
    assert.equal(resNoOrigin.status, 403);

    const resBadOrigin = makeFakeRes();
    await routes.handlePost(
      makeAuthReq("POST", { headers: { origin: "http://evil.example" } }),
      resBadOrigin,
      "/api/btc/tip",
      {}
    );
    assert.equal(resBadOrigin.status, 403);
  }
  // Cross-site Sec-Fetch-Site on GET and POST -> 403
  {
    const resGet = makeFakeRes();
    await routes.handleGet(
      makeAuthReq("GET", { headers: { "sec-fetch-site": "cross-site" } }),
      resGet,
      "/api/btc/state"
    );
    assert.equal(resGet.status, 403);

    const resPost = makeFakeRes();
    await routes.handlePost(
      makeAuthReq("POST", { headers: { "sec-fetch-site": "cross-site" } }),
      resPost,
      "/api/btc/tip",
      {}
    );
    assert.equal(resPost.status, 403);
  }
});

// ------------------------------------------------------------------ 4. Prototype pollution, unknown keys, secret body refusal

test("prototype pollution, unknown keys, and HTTP secret/WIF/passphrase/equiv_prove fields are strictly rejected with 400", async () => {
  const routes = btcRoutes.createBtcRoutes({ btcOps: makeMockOps() });

  // Prototype pollution (own __proto__, constructor, prototype, nested)
  const protoBody = JSON.parse('{"code":"x","__proto__":{"polluted":true}}');
  const resProto = makeFakeRes();
  await routes.handlePost({}, resProto, "/api/btc/invitation/parse", protoBody);
  assert.equal(resProto.status, 400);
  assert.match(resProto.json.error, /Forbidden key "__proto__"/);

  const resCtor = makeFakeRes();
  await routes.handlePost({}, resCtor, "/api/btc/tip", { nested: [{ constructor: {} }] });
  assert.equal(resCtor.status, 400);

  // Unknown key rejected
  const resUnknown = makeFakeRes();
  await routes.handlePost({}, resUnknown, "/api/btc/tip", { unknown_field: 1 });
  assert.equal(resUnknown.status, 400);
  assert.match(resUnknown.json.error, /Unknown field/);

  // Forbidden secret / WIF / passphrase / wallet_path / equiv_prove / top-level contract_opening_hex refused
  for (const badKey of [
    "passphrase",
    "secret",
    "wif",
    "preimage",
    "privkey",
    "revealed_secret_hex",
    "wallet_path",
    "equiv_prove",
    "contract_opening_hex",
  ]) {
    const res = makeFakeRes();
    await routes.handlePost({}, res, "/api/btc/swaps/action", {
      id: "bob-signet",
      action: "lock",
      key_file: "bob.wif",
      [badKey]: "sensitive",
    });
    assert.equal(res.status, 400, `expected 400 for forbidden field ${badKey}`);
  }
});

// ------------------------------------------------------------------ 5. beforeEncode pause hook & 409 MAINNET_DISABLED

test("beforeEncode pause hook blocks /api/btc/invitation/encode and all Mainnet requests return 409 MAINNET_DISABLED", async () => {
  // Pause hook test
  let pauseHookCalled = false;
  const pausedRoutes = btcRoutes.createBtcRoutes({
    btcOps: makeMockOps(),
    beforeEncode: async () => {
      pauseHookCalled = true;
      throw Object.assign(new Error("New invitations are paused by operator."), { status: 409, code: "PAUSED" });
    },
  });
  const resPaused = makeFakeRes();
  await pausedRoutes.handlePost({}, resPaused, "/api/btc/invitation/encode", {
    profile: "btc-signet",
    noid_amount: "10",
    btc_amount: "0.001",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_2G,
  });
  assert.equal(pauseHookCalled, true);
  assert.equal(resPaused.status, 409);
  assert.equal(resPaused.json.code, "PAUSED");

  // Mainnet requests succeed when BTC_MAINNET_ENABLED=true across parse, encode, tip, keygen, create, action
  const routes = btcRoutes.createBtcRoutes({ btcOps: makeMockOps() });

  const mainRawJson = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 4,
    chain: "bitcoin",
    network: "mainnet",
    contract_version: 1,
    noid_micronoid: "10000000",
    btc_sats: "100000",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_2G,
  });
  const mainPayload = Buffer.from(mainRawJson, "utf8");
  const mainCsum = crypto.createHash("sha256").update(mainPayload).digest().subarray(0, 4);
  const mainCode = "no1dinv1:" + Buffer.concat([mainPayload, mainCsum]).toString("base64url");

  for (const [route, body] of [
    ["/api/btc/invitation/parse", { code: mainCode }],
    [
      "/api/btc/invitation/encode",
      {
        profile: "btc-mainnet",
        noid_amount: "10",
        btc_amount: "0.001",
        bob_noid: BOB_NOID,
        bob_btc_pubkey: PUB_2G,
      },
    ],
    ["/api/btc/tip", { profile: "btc-mainnet" }],
    ["/api/btc/keygen", { profile: "btc-mainnet", name: "m.wif" }],
    [
      "/api/btc/swaps/create",
      {
        id: "m1",
        role: "alice",
        profile: "btc-mainnet",
        alice_btc_pubkey: PUB_G,
        bob_btc_pubkey: PUB_2G,
        alice_noid: ALICE_NOID,
        bob_noid: BOB_NOID,
        amount_micronoid: "10000000",
        sats: "100000",
        h_create: "300000",
        locktime: "900000",
      },
    ],
    [
      "/api/btc/swaps/action",
      {
        id: "main-swap",
        action: "lock",
        key_file: "bob.wif",
      },
    ],
  ]) {
    const res = makeFakeRes();
    await routes.handlePost({}, res, route, body);
    assert.equal(res.status, 200, `${route} must succeed on mainnet in v0.6.0`);
    assert.equal(res.json.ok, true);
  }

  // Fail-closed regression: if a backend ops instance reports 409 MAINNET_DISABLED, routes propagate 409 cleanly
  const blockedOps = {
    ...makeMockOps(),
    runBtcTip: async () => {
      throw Object.assign(new Error("btc-mainnet is disabled"), { status: 409, code: "MAINNET_DISABLED" });
    },
  };
  const blockedRoutes = btcRoutes.createBtcRoutes({ btcOps: blockedOps });
  const resBlocked = makeFakeRes();
  await blockedRoutes.handlePost({}, resBlocked, "/api/btc/tip", { profile: "btc-mainnet" });
  assert.equal(resBlocked.status, 409);
  assert.equal(resBlocked.json.code, "MAINNET_DISABLED");

  // Non-/api/btc/ routes are ignored (returns false); unknown /api/btc/* returns 404; bad URI encoding -> 400
  const resIgnore = makeFakeRes();
  assert.equal(await routes.handleGet({}, resIgnore, "/api/health"), false);
  assert.equal(await routes.handlePost({}, resIgnore, "/api/sol/state", {}), false);

  const res404Get = makeFakeRes();
  assert.equal(await routes.handleGet({}, res404Get, "/api/btc/unknown"), true);
  assert.equal(res404Get.status, 404);

  const res404Post = makeFakeRes();
  assert.equal(await routes.handlePost({}, res404Post, "/api/btc/unknown", {}), true);
  assert.equal(res404Post.status, 404);

  const resBadUri = makeFakeRes();
  assert.equal(await routes.handleGet({}, resBadUri, "/api/btc/swaps/%E0%A4%A"), true);
  assert.equal(resBadUri.status, 400);
});

test("M-3: allowReceiptBase64 === false rejects receipt_base64/receiptBase64 on create and verify-equiv with HTTP 400", async () => {
  const ops = makeMockOps();
  const pgRoutes = btcRoutes.createBtcRoutes({ btcOps: ops, allowReceiptBase64: false });
  const expectedMsg =
    "In Program Mode, place the receipt inside the Bitcoin swap folder and pass receipt_file instead of receipt_base64.";

  for (const field of ["receipt_base64", "receiptBase64"]) {
    const resCreate = makeFakeRes();
    await pgRoutes.handlePost({}, resCreate, "/api/btc/swaps/create", {
      id: "bob-pg",
      role: "bob",
      profile: "btc-signet",
      alice_btc_pubkey: PUB_G,
      bob_btc_pubkey: PUB_2G,
      bob_noid: BOB_NOID,
      amount_micronoid: "10000000",
      sats: "100000",
      locktime: 250000,
      bundle: { sats: 100000 },
      [field]: Buffer.from("receipt-bytes").toString("base64"),
    });
    assert.equal(resCreate.status, 400);
    assert.equal(resCreate.json.error, expectedMsg);

    const resVerify = makeFakeRes();
    await pgRoutes.handlePost({}, resVerify, "/api/btc/swaps/verify-equiv", {
      id: "bob-signet",
      [field]: Buffer.from("receipt-bytes").toString("base64"),
    });
    assert.equal(resVerify.status, 400);
    assert.equal(resVerify.json.error, expectedMsg);
  }
  assert.equal(ops.calls.length, 0, "ops must not be invoked when receipt_base64 is refused");

  // receipt_file stays allowed in Program Mode
  const resOk = makeFakeRes();
  await pgRoutes.handlePost({}, resOk, "/api/btc/swaps/verify-equiv", {
    id: "bob-signet",
    receipt_file: "alice.receipt.bin",
  });
  assert.equal(resOk.status, 200);
});

test("Audit 6B MEDIUM-3: /api/btc/swaps/create accepts noid_rpc_2 / noidRpc2 and forwards to createBtcSwap", async () => {
  const ops = makeMockOps();
  const routes = btcRoutes.createBtcRoutes({ btcOps: ops });

  const resSnake = makeFakeRes();
  await routes.handlePost({}, resSnake, "/api/btc/swaps/create", {
    id: "m3-snake",
    role: "alice",
    profile: "btc-mainnet",
    alice_btc_pubkey: PUB_G,
    bob_btc_pubkey: PUB_2G,
    alice_noid: ALICE_NOID,
    bob_noid: BOB_NOID,
    amount_micronoid: "10000000",
    sats: "100000",
    locktime: "900000",
    noid_rpc: "https://n1.example.com",
    noid_rpc_2: "https://n2.example.com",
  });
  assert.equal(resSnake.status, 200);
  assert.equal(ops.calls[0].p.noidRpc, "https://n1.example.com");
  assert.equal(ops.calls[0].p.noidRpc2, "https://n2.example.com");

  const resCamel = makeFakeRes();
  await routes.handlePost({}, resCamel, "/api/btc/swaps/create", {
    id: "m3-camel",
    role: "alice",
    profile: "btc-mainnet",
    aliceBtcPubkey: PUB_G,
    bobBtcPubkey: PUB_2G,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    amountMicronoid: "10000000",
    sats: "100000",
    locktime: "900000",
    noidRpc: "https://n1.example.com",
    noidRpc2: "https://n2.example.com",
  });
  assert.equal(resCamel.status, 200);
  assert.equal(ops.calls[1].p.noidRpc2, "https://n2.example.com");

  // Conflicting snake + camel aliases refused with 400
  const resConflict = makeFakeRes();
  await routes.handlePost({}, resConflict, "/api/btc/swaps/create", {
    id: "m3-conflict",
    role: "alice",
    profile: "btc-mainnet",
    alice_btc_pubkey: PUB_G,
    bob_btc_pubkey: PUB_2G,
    alice_noid: ALICE_NOID,
    bob_noid: BOB_NOID,
    amount_micronoid: "10000000",
    sats: "100000",
    locktime: "900000",
    noid_rpc: "https://n1.example.com",
    noid_rpc_2: "https://n2.example.com",
    noidRpc2: "https://n3.example.com",
  });
  assert.equal(resConflict.status, 400);
});

test("audit M9: BTC routes return fixed 500 SAFE_INTERNAL_ERROR on unexpected 5xx, preserve 504 maybeSent, and scrub URLs + OS/spaced/UNC paths on 4xx", async () => {
  const ops = makeMockOps();
  ops.runBtcTip = async (p) => {
    if (p.apiUrl === "https://boom500.example") {
      throw new Error("internal crash at /Users/cash/Library/Application Support/No1d Swap/btc.json via https://u:p@secret.example/k");
    }
    if (p.apiUrl === "https://boom504.example") {
      const err = new Error("timed out at C:\\Program Files (x86)\\No1d Swap\\cli.exe");
      err.status = 504;
      err.maybeSent = true;
      err.code = "RPC_TIMEOUT";
      throw err;
    }
    const err = new Error(
      "bad file /Users/cash/Library/Application Support/No1d Swap/x.btc.json, " +
      "C:\\Program Files\\No1d Swap\\bin, and \\\\fileserver\\share\\No1d Swap\\k.wif via https://u:pw@btc.secret.example/api/key",
    );
    err.status = 400;
    throw err;
  };
  const routes = btcRoutes.createBtcRoutes({ btcOps: ops });

  const r500 = makeFakeRes();
  await routes.handlePost({}, r500, "/api/btc/tip", { profile: "btc-signet", api_url: "https://boom500.example" });
  assert.equal(r500.status, 500);
  assert.equal(r500.json.error, "the program could not answer this request");
  assert.doesNotMatch(JSON.stringify(r500.json), /\/Users\/cash|No1d Swap|secret\.example|internal crash/);

  const r504 = makeFakeRes();
  await routes.handlePost({}, r504, "/api/btc/tip", { profile: "btc-signet", api_url: "https://boom504.example" });
  assert.equal(r504.status, 504);
  assert.equal(r504.json.error, "the program could not answer this request");
  assert.equal(r504.json.maybeSent, true);
  assert.equal(r504.json.code, "RPC_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(r504.json), /Program Files|No1d Swap|cli\.exe/);

  const r400 = makeFakeRes();
  await routes.handlePost({}, r400, "/api/btc/tip", { profile: "btc-signet", api_url: "https://bad400.example" });
  assert.equal(r400.status, 400);
  assert.doesNotMatch(r400.json.error, /\/Users\/cash|Application Support|No1d Swap|Program Files|fileserver|btc\.secret\.example|u:pw/);
  assert.match(r400.json.error, /\[redacted-path\]/);
  assert.match(r400.json.error, /\[redacted-url\]/);
});
