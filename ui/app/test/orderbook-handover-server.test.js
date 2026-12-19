"use strict";
/*
 * Track 3C Server Integration Tests for Orderbook Handover & Companion kind 32872 Publishing.
 *
 * Covers:
 *  - Live orderbook relay feed (`includeHandoverCaps: true` over fixed `orderbook.RELAYS`)
 *    surfacing `order.handover = { v: 1, pub } | null` on `GET /api/orderbook/orders`
 *  - `POST /api/orderbook/handover/take` (EVM & Solana), `GET /api/orderbook/handover/status`,
 *    and `POST /api/orderbook/handover/cancel` (Amendment F)
 *  - Read-only `403`, `newSwapNotice.unsafe` `403`, allowlist / secret-key / prototype-pollution `400`
 *  - Strictly sanitized 10-field status projection (ZERO keys, secrets, or raw bundle JSON)
 *  - EVM (`POST /api/swaps/:id/offer/post` + `POST /api/offerpost/post`) & Solana (`POST /api/sol/offer/post`)
 *    `enable_handover: true` publishing unchanged `kind 32871` + companion `kind 32872`, vault-sealed
 *    `board-keys.json` ONLY (zero `hsec` in `offer-post.json`), and closing `kind 32872` on withdraw
 *  - Clean shutdown (`stop()` / `close()`) with zero dangling timers or sockets
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const serverMod = require("../server");
const ob = require("../lib/orderbook");
const op = require("../lib/offerpost");
const inv = require("../lib/invitation");
const solInv = require("../lib/sol-invitation");
const solOps = require("../lib/sol-ops");
const note = require("../lib/board/note");
const { FILE: BOARD_KEYS_FILE } = require("../lib/board/keys");
const { HANDOVER_RELAYS } = require("../lib/board/orderbook-handover");
const programsettings = require("../lib/programsettings");
const { makeEnv } = require("./program-harness");
const { makeSettings, BOB_ETH, BOB_NOID, ALICE_NOID, ALICE_ETH } = require("./steps-fixtures/settings");
const { matchesAny } = require("../lib/board/relay");
const { FakeNetwork, until } = require("./board-fake-relay");

function broadcastToRelay(relay, ev) {
  relay.store(ev);
  for (const c of relay.conns) {
    for (const [subId, filters] of c.subs) {
      if (matchesAny(ev, filters)) relay.send(c, subId, ev);
    }
  }
}

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO_ROOT, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO_ROOT, "sol", "src", "ed25519.js"));

const NOW_S = 1_800_000_000;
const SEPOLIA_HTLC = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const SOL_DEVNET_PROG = solOps.DEVNET_SUGGESTED_PROGRAM_ID;
const BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x51)).publicKey32);
const ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x52)).publicKey32);

const SANITIZED_SESSION_KEYS = [
  "chain_family",
  "check_line",
  "error",
  "offer_id",
  "role",
  "state",
  "step_label",
  "swap_id",
  "updated_at",
  "verified",
];

function makeRealAesSealer(masterKey = crypto.randomBytes(32)) {
  return (runId) => {
    assert.match(runId, /^[0-9a-f]{32}$/, "vault.boardSealer must be called with a 32-lower-hex runId");
    const subKey = crypto.createHmac("sha256", masterKey).update(runId).digest();
    return {
      seal(plain, fileName) {
        const nonce = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", subKey, nonce);
        cipher.setAAD(Buffer.from(String(fileName)));
        const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
        return Buffer.from(
          JSON.stringify({
            v: 1,
            alg: "AES-256-GCM",
            nonce: nonce.toString("hex"),
            ct: ct.toString("hex"),
            tag: cipher.getAuthTag().toString("hex"),
          }) + "\n",
        );
      },
      open(sealed, fileName) {
        const obj = JSON.parse(sealed.toString("utf8"));
        const decipher = crypto.createDecipheriv("aes-256-gcm", subKey, Buffer.from(obj.nonce, "hex"));
        decipher.setAAD(Buffer.from(String(fileName)));
        decipher.setAuthTag(Buffer.from(obj.tag, "hex"));
        return Buffer.concat([decipher.update(Buffer.from(obj.ct, "hex")), decipher.final()]);
      },
    };
  };
}

function setupFakeRelays() {
  const net = new FakeNetwork();
  const relays = HANDOVER_RELAYS.map((url) => net.add(url));
  return { net, relays };
}

function makeStubPublisher() {
  const sent = [];
  const fn = async (ev) => {
    sent.push(ev);
    return { accepted: 3, total: 3 };
  };
  fn.sent = sent;
  return fn;
}

function oneTag(ev, name) {
  const m = (ev.tags || []).filter((t) => Array.isArray(t) && t[0] === name);
  return m.length === 1 && m[0].length === 2 ? m[0][1] : null;
}

function makeNostrKeypair() {
  const secret = note.generateSecretKey();
  return { secret, pub: note.getPublicKey(secret) };
}

function bobWithKey(env) {
  const s = env.addSwap({ role: "bob", settings: { contract: SEPOLIA_HTLC } });
  fs.writeFileSync(path.join(s.dir, "wallet-addresses.txt"), `ROLE=bob\nBOB_ETH=${BOB_ETH}\n`);
  return s;
}

function buildEvmSepoliaInvite() {
  const settings = makeSettings({
    role: "bob",
    contract: SEPOLIA_HTLC,
    amount_micronoid: "10000000",
    amount_wei: "1000000000000000",
    alice_noid: null,
    alice_eth: null,
    bob_eth: null,
  });
  return inv.encodeCode(settings, BOB_ETH);
}

function buildSolDevnetInvite() {
  return solInv.encodeSolInvite(
    solInv.buildSolInvitation({
      network: "devnet",
      asset: "SOL",
      mint: null,
      program: SOL_DEVNET_PROG,
      contract_version: 2,
      noid_micronoid: "10000000",
      sol_amount_units: "500000000",
      bob_noid: BOB_NOID,
      bob_sol: BOB_SOL,
    }),
  );
}

function httpJson(port, method, urlPath, headers, bodyText) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(bodyText !== undefined
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(bodyText) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ status: res.statusCode, body, text });
        });
      },
    );
    req.on("error", reject);
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

// ------------------------------------------------------------------ 1. Live Orderbook Feed (includeHandoverCaps: true) -> GET /api/orderbook/orders

test("1. Live orderbook relay feed subscribes with includeHandoverCaps: true and GET /api/orderbook/orders surfaces order.handover", async () => {
  const env = makeEnv();
  const { net, relays } = setupFakeRelays();
  let clockMs = NOW_S * 1000;
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const { srv, api } = await env.start({
      now: () => clockMs,
      orderbookWebSocket: net.WebSocket,
      orderbookPoolOpts: { backoff: [10, 20] },
    });

    await srv.orderbookRelayFeed.ready(1, 3000);
    await until(() => relays.some((r) => [...r.conns].some((c) => c.subs.size > 0)), 3000);
    // Verify the live subscription sent a filter for companion kind 32872 (`no1d-swap-handover-v1`)!
    const allFilters = relays.flatMap((r) => [...r.conns].flatMap((c) => [...c.subs.values()].flat()));
    assert.ok(
      allFilters.some((f) => Array.isArray(f.kinds) && f.kinds.includes(32872) && Array.isArray(f["#t"]) && f["#t"].includes("no1d-swap-handover-v1")),
      "orderbook relay feed MUST subscribe with { includeHandoverCaps: true }",
    );

    // Publish an open kind 32871 order + companion kind 32872 capability to the fake relay
    const posterKp = makeNostrKeypair();
    const hpub = makeNostrKeypair().pub;
    const d = crypto.randomBytes(16).toString("hex");
    const inviteCode = buildEvmSepoliaInvite();
    const invFields = inv.parseCode(inviteCode).fields;
    const mainEv = await ob.buildOrderEventAsync({
      secret: posterKp.secret,
      d,
      now: NOW_S,
      powBits: 18,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      contract_version: invFields.contract_version,
      noid_micro: "10000000",
      quote_units: "1000000000000000",
      maker_noid: BOB_NOID,
      maker_quote_addr: BOB_ETH,
      invite: inviteCode,
      note: "handover ready",
    });
    const capEv = await ob.buildHandoverCapEventAsync({
      privkeyHex: posterKp.secret.toString("hex"),
      d,
      offerId: mainEv.id,
      hpub,
      status: "open",
      now: NOW_S,
      expiration: NOW_S + 3600,
      powBits: 16,
    });
    broadcastToRelay(relays[0], mainEv);
    broadcastToRelay(relays[0], capEv);

    let r;
    await until(async () => {
      r = await api("GET", "/api/orderbook/orders?chain=eth&network=sepolia&asset=ETH");
      return r.status === 200 && Array.isArray(r.body.orders) && r.body.orders.length === 1 && r.body.orders[0].handover !== null;
    }, 3000);

    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.orders.length, 1);
    assert.equal(r.body.orders[0].id, mainEv.id);
    assert.deepEqual(r.body.orders[0].handover, { v: 1, pub: hpub });

    // Closing the companion kind 32872 clears order.handover back to null!
    const closeCapEv = await ob.buildHandoverCapEventAsync({
      privkeyHex: posterKp.secret.toString("hex"),
      d,
      offerId: mainEv.id,
      hpub,
      status: "closed",
      now: NOW_S + 5,
      expiration: NOW_S + 3600,
      powBits: 16,
    });
    broadcastToRelay(relays[0], closeCapEv);

    await until(async () => {
      r = await api("GET", "/api/orderbook/orders?chain=eth&network=sepolia&asset=ETH");
      return r.status === 200 && r.body.orders.length === 1 && r.body.orders[0].handover === null;
    }, 3000);
    assert.equal(r.body.orders[0].handover, null);

    await srv.stop();
    assert.equal(srv.orderbookRelayFeed.isStarted(), false);
    assert.equal(relays.every((rl) => rl.conns.size === 0), true, "all relay sockets must close on stop()");
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 2. Take / Status / Cancel Lifecycle (EVM + Solana) & Sanitization

test("2. POST /api/orderbook/handover/take, GET /status, POST /cancel work for EVM & Solana with strictly sanitized output and zero secret leaks", async () => {
  const env = makeEnv();
  const { net, relays } = setupFakeRelays();
  const clockMs = NOW_S * 1000;
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    // Save valid payout addresses in program settings for EVM
    const cur = programsettings.loadSafe(env.dataDir).settings;
    programsettings.save(env.dataDir, { ...cur, noid_payout: ALICE_NOID, eth_payout: ALICE_ETH });

    const { srv, api } = await env.start({
      now: () => clockMs,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      handoverOwn: ({ chainFamily }) =>
        chainFamily === "sol"
          ? { noidPayout: ALICE_NOID, solPayout: ALICE_SOL }
          : { noidPayout: ALICE_NOID, ethPayout: ALICE_ETH },
      sol: { pinnedPrograms: { devnet: SOL_DEVNET_PROG } },
    });

    const evmOfferId = "1a".repeat(32);
    const solOfferId = "2b".repeat(32);
    const makerHpubEvm = makeNostrKeypair().pub;
    const makerHpubSol = makeNostrKeypair().pub;

    // Empty status initially
    const emptySt = await api("GET", "/api/orderbook/handover/status");
    assert.equal(emptySt.status, 200);
    assert.deepEqual(emptySt.body, { ok: true, sessions: [] });

    // Start EVM taker handshake
    const takeEvm = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evmOfferId,
      invite: buildEvmSepoliaInvite(),
      chain: "eth",
      asset: "ETH",
      handover_pub: makerHpubEvm,
      handover_v: 1,
      role: "alice",
    });
    assert.equal(takeEvm.status, 200, JSON.stringify(takeEvm.body));
    assert.equal(takeEvm.body.ok, true);
    const evmSess = takeEvm.body.session;
    assert.deepEqual(Object.keys(evmSess).sort(), SANITIZED_SESSION_KEYS);
    assert.equal(evmSess.offer_id, evmOfferId);
    assert.equal(evmSess.role, "alice");
    assert.equal(evmSess.chain_family, "evm");
    assert.equal(evmSess.state, "waiting_maker");
    assert.equal(evmSess.verified, false);
    assert.equal(evmSess.check_line, null);

    // Duplicate take on active offer -> 409
    const dupTake = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evmOfferId,
      invite: buildEvmSepoliaInvite(),
      chain: "eth",
      asset: "ETH",
      handover_pub: makerHpubEvm,
      handover_v: 1,
      role: "alice",
    });
    assert.equal(dupTake.status, 409);

    // Start Solana taker handshake
    const takeSol = await api("POST", "/api/orderbook/handover/take", {
      offer_id: solOfferId,
      invite: buildSolDevnetInvite(),
      chain: "sol",
      asset: "SOL",
      handover_pub: makerHpubSol,
      handover_v: 1,
      role: "alice",
    });
    assert.equal(takeSol.status, 200, JSON.stringify(takeSol.body));
    assert.deepEqual(Object.keys(takeSol.body.session).sort(), SANITIZED_SESSION_KEYS);
    assert.equal(takeSol.body.session.chain_family, "sol");

    // GET /status lists both; filtered ?offer_id= returns only matching one; ZERO keys/secrets/paths leaked!
    const allSt = await api("GET", "/api/orderbook/handover/status");
    assert.equal(allSt.status, 200);
    assert.equal(allSt.body.sessions.length, 2);
    for (const s of allSt.body.sessions) {
      assert.deepEqual(Object.keys(s).sort(), SANITIZED_SESSION_KEYS);
    }
    const rawJson = JSON.stringify(allSt.body);
    const mgr = srv.getHandoverManager({ create: false });
    assert.ok(mgr, "handoverManager should be instantiated after take");
    for (const entry of mgr.takers.values()) {
      assert.ok(!rawJson.includes(entry.ourPub), "status must NEVER leak ourPub / takePub");
      assert.ok(!rawJson.includes(entry.hpub), "status must NEVER leak peerKey / hpub");
      assert.ok(!rawJson.includes(entry.dir), "status must NEVER leak filesystem paths");
    }
    assert.doesNotMatch(rawJson, /\bhsec\b|\btakeKey\b|\btake_key\b|\bourPub\b|\bpeerKey\b|\bopening_hex\b|\bbundle\b/i);

    const oneSt = await api("GET", `/api/orderbook/handover/status?offer_id=${solOfferId}`);
    assert.equal(oneSt.status, 200);
    assert.equal(oneSt.body.sessions.length, 1);
    assert.equal(oneSt.body.sessions[0].offer_id, solOfferId);

    // Cancel EVM session (Amendment F: returns sanitized cancelled session, does NOT kill active Solana session)
    const cancelRes = await api("POST", "/api/orderbook/handover/cancel", { offer_id: evmOfferId });
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));
    assert.equal(cancelRes.body.ok, true);
    assert.deepEqual(Object.keys(cancelRes.body.session).sort(), SANITIZED_SESSION_KEYS);
    assert.equal(cancelRes.body.session.state, "cancelled");
    assert.equal(cancelRes.body.session.verified, false);

    // Unknown offer cancel -> 404
    const missCancel = await api("POST", "/api/orderbook/handover/cancel", { offer_id: "ff".repeat(32) });
    assert.equal(missCancel.status, 404);

    // Clean shutdown closes all relay sockets & timers
    await srv.stop();
    assert.equal(relays.every((rl) => rl.conns.size === 0), true, "all handover sockets must close on stop()");
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 3. Security Guards: Read-Only 403, Pause Notice 403, Allowlist / Secret-Key / Proto-Pollution 400

test("3. Adversarial guards: read-only 403, newSwapNotice.unsafe 403 on /take (not /cancel!), allowlist/secret-key/prototype-pollution 400", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    let unsafeFlag = false;
    env.program.updateStatus = () => (unsafeFlag ? { unsafeForNewSwaps: true, unsafeNote: "Emergency pause active" } : { unsafeForNewSwaps: false });

    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      handoverOwn: () => ({ noidPayout: ALICE_NOID, ethPayout: ALICE_ETH }),
    });

    const offerId = "3c".repeat(32);
    const hpub = makeNostrKeypair().pub;
    const validTake = {
      offer_id: offerId,
      invite: buildEvmSepoliaInvite(),
      chain: "eth",
      asset: "ETH",
      handover_pub: hpub,
      handover_v: 1,
      role: "alice",
    };

    // 3a. Prototype pollution rejected with 400 (raw JSON body so __proto__ key reaches JSON.parse reviver)
    const protoReq = (urlPath, rawJson) =>
      new Promise((resolve) => {
        const { Readable } = require("node:stream");
        const req = Readable.from([Buffer.from(rawJson)]);
        req.method = "POST";
        req.url = urlPath;
        req.headers = {
          host: "app",
          origin: "no1d://app",
          "sec-fetch-site": "same-origin",
          "x-swap-token": srv.token,
          "content-type": "application/json",
        };
        srv.mark(req);
        const res = {
          status: 0,
          chunks: [],
          writeHead(s) {
            this.status = s;
          },
          end(b) {
            const text = Buffer.isBuffer(b) ? b.toString("utf8") : String(b || "");
            resolve({ status: this.status, body: JSON.parse(text) });
          },
        };
        srv.handler(req, res);
      });

    for (const badJson of [
      `{"offer_id":"${offerId}","__proto__":{"polluted":true}}`,
      `{"offer_id":"${offerId}","constructor":{"prototype":{"x":1}}}`,
      `{"offer_id":"${offerId}","prototype":{}}`,
    ]) {
      const r1 = await protoReq("/api/orderbook/handover/take", badJson);
      assert.equal(r1.status, 400, `proto pollution must be 400 on /take: ${badJson}`);
      const r2 = await protoReq("/api/orderbook/handover/cancel", badJson);
      assert.equal(r2.status, 400, `proto pollution must be 400 on /cancel: ${badJson}`);
    }

    // 3b. Secret-key & allowlist rejections -> 400
    for (const secretField of ["hsec", "takeKey", "take_key", "privkey", "private_key", "secret", "passphrase", "mnemonic", "unknown_extra"]) {
      const r = await api("POST", "/api/orderbook/handover/take", { ...validTake, [secretField]: "deadbeef" });
      assert.equal(r.status, 400, `field "${secretField}" must be rejected with 400 on /take`);
      const rc = await api("POST", "/api/orderbook/handover/cancel", { offer_id: offerId, [secretField]: "deadbeef" });
      assert.equal(rc.status, 400, `field "${secretField}" must be rejected with 400 on /cancel`);
    }

    // 3c. Invalid parameters on /take and /status -> 400 / 422
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, offer_id: "not-hex" })).status, 400);
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, handover_v: 2 })).status, 400);
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, handover_pub: "00".repeat(32) })).status, 400);
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, chain: "btc" })).status, 400);
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, role: "bob" })).status, 400);
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, asset: "USDC" })).status, 422);
    assert.equal((await api("GET", "/api/orderbook/handover/status?unknown=1")).status, 400);
    assert.equal((await api("GET", "/api/orderbook/handover/status?offer_id=bad")).status, 400);

    // 3d. newSwapNotice.unsafe === true -> refuses /take with 403!
    unsafeFlag = true;
    const pausedTake = await api("POST", "/api/orderbook/handover/take", validTake);
    assert.equal(pausedTake.status, 403, JSON.stringify(pausedTake.body));
    assert.equal(pausedTake.body.code, "NEW_SWAP_PAUSED");

    // Start when unpaused, then re-enable pause notice -> /cancel MUST STILL work (Amendment F)!
    unsafeFlag = false;
    const started = await api("POST", "/api/orderbook/handover/take", validTake);
    assert.equal(started.status, 200);
    unsafeFlag = true;
    const cancelWhilePaused = await api("POST", "/api/orderbook/handover/cancel", { offer_id: offerId });
    assert.equal(cancelWhilePaused.status, 200, "Amendment F: cancel must never be blocked by pause notice");

    // 3e. Read-only mode in Program Mode -> refuses /take and /cancel with 403 (while GET /status still works)
    unsafeFlag = false;
    env.program.readOnly = true;
    assert.equal((await api("POST", "/api/orderbook/handover/take", { ...validTake, offer_id: "4d".repeat(32) })).status, 403);
    assert.equal((await api("POST", "/api/orderbook/handover/cancel", { offer_id: offerId })).status, 403);
    assert.equal((await api("GET", "/api/orderbook/handover/status")).status, 200);
    env.program.readOnly = false;

    await srv.stop();
  } finally {
    await env.cleanup();
  }

  // 3f. Standalone createServer without --allow-actions -> refuses /take & /cancel with 403, closes cleanly with zero dangling timers!
  const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-ho-ro-"));
  const cfgPath = path.join(tmpCfgDir, "swaps.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ swaps: [] }));
  const roSrv = serverMod.createServer({ config: cfgPath, mock: true, host: "127.0.0.1", port: 0, allowActions: false, autopilotIntervalMs: 0 });
  try {
    await new Promise((resolve) => roSrv.listen(0, "127.0.0.1", resolve));
    const port = roSrv.address().port;
    const baseHeaders = {
      origin: `http://127.0.0.1:${port}`,
      "sec-fetch-site": "same-origin",
      "x-swap-token": roSrv.runToken,
    };
    const rTake = await httpJson(port, "POST", "/api/orderbook/handover/take", baseHeaders, JSON.stringify({ offer_id: "5e".repeat(32) }));
    assert.equal(rTake.status, 403);
    const rCancel = await httpJson(port, "POST", "/api/orderbook/handover/cancel", baseHeaders, JSON.stringify({ offer_id: "5e".repeat(32) }));
    assert.equal(rCancel.status, 403);
    const rStatus = await httpJson(port, "GET", "/api/orderbook/handover/status", baseHeaders);
    assert.equal(rStatus.status, 200);
    assert.deepEqual(rStatus.body, { ok: true, sessions: [] });
  } finally {
    await new Promise((resolve) => roSrv.close(resolve));
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 4. EVM & Solana Offer Posting with enable_handover + Withdraw Close

test("4. EVM (POST /api/swaps/:id/offer/post + /api/offerpost/post) & Solana (POST /api/sol/offer/post) with enable_handover publish companion kind 32872, seal hsec in board-keys.json ONLY, and close on withdraw", async () => {
  const env = makeEnv();
  const pub = makeStubPublisher();
  let clockMs = NOW_S * 1000;
  try {
    let vaultUnlocked = true;
    env.program.vault.ready = () => (vaultUnlocked ? { ok: true } : { ok: false, why: "vault locked" });
    env.program.vault.boardSealer = makeRealAesSealer();

    const bobSwap1 = bobWithKey(env);
    const bobSwap2 = bobWithKey(env);

    const fakeSolOps = {
      makeOfferKey: async ({ offerDir }) => {
        const keyFile = path.join(offerDir, "sol-key.json");
        fs.writeFileSync(keyFile, JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "opaque" } }) + "\n", { flag: "wx", mode: 0o600 });
        return { pubkey: BOB_SOL, keyFile };
      },
      listSolSwaps: () => ({ swaps: [] }),
      listSolAtStake: () => [],
    };

    const { srv, api } = await env.start({
      now: () => clockMs,
      offerPublisher: pub,
      sol: { solOps: fakeSolOps },
    });

    // 4a. EVM via POST /api/swaps/:id/offer/post with enable_handover: true
    const pv1 = (await api("POST", "/api/offerpost/preview", { swap: bobSwap1.id, note: "evm ho", mark_taken: true })).body.preview;

    // Non-boolean enable_handover or secret field -> 400
    assert.equal(
      (await api("POST", `/api/swaps/${bobSwap1.id}/offer/post`, { note: "evm ho", mark_taken: true, digest: pv1.digest, enable_handover: "yes" })).status,
      400,
    );
    assert.equal(
      (await api("POST", `/api/swaps/${bobSwap1.id}/offer/post`, { note: "evm ho", mark_taken: true, digest: pv1.digest, enable_handover: true, hsec: "aa".repeat(32) })).status,
      400,
    );

    // Vault locked -> 409 VAULT_LOCKED, nothing sent!
    vaultUnlocked = false;
    const lockedRes = await api("POST", `/api/swaps/${bobSwap1.id}/offer/post`, {
      note: "evm ho",
      mark_taken: true,
      digest: pv1.digest,
      enable_handover: true,
    });
    assert.equal(lockedRes.status, 409);
    assert.equal(pub.sent.length, 0);

    // Vault unlocked -> publishes kind 32871 (unchanged) + companion kind 32872 (open)
    vaultUnlocked = true;
    const postEvm = await api("POST", `/api/swaps/${bobSwap1.id}/offer/post`, {
      note: "evm ho",
      mark_taken: true,
      digest: pv1.digest,
      enable_handover: true,
    });
    assert.equal(postEvm.status, 200, JSON.stringify(postEvm.body));
    assert.equal(postEvm.body.offer.handover_enabled, true);
    assert.match(postEvm.body.offer.handover_pub, /^[0-9a-f]{64}$/);
    assert.equal(pub.sent.length, 2);
    assert.equal(pub.sent[0].kind, 32871);
    assert.equal(pub.sent[1].kind, 32872);
    assert.equal(oneTag(pub.sent[1], "status"), "open");
    assert.equal(oneTag(pub.sent[1], "hpub"), postEvm.body.offer.handover_pub);
    assert.equal(oneTag(pub.sent[1], "e"), pub.sent[0].id);

    // Sealed board-keys.json exists in bobSwap1.dir; offer-post.json contains ZERO hsec!
    const sealedKeysRaw = fs.readFileSync(path.join(bobSwap1.dir, BOARD_KEYS_FILE), "utf8");
    assert.match(sealedKeysRaw, /"AES-256-GCM"/, "hsec must be vault-sealed in board-keys.json");
    const offerPostRaw = fs.readFileSync(path.join(bobSwap1.dir, op.FILE), "utf8");
    assert.doesNotMatch(offerPostRaw, /\bhsec\b|\btakeKey\b|\bhandover_sec\b/i);
    assert.ok(offerPostRaw.includes(postEvm.body.offer.handover_pub));

    // Withdraw EVM offer -> closes companion kind 32872 + kind 32871 + NIP-09 kind 5 deletion
    clockMs += 5000;
    const withdrawEvm = await api("POST", "/api/offerpost/status", { swap: bobSwap1.id, status: "closed", withdraw: true });
    assert.equal(withdrawEvm.status, 200);
    const evmClosedCap = pub.sent.find((e) => e.kind === 32872 && oneTag(e, "status") === "closed" && oneTag(e, "hpub") === postEvm.body.offer.handover_pub);
    assert.ok(evmClosedCap, "withdraw must close EVM companion kind 32872");

    // 4b. EVM via legacy POST /api/offerpost/post with enable_handover: true also works cleanly
    const pv2 = (await api("POST", "/api/offerpost/preview", { swap: bobSwap2.id, note: "", mark_taken: false })).body.preview;
    const beforeLen = pub.sent.length;
    const postEvm2 = await api("POST", "/api/offerpost/post", {
      swap: bobSwap2.id,
      note: "",
      mark_taken: false,
      digest: pv2.digest,
      enable_handover: true,
    });
    assert.equal(postEvm2.status, 200, JSON.stringify(postEvm2.body));
    assert.equal(pub.sent.length, beforeLen + 2);
    assert.equal(pub.sent[beforeLen].kind, 32871);
    assert.equal(pub.sent[beforeLen + 1].kind, 32872);

    // 4c. Solana via POST /api/sol/offer/post with enable_handover: true + withdraw closes companion kind 32872
    const prepSol = await api("POST", "/api/sol/offer/prepare", {
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_noid: BOB_NOID,
    });
    assert.equal(prepSol.status, 200, JSON.stringify(prepSol.body));
    const solOfferId = prepSol.body.offer.offer;
    const pvSol = (await api("POST", "/api/sol/offer/preview", { offer: solOfferId, note: "sol ho", mark_taken: true })).body.preview;

    // Non-boolean enable_handover or secret field -> 400
    assert.equal(
      (await api("POST", "/api/sol/offer/post", { offer: solOfferId, note: "sol ho", mark_taken: true, digest: pvSol.digest, enable_handover: 1 })).status,
      400,
    );
    assert.equal(
      (await api("POST", "/api/sol/offer/post", { offer: solOfferId, note: "sol ho", mark_taken: true, digest: pvSol.digest, enable_handover: true, hsec: "aa".repeat(32) })).status,
      400,
    );

    const beforeSolLen = pub.sent.length;
    const postSol = await api("POST", "/api/sol/offer/post", {
      offer: solOfferId,
      note: "sol ho",
      mark_taken: true,
      digest: pvSol.digest,
      enable_handover: true,
    });
    assert.equal(postSol.status, 200, JSON.stringify(postSol.body));
    assert.equal(postSol.body.offer.handover_enabled, true);
    assert.match(postSol.body.offer.handover_pub, /^[0-9a-f]{64}$/);
    assert.equal(pub.sent.length, beforeSolLen + 2);
    const solMainEv = pub.sent[beforeSolLen];
    const solCapEv = pub.sent[beforeSolLen + 1];
    assert.equal(solMainEv.kind, 32871);
    assert.equal(solCapEv.kind, 32872);
    assert.equal(oneTag(solCapEv, "status"), "open");
    assert.equal(oneTag(solCapEv, "e"), solMainEv.id);
    assert.equal(oneTag(solCapEv, "hpub"), postSol.body.offer.handover_pub);

    // Withdraw Solana offer -> closes companion kind 32872
    clockMs += 5000;
    const withdrawSol = await api("POST", "/api/sol/offer/status", { offer: solOfferId, status: "closed", withdraw: true });
    assert.equal(withdrawSol.status, 200);
    const solClosedCap = pub.sent.find((e) => e.kind === 32872 && oneTag(e, "status") === "closed" && oneTag(e, "hpub") === postSol.body.offer.handover_pub);
    assert.ok(solClosedCap, "withdraw must close Solana companion kind 32872");

    // Verify srv.maxBody stays 16384
    assert.equal(srv.maxBody, 16384);

    await srv.stop();
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 5. Clean Shutdown with Zero Dangling Timers

test("5. Clean shutdown: startProgramServer with live orderbook feed + active handover manager + timerMs stops with zero dangling timers", async () => {
  const env = makeEnv();
  const { net, relays } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      timerMs: 50,
      orderbookWebSocket: net.WebSocket,
      handoverWebSocket: net.WebSocket,
      orderbookPoolOpts: { backoff: [10, 20] },
      handoverPoolOpts: { backoff: [10, 20] },
      handoverOwn: () => ({ noidPayout: ALICE_NOID, ethPayout: ALICE_ETH }),
    });

    await srv.orderbookRelayFeed.ready(1, 3000);
    const r = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "6f".repeat(32),
      invite: buildEvmSepoliaInvite(),
      chain: "eth",
      asset: "ETH",
      handover_pub: makeNostrKeypair().pub,
      handover_v: 1,
      role: "alice",
    });
    assert.equal(r.status, 200);

    const mgr = srv.getHandoverManager({ create: false });
    assert.equal(mgr.started, true);
    assert.equal(srv.orderbookRelayFeed.isStarted(), true);

    await srv.stop();
    assert.equal(mgr.started, false);
    assert.equal(mgr.pool, null);
    assert.equal(srv.orderbookRelayFeed.isStarted(), false);
    assert.equal(relays.every((rl) => rl.conns.size === 0), true, "zero open relay clients after stop()");
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 6. [C-1] Production Handover Callbacks, Sol Autopilot Gate & Check-Line Surfacing

test("6. [C-1] Default createProgramHandoverCallbacks wired automatically, writes .sol.handover.json + handover-checked.json, surfaces check_line & gates solAutopilot", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const evmSwap = bobWithKey(env);
    const solDir = path.join(env.program.dataDir, "sol");
    fs.mkdirSync(solDir, { recursive: true, mode: 0o700 });

    const digestSol = "ab".repeat(32);
    const digestEvm = "cd".repeat(32);
    let currentBundleDigest = digestSol;
    const solSwapId = "demo-ho";
    const solSwapPath = path.join(solDir, `${solSwapId}.sol.json`);
    fs.writeFileSync(solSwapPath, JSON.stringify({ v: 1, id: solSwapId }) + "\n", { mode: 0o600 });

    const fakeSolSwap = {
      id: solSwapId,
      fileName: `${solSwapId}.sol.json`,
      role: "bob",
      profile: "sol-devnet",
      asset: "sol",
      assetSymbol: "SOL",
      mint: "11111111111111111111111111111111",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      hasSolKey: true,
      bobSender: BOB_SOL,
      aliceReceiver: ALICE_SOL,
      bobNoid: BOB_NOID,
      aliceNoid: ALICE_NOID,
      amountMicronoid: "10000000",
      solAmountUnits: "500000000",
      programId: SOL_DEVNET_PROG,
      hashlock: "11".repeat(32),
      contractRoot: "22".repeat(32),
      hCreate: 100,
      deadlineHeight: 200,
      lockByHeight: 150,
      timelock: NOW_S + 7200,
      mainnetBlocked: false,
      lastVerdict: { action: "lock_sol", blockers: [], checkedAtUnix: NOW_S, noidTip: 120 },
      deposit: { address: BOB_SOL },
    };

    let depositPlanCalled = 0;
    const fakeSolOps = {
      ...solOps.createSolOps({ solDir }),
      getSwap: (id) => {
        if (id === solSwapId) return { ...fakeSolSwap };
        throw Object.assign(new Error("not found"), { status: 404 });
      },
      listSolSwaps: () => ({ swaps: [{ ...fakeSolSwap }] }),
      listSolAtStake: () => [],
      runSolBundleDigest: async ({ id }) => {
        assert.equal(id, solSwapId);
        return {
          ok: true,
          bundle_digest: currentBundleDigest,
          bundle_check: currentBundleDigest.slice(0, 16),
          opening_hex_len: 64,
        };
      },
      runSolTick: async () => ({ ok: true, tick: { action: "lock_sol", blockers: [], noid_tip: 120 } }),
      runSolDepositPlan: async () => {
        depositPlanCalled += 1;
        return { ok: true, plan: { ready: false, missingLamports: "1000" } };
      },
    };

    // NOTE: NO deps.handoverCallbacks override — default createProgramHandoverCallbacks MUST be wired!
    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      sol: {
        solDir,
        solOps: fakeSolOps,
        getRpcConfig: () => ({
          solRpc: "https://api.devnet.solana.com",
          solRpc2: "https://rpc.ankr.com/solana_devnet",
          noidRpc: "http://127.0.0.1:9601",
          noidRpc2: null,
          allowSingleRpc: true,
          allowPlainHttp: true,
          mainnetBlocked: false,
          noidWalletConfigured: true,
        }),
      },
    });

    const mgr = srv.getHandoverManager({ create: true });
    assert.ok(mgr, "default handover manager created");
    for (const cbName of [
      "walletSetup",
      "signAddresses",
      "signChecked",
      "prepareAlice",
      "readTip",
      "joinSwap",
      "isReady",
      "onChecked",
      "revokeUnstarted",
    ]) {
      assert.equal(typeof mgr.defaultCallbacks[cbName], "function", `production callback ${cbName} must be wired by default`);
    }

    // 1. onChecked for Solana writes <solDir>/<id>.sol.handover.json (0o600, no secrets) and GET /api/sol/swaps/:id surfaces handover pill
    const solOfferId = "a1".repeat(32);
    const solChkRes = mgr.defaultCallbacks.onChecked(
      { offerId: solOfferId, role: "bob", chainFamily: "sol", swapId: `sol:${solSwapId}`, bobSender: BOB_SOL },
      { digest: digestSol, checkLine: digestSol.slice(0, 16), bobSender: BOB_SOL, sigVerified: true },
    );
    assert.equal(solChkRes.ok, true);
    const solMetaPath = path.join(solDir, `${solSwapId}.sol.handover.json`);
    assert.equal(fs.existsSync(solMetaPath), true, ".sol.handover.json must be written atomically");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(solMetaPath).mode & 0o777, 0o600);
    }
    const persistedSol = JSON.parse(fs.readFileSync(solMetaPath, "utf8"));
    assert.equal(persistedSol.v, 1);
    assert.equal(persistedSol.offer_id, solOfferId);
    assert.equal(persistedSol.chain_family, "sol");
    assert.equal(persistedSol.sig_verified, true);
    assert.equal(persistedSol.checked_digest, digestSol);
    assert.equal(persistedSol.check_line, digestSol.slice(0, 16));
    assert.equal(persistedSol.bob_sender, BOB_SOL);
    for (const forbidden of ["hsec", "takeKey", "take_key", "peerKey", "signature", "bundle"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(persistedSol, forbidden), false);
    }

    const solDetail = await api("GET", `/api/sol/swaps/${solSwapId}`);
    assert.equal(solDetail.status, 200, JSON.stringify(solDetail.body));
    assert.deepEqual(solDetail.body.handover, { verified: true, check_line: digestSol.slice(0, 16) });
    assert.deepEqual(solDetail.body.swap.handover, { verified: true, check_line: digestSol.slice(0, 16) });

    // 2. createSolAutopilot wired with readHandover + readBundleDigest enforces digest binding!
    const ap = srv.solAutopilot;
    assert.ok(ap, "program solAutopilot exists");
    const reqStmts = ap.requiredSolStatements(fakeSolSwap);
    const expAmt = ap.expectedSolTypedAmount(fakeSolSwap);
    const armRes = ap.arm({
      swapId: solSwapId,
      statements: reqStmts.map((s) => s.id),
      typedAmount: expAmt.text,
    });
    assert.equal(armRes.armed, true);

    // Tampered bundle digest -> blocked with waiting_handover / handover_digest_mismatch (never calls runDepositPlan!)
    currentBundleDigest = "ff".repeat(32);
    const blockedStep = await ap.stepSwap(solSwapId);
    assert.equal(blockedStep.action, "waiting_handover", JSON.stringify(blockedStep));
    assert.match(blockedStep.reason, /handover_digest_mismatch/);
    assert.equal(depositPlanCalled, 0, "mismatched digest must block before deposit plan / lock");

    // Matching bundle digest -> passes handover gate and advances to waiting_deposit!
    currentBundleDigest = digestSol;
    const okStep = await ap.stepSwap(solSwapId);
    assert.equal(okStep.action, "waiting_deposit", JSON.stringify(okStep));
    assert.equal(depositPlanCalled, 1);

    // revokeUnstarted callback disarms unstarted Solana autopilot!
    mgr.defaultCallbacks.revokeUnstarted(
      { offerId: solOfferId, chainFamily: "sol", swapId: `sol:${solSwapId}` },
      { code: "cancelled_here", nothingFunded: true },
    );
    assert.equal(ap.isArmed(solSwapId), false, "revokeUnstarted must disarm unstarted Solana autopilot");

    // 3. onChecked for EVM writes handover-checked.json and GET /api/run surfaces handover pill!
    const evmOfferId = "b2".repeat(32);
    const evmChkRes = mgr.defaultCallbacks.onChecked(
      { offerId: evmOfferId, role: "bob", chainFamily: "evm", swapId: evmSwap.id, bobSender: BOB_ETH },
      { digest: digestEvm, checkLine: digestEvm.slice(0, 16), bobSender: BOB_ETH, sigVerified: true },
    );
    assert.equal(evmChkRes.ok, true);
    assert.equal(fs.existsSync(path.join(evmSwap.dir, "handover-checked.json")), true);
    const runRes = await api("GET", `/api/run?swap=${evmSwap.id}`);
    assert.equal(runRes.status, 200, JSON.stringify(runRes.body));
    assert.deepEqual(runRes.body.handover, { verified: true, check_line: digestEvm.slice(0, 16) });
    assert.deepEqual(runRes.body.program.handover, { verified: true, check_line: digestEvm.slice(0, 16) });

    await srv.stop();
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 7. [C-2] Zero Unsolicited Boot / --self-test WebSockets + Lazy Feed Start

test("7. [C-2] startProgramServer opens ZERO WebSockets on boot, starts lazily on GET /api/orderbook/orders, and never starts during --self-test", async () => {
  const env = makeEnv();
  const origWS = globalThis.WebSocket;
  const openedUrls = [];
  class SpyWebSocket {
    constructor(url) {
      openedUrls.push(String(url));
      this.url = String(url);
      this.readyState = 0;
      this.listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      if (this.listeners.has(type)) this.listeners.get(type).delete(fn);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  SpyWebSocket.CONNECTING = 0;
  SpyWebSocket.OPEN = 1;
  SpyWebSocket.CLOSING = 2;
  SpyWebSocket.CLOSED = 3;

  const callApi = async (srv, method, p) => {
    const req = srv.mark({
      method,
      url: p,
      headers: { host: "app", "x-swap-token": srv.token, origin: serverMod.SCHEME_ORIGIN },
      on() {},
    });
    let outStatus = 0;
    let outBody = "";
    const res = {
      writeHead(st) {
        outStatus = st;
      },
      end(chunk) {
        outBody = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      },
    };
    await srv.handler(req, res);
    return { status: outStatus, body: outBody ? JSON.parse(outBody) : null };
  };

  try {
    globalThis.WebSocket = SpyWebSocket;

    // Case A: Normal production-like boot (no orderbookLive / orderbookWebSocket / steps overrides)
    const srv = await serverMod.startProgramServer(env.program, {
      timerMs: 0,
      orderbookPoolOpts: { lookup: async () => [{ address: "1.1.1.1", family: 4 }], backoff: [10, 20] },
    });
    try {
      assert.equal(openedUrls.length, 0, "booting startProgramServer must open ZERO WebSockets");
      assert.equal(srv.orderbookRelayFeed, null, "orderbookRelayFeed must remain unstarted at boot");

      // Unrelated route does NOT start relay feed
      const progRes = await callApi(srv, "GET", "/api/program");
      assert.equal(progRes.status, 200);
      assert.equal(openedUrls.length, 0, "GET /api/program must not trigger orderbook WebSockets");

      // First user-initiated GET /api/orderbook/orders starts the relay feed lazily!
      const ordRes = await callApi(srv, "GET", "/api/orderbook/orders");
      assert.equal(ordRes.status, 200);
      assert.ok(srv.orderbookRelayFeed && srv.orderbookRelayFeed.isStarted(), "orderbookRelayFeed must be started");
      await until(() => openedUrls.length > 0, 1500, "first GET /api/orderbook/orders must lazily open relay WebSockets");
    } finally {
      await srv.stop();
    }

    // Case B: --self-test (program.selfTest = true) NEVER opens WebSockets even on orderbook routes or with explicit deps!
    openedUrls.length = 0;
    env.program.selfTest = true;
    const selfSrv = await serverMod.startProgramServer(env.program, {
      timerMs: 0,
      orderbookLive: true,
      orderbookWebSocket: SpyWebSocket,
    });
    try {
      assert.equal(openedUrls.length, 0, "--self-test must open ZERO WebSockets at boot");
      assert.equal(selfSrv.orderbookRelayFeed, null);
      assert.equal((await callApi(selfSrv, "GET", "/api/orderbook/orders")).status, 200);
      assert.equal((await callApi(selfSrv, "GET", "/api/orderbook/snapshot")).status, 200);
      assert.equal(openedUrls.length, 0, "--self-test must NEVER open WebSockets even on orderbook routes");
      assert.equal(selfSrv.orderbookRelayFeed, null);
    } finally {
      env.program.selfTest = false;
      await selfSrv.stop();
    }
  } finally {
    globalThis.WebSocket = origWS;
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 8. [C-3] sanitizeHandoverSession Strict Verification & Stopped Guards

test("8. [C-3] sanitizeHandoverSession accepts camelCase sigVerified, never emits state:'verified' when verified===false or stopped", () => {
  const offerId = "c3".repeat(32);
  const digest = "d4".repeat(32);

  // Alice camelCase sigVerified: true -> verified: true & state: "verified"
  const aliceCamel = serverMod.sanitizeHandoverSession({
    offerId,
    role: "alice",
    chainFamily: "evm",
    phase: "checked",
    check: { digest, sigVerified: true },
    stopped: null,
  });
  assert.equal(aliceCamel.verified, true);
  assert.equal(aliceCamel.state, "verified");
  assert.equal(aliceCamel.check_line, digest.slice(0, 16));

  // Alice snake_case sig_verified: true -> verified: true & state: "verified"
  const aliceSnake = serverMod.sanitizeHandoverSession({
    offerId,
    role: "alice",
    chainFamily: "sol",
    phase: "finished",
    check: { digest, sig_verified: true },
    stopped: null,
  });
  assert.equal(aliceSnake.verified, true);
  assert.equal(aliceSnake.state, "verified");

  // Alice phase "checked" / "finished" WITHOUT sig verification -> NEVER verified, NEVER state "verified"!
  for (const ph of ["checked", "checked_sent", "funded_sent", "watching", "finished"]) {
    const unverified = serverMod.sanitizeHandoverSession({
      offerId,
      role: "alice",
      chainFamily: "evm",
      phase: ph,
      check: { digest },
      stopped: null,
    });
    assert.equal(unverified.verified, false, `phase=${ph} without sigVerified must be verified:false`);
    assert.notEqual(unverified.state, "verified", `phase=${ph} without sigVerified must NEVER emit state:"verified"`);
  }

  // Stopped session (object or boolean) -> NEVER verified, NEVER state "verified"!
  const stoppedCancelled = serverMod.sanitizeHandoverSession({
    offerId,
    role: "alice",
    chainFamily: "evm",
    phase: "checked",
    check: { digest, sigVerified: true, sig_verified: true },
    stopped: { code: "cancelled_here" },
  });
  assert.equal(stoppedCancelled.verified, false);
  assert.equal(stoppedCancelled.state, "cancelled");

  const stoppedBool = serverMod.sanitizeHandoverSession({
    offerId,
    role: "alice",
    chainFamily: "sol",
    phase: "checked",
    check: { digest, sigVerified: true },
    stopped: true,
  });
  assert.equal(stoppedBool.verified, false);
  assert.equal(stoppedBool.state, "failed");

  // Bob with explicit sig_verified: false -> NEVER verified, NEVER state "verified"!
  const bobFalse = serverMod.sanitizeHandoverSession({
    offerId,
    role: "bob",
    chainFamily: "evm",
    phase: "checked_sent",
    check: { digest, sig_verified: false },
    stopped: null,
  });
  assert.equal(bobFalse.verified, false);
  assert.notEqual(bobFalse.state, "verified");
});

// ------------------------------------------------------------------ 9. [H-1] Cancel -> Retake Deduplication Keeps Active / Newest Session

test("9. [H-1] Cancel take #1 -> retake same offer_id -> GET /status returns live take #2, duplicate returns 409, POST /cancel cancels take #2", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  let clockMs = NOW_S * 1000;
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const { srv, api } = await env.start({
      now: () => clockMs,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      handoverOwn: () => ({ noidPayout: ALICE_NOID, ethPayout: ALICE_ETH }),
    });

    const offerId = "91".repeat(32);
    const body = {
      offer_id: offerId,
      invite: buildEvmSepoliaInvite(),
      chain: "eth",
      asset: "ETH",
      handover_pub: makeNostrKeypair().pub,
      handover_v: 1,
      role: "alice",
    };

    // Take #1 -> waiting_maker
    const t1 = await api("POST", "/api/orderbook/handover/take", body);
    assert.equal(t1.status, 200, JSON.stringify(t1.body));
    assert.equal(t1.body.session.state, "waiting_maker");

    // Cancel Take #1 -> cancelled
    clockMs += 2000;
    const c1 = await api("POST", "/api/orderbook/handover/cancel", { offer_id: offerId });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.session.state, "cancelled");

    // Retake same offer_id (Take #2) -> succeeds and status surfaces LIVE Take #2 (NOT stale cancelled Take #1!)
    clockMs += 2000;
    const t2 = await api("POST", "/api/orderbook/handover/take", body);
    assert.equal(t2.status, 200, JSON.stringify(t2.body));
    assert.equal(t2.body.session.state, "waiting_maker");

    const stLive = await api("GET", `/api/orderbook/handover/status?offer_id=${offerId}`);
    assert.equal(stLive.status, 200);
    assert.equal(stLive.body.sessions.length, 1);
    assert.equal(stLive.body.sessions[0].state, "waiting_maker", "status must return live retake, not stale cancelled session");

    // Duplicate retake while Take #2 is active -> 409
    const dup = await api("POST", "/api/orderbook/handover/take", body);
    assert.equal(dup.status, 409);

    // Cancel Take #2 -> cancels the live Take #2 cleanly
    clockMs += 2000;
    const c2 = await api("POST", "/api/orderbook/handover/cancel", { offer_id: offerId });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.session.state, "cancelled");

    const stAfter = await api("GET", `/api/orderbook/handover/status?offer_id=${offerId}`);
    assert.equal(stAfter.status, 200);
    assert.equal(stAfter.body.sessions.length, 1);
    assert.equal(stAfter.body.sessions[0].state, "cancelled");

    await srv.stop();
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 10. [H-2] Solana /take Payout Resolution (body.sol_payout vs settings.sol_payout)

test("10. [H-2] Solana POST /api/orderbook/handover/take resolves body.sol_payout or settings.sol_payout, enforces validation, and returns 409 PAYOUT_ADDRESS_REQUIRED when missing", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    // Save settings.json with noid_payout + eth_payout, but NO sol_payout!
    const baseSettings = {
      ...programsettings.defaults(),
      noid_payout: ALICE_NOID,
      eth_payout: ALICE_ETH,
      sol_payout: null,
    };
    programsettings.save(env.program.dataDir, baseSettings);

    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
    });

    const solInvite = buildSolDevnetInvite();
    const hpub = makeNostrKeypair().pub;

    // 1. Neither body.sol_payout nor settings.sol_payout -> 409 PAYOUT_ADDRESS_REQUIRED
    const missingRes = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "h1".replace("h", "a").repeat(32),
      invite: solInvite,
      chain: "sol",
      asset: "SOL",
      handover_pub: hpub,
      handover_v: 1,
    });
    assert.equal(missingRes.status, 409, JSON.stringify(missingRes.body));
    assert.equal(missingRes.body.code, "PAYOUT_ADDRESS_REQUIRED");

    // 2. body.sol_payout === expectedBob.bob_sender -> 422!
    const selfBobRes = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "a2".repeat(32),
      invite: solInvite,
      chain: "sol",
      asset: "SOL",
      handover_pub: hpub,
      handover_v: 1,
      sol_payout: BOB_SOL,
    });
    assert.equal(selfBobRes.status, 422, JSON.stringify(selfBobRes.body));

    // 3. Reserved / invalid body.sol_payout -> 422!
    const reservedRes = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "a3".repeat(32),
      invite: solInvite,
      chain: "sol",
      asset: "SOL",
      handover_pub: hpub,
      handover_v: 1,
      sol_payout: "11111111111111111111111111111111",
    });
    assert.equal(reservedRes.status, 422, JSON.stringify(reservedRes.body));

    // 4. Valid body.sol_payout -> 200!
    const withBodyRes = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "a4".repeat(32),
      invite: solInvite,
      chain: "sol",
      asset: "SOL",
      handover_pub: hpub,
      handover_v: 1,
      sol_payout: ALICE_SOL,
    });
    assert.equal(withBodyRes.status, 200, JSON.stringify(withBodyRes.body));
    assert.equal(withBodyRes.body.session.chain_family, "sol");

    // 5. Saving settings.sol_payout allows taking WITHOUT body.sol_payout -> 200!
    programsettings.save(env.program.dataDir, { ...baseSettings, sol_payout: ALICE_SOL });
    const withSettingsRes = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "a5".repeat(32),
      invite: solInvite,
      chain: "sol",
      asset: "SOL",
      handover_pub: hpub,
      handover_v: 1,
    });
    assert.equal(withSettingsRes.status, 200, JSON.stringify(withSettingsRes.body));
    assert.equal(withSettingsRes.body.session.chain_family, "sol");

    await srv.stop();
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 11. [H-3] EVM Chain Cross-Check & Live Orderbook Binding

test("11. [H-3] POST /api/orderbook/handover/take enforces EVM chain cross-check and binds to live orderbook offer & handover_pub", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      orderbookPowBits: 0,
      orderbookMinPowBits: 0,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      handoverOwn: () => ({ noidPayout: ALICE_NOID, ethPayout: ALICE_ETH }),
    });

    const maker = makeNostrKeypair();
    const realHpub = makeNostrKeypair().pub;
    const spoofHpub = makeNostrKeypair().pub;
    const dTag = crypto.randomBytes(16).toString("hex");
    const sepoliaInvite = buildEvmSepoliaInvite();
    const invFields = inv.parseCode(sepoliaInvite).fields;

    // Seed live orderbook with real kind 32871 + companion kind 32872 capability
    const evMain = await ob.buildOrderEventAsync({
      secret: maker.secret,
      d: dTag,
      now: NOW_S,
      powBits: 0,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      contract_version: invFields.contract_version,
      noid_micro: "10000000",
      quote_units: "1000000000000000",
      maker_noid: BOB_NOID,
      maker_quote_addr: BOB_ETH,
      invite: sepoliaInvite,
      note: "h3 live bind",
    });
    const evCap = await ob.buildHandoverCapEventAsync({
      privkeyHex: maker.secret.toString("hex"),
      d: dTag,
      offerId: evMain.id,
      hpub: realHpub,
      status: "open",
      now: NOW_S,
      expiration: NOW_S + 3600,
      powBits: 0,
    });
    assert.equal(srv.orderbookRoutes.book.ingest(evMain, NOW_S).ok, true);
    assert.equal(srv.orderbookRoutes.book.ingest(evCap, NOW_S).ok, true);

    // 1. Chain mismatch: Sepolia invite with chain: "bsc" -> 422!
    const badChain = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evMain.id,
      invite: sepoliaInvite,
      chain: "bsc",
      asset: "ETH",
      handover_pub: realHpub,
      handover_v: 1,
    });
    assert.equal(badChain.status, 422, JSON.stringify(badChain.body));

    // 2. Spoofed handover_pub against live order -> 422!
    const spoofed = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evMain.id,
      invite: sepoliaInvite,
      chain: "eth",
      asset: "ETH",
      handover_pub: spoofHpub,
      handover_v: 1,
    });
    assert.equal(spoofed.status, 422, JSON.stringify(spoofed.body));

    // 3. Mismatched invite code against live order -> 422!
    const altSettings = makeSettings({
      role: "bob",
      contract: SEPOLIA_HTLC,
      amount_micronoid: "20000000",
      amount_wei: "2000000000000000",
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    });
    const otherInvite = inv.encodeCode(altSettings, BOB_ETH);
    const badInvite = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evMain.id,
      invite: otherInvite,
      chain: "eth",
      asset: "ETH",
      handover_pub: realHpub,
      handover_v: 1,
    });
    assert.equal(badInvite.status, 422, JSON.stringify(badInvite.body));

    // 4. Unknown/unlisted offer_id while live book has live orders -> 409!
    const unlisted = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "de".repeat(32),
      invite: sepoliaInvite,
      chain: "eth",
      asset: "ETH",
      handover_pub: realHpub,
      handover_v: 1,
    });
    assert.equal(unlisted.status, 409, JSON.stringify(unlisted.body));

    // 5. Exact live match -> 200!
    const ok = await api("POST", "/api/orderbook/handover/take", {
      offer_id: evMain.id,
      invite: sepoliaInvite,
      chain: "eth",
      asset: "ETH",
      handover_pub: realHpub,
      handover_v: 1,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.session.offer_id, evMain.id);

    await srv.stop();
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 12. [M-1] Republish Re-Registration, Auto-Close Unregistration & Standalone step() Timer

test("12. [M-1] Republish unregisters old offer_id & registers new offer_id (EVM & Solana), auto-close unregisters maker, and standalone createServer ticks step() cleanly", async () => {
  const env = makeEnv();
  const { net } = setupFakeRelays();
  let clockMs = NOW_S * 1000;
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const bobSwap = bobWithKey(env);
    const pub = makeStubPublisher();

    const fakeSolOps = {
      makeOfferKey: async ({ offerDir }) => {
        const keyFile = path.join(offerDir, "sol-key.json");
        fs.writeFileSync(keyFile, JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "opaque" } }) + "\n", { flag: "wx", mode: 0o600 });
        return { pubkey: BOB_SOL, keyFile };
      },
      listSolSwaps: () => ({ swaps: [] }),
      listSolAtStake: () => [],
    };

    const { srv, api } = await env.start({
      now: () => clockMs,
      timerMs: 25,
      offerPublisher: pub,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      sol: { solOps: fakeSolOps },
    });

    // 12a. EVM post + republish (status: "open") -> unregisters old offer_id, registers new offer_id!
    const pv = (await api("POST", "/api/offerpost/preview", { swap: bobSwap.id, note: "m1 evm", mark_taken: true })).body.preview;
    const postEvm = await api("POST", "/api/offerpost/post", {
      swap: bobSwap.id,
      note: "m1 evm",
      mark_taken: true,
      digest: pv.digest,
      enable_handover: true,
    });
    assert.equal(postEvm.status, 200, JSON.stringify(postEvm.body));
    const evmId1 = postEvm.body.offer.offer_id;
    const mgr = srv.getHandoverManager({ create: false });
    assert.ok(mgr && mgr.makers.has(evmId1), "initial EVM offer must be registered as maker");

    clockMs += 5000;
    const repubEvm = await api("POST", "/api/offerpost/status", { swap: bobSwap.id, status: "open" });
    assert.equal(repubEvm.status, 200, JSON.stringify(repubEvm.body));
    const evmId2 = repubEvm.body.offer.offer_id;
    assert.notEqual(evmId2, evmId1, "republish produces new offer_id");
    assert.equal(mgr.makers.has(evmId1), false, "previous EVM offer_id must be unregistered on republish");
    assert.equal(mgr.makers.has(evmId2), true, "new republished EVM offer_id must be registered as maker");

    // 12b. offerAutoPass auto-close (swap aborted) unregisters the maker!
    env.writeTick(bobSwap, "bob", { phase_after: "aborted" });
    srv.swapSet.get(bobSwap.id).snapshot = null;
    await until(() => !mgr.makers.has(evmId2), 2000, "offerAutoPass auto-close must unregister aborted EVM maker");

    // 12c. Solana post + republish (status: "open") -> unregisters old offer_id, registers new offer_id!
    const prepSol = await api("POST", "/api/sol/offer/prepare", {
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_noid: BOB_NOID,
    });
    assert.equal(prepSol.status, 200, JSON.stringify(prepSol.body));
    const solOfferId = prepSol.body.offer.offer;
    const pvSol = (await api("POST", "/api/sol/offer/preview", { offer: solOfferId, note: "m1 sol", mark_taken: true })).body.preview;
    const postSol = await api("POST", "/api/sol/offer/post", {
      offer: solOfferId,
      note: "m1 sol",
      mark_taken: true,
      digest: pvSol.digest,
      enable_handover: true,
    });
    assert.equal(postSol.status, 200, JSON.stringify(postSol.body));
    const solId1 = postSol.body.offer.offer_id;
    assert.equal(mgr.makers.has(solId1), true, "initial Solana offer must be registered as maker");

    clockMs += 5000;
    const repubSol = await api("POST", "/api/sol/offer/status", { offer: solOfferId, status: "open" });
    assert.equal(repubSol.status, 200, JSON.stringify(repubSol.body));
    const solId2 = repubSol.body.offer.offer_id;
    assert.notEqual(solId2, solId1, "Solana republish produces new offer_id");
    assert.equal(mgr.makers.has(solId1), false, "previous Solana offer_id must be unregistered on republish");
    assert.equal(mgr.makers.has(solId2), true, "new republished Solana offer_id must be registered as maker");

    await srv.stop();
  } finally {
    await env.cleanup();
  }

  // 12d. Standalone createServer periodic unref'd step() interval + clean server.close() teardown
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-m1-standalone-"));
  try {
    const cfgPath = path.join(tmpDir, "swaps.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ swaps: [] }) + "\n");
    let stepCount = 0;
    let stopCalled = 0;
    const fakeMgr = {
      takers: new Map(),
      makers: new Map(),
      step() {
        stepCount += 1;
      },
      stop() {
        stopCalled += 1;
      },
    };
    const server = serverMod.createServer({
      config: cfgPath,
      runDirs: [],
      solDir: tmpDir,
      auditDir: tmpDir,
      runNumber: 1,
      allowActions: true,
      solAutopilot: null,
      handoverManager: fakeMgr,
      handoverIntervalMs: 15,
    });
    assert.ok(server.getStandaloneHandoverTimer() !== null, "standalone handover step() timer must be active");
    await until(() => stepCount >= 2, 1500, "standalone handover timer must periodically call step()");
    await new Promise((resolve) => server.close(resolve));
    const countAtClose = stepCount;
    assert.equal(server.getStandaloneHandoverTimer(), null, "standalone handover timer must be cleared on server.close()");
    assert.ok(stopCalled >= 1, "handoverManager.stop() must be called on server.close()");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(stepCount, countAtClose, "zero step() ticks after server.close()");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 13. Regression: Track 3 Bob handover-bob.json does NOT trigger legacy boardRun(), records line-match on Bob & Alice, and fails closed on legacy board slots

test("13. [v0.8.0 mainnet regression] Track 3 EVM Bob handover-bob.json does not misclassify swap as legacy boardRun, fails closed on legacy board markers, and records check-line + line-match + by_program on Bob joinSwap & Alice onChecked", async () => {
  const { createRunJsonSource } = require("../lib/settingsource");
  const { writeHandover } = require("../lib/board/handoverfile");
  const firststeps = require("../lib/firststeps");
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const bobEntry = bobWithKey(env);
    const aliceEntry = env.addSwap({ role: "alice", settings: { contract: SEPOLIA_HTLC } });
    const dir = bobEntry.dir;
    const aliceDir = aliceEntry.dir;
    const src = createRunJsonSource({ dir });
    assert.equal(src.boardRun().on, false, "plain Bob swap starts with boardRun().on === false");

    // Write Track 3 offer-post.json (handover_enabled: true) + Track 3 handover-bob.json (maker: true, chain_family: "evm")
    const offerSecret = "11".repeat(32);
    const offerPub = note.getPublicKey(offerSecret);
    const offerPostPath = path.join(dir, op.FILE);
    const makeOfferState = (handoverEnabled) =>
      JSON.stringify({
        v: 1,
        d: "a1".repeat(16),
        secret: offerSecret,
        pub: offerPub,
        event_id: "b1".repeat(32),
        status: "open",
        published_status: "open",
        note: "test",
        mark_taken: true,
        created_at: NOW_S,
        expires_at: NOW_S + 86400,
        handover_enabled: handoverEnabled,
        ...(handoverEnabled ? { handover_pub: "d1".repeat(32) } : {}),
        relays: [...op.RELAYS],
      }) + "\n";
    fs.writeFileSync(offerPostPath, makeOfferState(true), { mode: 0o600 });
    writeHandover(dir, "bob", {
      maker: true,
      chain_family: "evm",
      offer_id: "b1".repeat(32),
      d: "a1".repeat(16),
      swap_id: "b1".repeat(32),
      take_key: "e1".repeat(32),
    });

    assert.equal(src.boardRun().on, false, "Track 3 EVM Bob handover-bob.json must NOT trigger legacy boardRun().on");

    // Fail-closed negative checks: ANY legacy board indicator or missing Track 3 marker MUST return boardRun().on === true
    // (a) Legacy board-slot.json present -> fail closed
    const slotPath = path.join(dir, "board-slot.json");
    fs.writeFileSync(slotPath, JSON.stringify({ v: 1, run_id: "01".repeat(16), role: "bob" }) + "\n");
    assert.equal(src.boardRun().on, true, "board-slot.json must fail closed to boardRun().on === true");
    fs.unlinkSync(slotPath);
    assert.equal(src.boardRun().on, false);

    // (b) handover-alice.json present -> fail closed
    writeHandover(dir, "alice", { maker: false, chain_family: "evm" });
    assert.equal(src.boardRun().on, true, "handover-alice.json must fail closed to boardRun().on === true");
    fs.unlinkSync(path.join(dir, "handover-alice.json"));
    assert.equal(src.boardRun().on, false);

    // (c) Legacy handover-bob.json (without maker:true / chain_family:"evm") -> fail closed
    writeHandover(dir, "bob", { offer_id: "b1".repeat(32) });
    assert.equal(src.boardRun().on, true, "legacy handover-bob.json without Track 3 markers must fail closed to boardRun().on === true");
    writeHandover(dir, "bob", { maker: true, chain_family: "evm", offer_id: "b1".repeat(32), d: "a1".repeat(16) });
    assert.equal(src.boardRun().on, false);

    // (d) offer-post.json with NEITHER handover_enabled nor handover_used -> fail closed
    fs.writeFileSync(offerPostPath, makeOfferState(false), { mode: 0o600 });
    assert.equal(src.boardRun().on, true, "handover_enabled:false without handover_used must fail closed to boardRun().on === true");

    // (e) P1-3: Re-posting after expiry/withdraw WITHOUT handover preserves handover_used:true -> must NOT lock folder
    const repostNoHandover = JSON.parse(makeOfferState(false));
    repostNoHandover.handover_used = true;
    fs.writeFileSync(offerPostPath, JSON.stringify(repostNoHandover) + "\n", { mode: 0o600 });
    assert.equal(src.boardRun().on, false, "P1-3: handover_used:true after non-handover re-post must keep boardRun().on === false");

    // Restore handover_enabled: true for remaining checks
    fs.writeFileSync(offerPostPath, makeOfferState(true), { mode: 0o600 });
    assert.equal(src.boardRun().on, false);

    // Now test P2-2 / P2-3: joinSwap does NOT prematurely write line-match; onJoinMatched writes it + join_matched gates by_program
    const digestBob = "1122334455667788" + "ab".repeat(24);
    const digestAlice = "8877665544332211" + "cd".repeat(24);

    // Prepare realistic swap artifacts for Bob (join-new-bob.out + bob/bob.swap.json, wallet-setup/eth-key.json deleted)
    fs.mkdirSync(path.join(dir, "bob"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bob", "bob.swap.json"), JSON.stringify({ role: "bob" }) + "\n");
    fs.writeFileSync(path.join(dir, "join-new-bob.out"), `bundle check: ${digestBob.slice(0, 16)} ok\nbundle digest: ${digestBob}\n`);
    const bobWsKey = path.join(dir, "wallet-setup", "eth-key.json");
    if (fs.existsSync(bobWsKey)) fs.unlinkSync(bobWsKey);

    // Prepare realistic swap artifacts for Alice (new-alice.err + alice.swap.json at run dir root, wallet-setup files deleted)
    fs.writeFileSync(path.join(aliceDir, "alice.swap.json"), JSON.stringify({ role: "alice" }) + "\n");
    fs.writeFileSync(path.join(aliceDir, "new-alice.err"), `bundle check: ${digestAlice.slice(0, 16)} (opening_hex=...)\n`);
    for (const f of ["noid-wallet.json", "eth-key.json"]) {
      const p = path.join(aliceDir, "wallet-setup", f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    const { srv, api } = await env.start({
      now: () => NOW_S * 1000,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
    });
    try {
      const mgr = srv.getHandoverManager({ create: true });
      assert.ok(mgr && mgr.defaultCallbacks, "program handover callbacks must be wired");
      const bobSwap = srv.swapSet.get(bobEntry.id);
      const aliceSwap = srv.swapSet.get(aliceEntry.id);
      assert.ok(bobSwap && aliceSwap, "both Bob and Alice swaps must be loaded");

      // Bob's runner must NOT see a legacy boardRun
      assert.equal(bobSwap.runner.boardRun().on, false, "loaded Bob swap runner must report boardRun().on === false");

      // P2-2: joinSwap returns digest without prematurely writing line-match.json before Handover verifies Alice's digest
      const origRun = bobSwap.executor.run.bind(bobSwap.executor);
      bobSwap.executor.run = async (spec) => {
        if (spec && spec.id === "join") return { code: 0, stdout: `bundle digest: ${digestBob}\n`, stderr: "" };
        return origRun(spec);
      };
      const bundlePath = path.join(dir, "board", "bundle-test.json");
      fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
      fs.writeFileSync(bundlePath, JSON.stringify({ params: {} }) + "\n");
      const jRes = await mgr.defaultCallbacks.joinSwap({ offerId: "b1".repeat(32), swapId: bobSwap.id, chainFamily: "evm" }, bundlePath);
      assert.equal(jRes.ok, true, JSON.stringify(jRes));
      assert.equal(jRes.digest, digestBob);
      assert.equal(firststeps.lineMatchFor(dir, "bob"), null, "P2-2: joinSwap must NOT write line-match.json before Handover compares digests");

      // P2-2 & P2-3: onJoinMatched writes check-line.json + line-match.json; by_program stays false until join_matched matches in handover-bob.json
      const jmRes = mgr.defaultCallbacks.onJoinMatched({ offerId: "b1".repeat(32), swapId: bobSwap.id, chainFamily: "evm" }, { digest: digestBob, checkLine: digestBob.slice(0, 16) });
      assert.equal(jmRes.ok, true, JSON.stringify(jmRes));
      assert.equal(jmRes.recorded, true);
      assert.equal(firststeps.readCheckLine(dir)?.hex, digestBob.slice(0, 16), "onJoinMatched must write check-line.json");
      assert.equal(firststeps.lineMatchFor(dir, "bob")?.hex, digestBob.slice(0, 16), "onJoinMatched must write line-match.json");
      assert.equal(bobSwap.runner.checkLineView().by_program, false, "P2-3: by_program must NOT be true from handover_enabled alone without join_matched");
      writeHandover(dir, "bob", {
        maker: true,
        chain_family: "evm",
        offer_id: "b1".repeat(32),
        d: "a1".repeat(16),
        join_matched: { digest: digestBob, checkLine: digestBob.slice(0, 16), at: NOW_S },
      });
      const bobClView = bobSwap.runner.checkLineView();
      assert.equal(bobClView.line_match?.hex, digestBob.slice(0, 16));
      assert.equal(bobClView.by_program, true, "P2-3: Bob Track 3 auto-handover with matching join_matched surfaces by_program: true");

      // P1-5: Withdraw refused (409) once handover-checked.json exists, and revokeUnstarted refuses to disarm Bob
      const bChk = mgr.defaultCallbacks.onChecked(
        { offerId: "b1".repeat(32), role: "bob", chainFamily: "evm", swapId: bobSwap.id, bobSender: BOB_ETH },
        { digest: digestBob, checkLine: digestBob.slice(0, 16), bobSender: BOB_ETH, sigVerified: true },
      );
      assert.equal(bChk.ok, true);
      const wdBlocked = await api("POST", "/api/offerpost/status", { swap: bobSwap.id, status: "closed", withdraw: true });
      assert.equal(wdBlocked.status, 409, "P1-5: Withdraw must be refused (409) once handover-checked.json exists");
      let turnOffCalled = false;
      const origTurnOff = bobSwap.autopilot.turnOff.bind(bobSwap.autopilot);
      bobSwap.autopilot.turnOff = (...args) => {
        turnOffCalled = true;
        return origTurnOff(...args);
      };
      const revRes = mgr.defaultCallbacks.revokeUnstarted({ offerId: "b1".repeat(32), swapId: bobSwap.id, chainFamily: "evm", role: "bob" }, { code: "user", nothingFunded: true });
      assert.equal(revRes.revoked, false, "P1-5: revokeUnstarted must NOT disarm Bob once handover-checked.json exists");
      assert.equal(turnOffCalled, false);

      // P2-1: Manual `join` refused (409) on a fresh Bob swap with open Track 3 offer
      const openBob = bobWithKey(env);
      fs.writeFileSync(path.join(openBob.dir, op.FILE), makeOfferState(true), { mode: 0o600 });
      srv.swapSet.scan();
      const joinBlocked = await api("POST", "/api/action", { swap: openBob.id, id: "join" });
      assert.equal(joinBlocked.status, 409, "P2-1: manual join must be refused while active Track 3 handover owns the offer");
      assert.match(String(joinBlocked.body.error || ""), /Automatic encrypted handover/i);

      // Alice onChecked writes handover-checked.json + check-line.json + line-match.json + by_program: true
      const aChk = mgr.defaultCallbacks.onChecked(
        { offerId: "a2".repeat(32), role: "alice", chainFamily: "evm", swapId: aliceSwap.id, bobSender: BOB_ETH },
        { digest: digestAlice, checkLine: digestAlice.slice(0, 16), bobSender: BOB_ETH, sigVerified: true },
      );
      assert.equal(aChk.ok, true, JSON.stringify(aChk));
      assert.equal(aChk.lineRecorded, true);
      assert.equal(fs.existsSync(path.join(aliceDir, "handover-checked.json")), true);
      assert.equal(firststeps.readCheckLine(aliceDir)?.hex, digestAlice.slice(0, 16), "Alice onChecked must write check-line.json");
      assert.equal(firststeps.lineMatchFor(aliceDir, "alice")?.hex, digestAlice.slice(0, 16), "Alice onChecked must write line-match.json");
      const aliceClView = aliceSwap.runner.checkLineView();
      assert.equal(aliceClView.line_match?.hex, digestAlice.slice(0, 16));
      assert.equal(aliceClView.by_program, true, "Alice Track 3 auto-handover must surface by_program: true");
    } finally {
      await srv.stop();
    }
  } finally {
    await env.cleanup();
  }
});

test("14. [v0.8.0 P1-1 / P1-2 / P1-3 / P1-5] Maker lease extends to depositWindowS after join match, consumed folder closes instead of reopening, and offerpost preserves handover_used across non-handover re-post", async () => {
  const { OrderbookHandoverManager } = require("../lib/board/orderbook-handover");
  const { DEFAULT_LIMITS } = require("../lib/board/handover");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-p1-reg-"));
  try {
    // P1-3: offerpost.post preserves handover_used: true when re-posting an expired handover offer without handoverPub
    let clk = NOW_S;
    const poster = op.createPoster({
      publish: async () => ({ accepted: 3, total: 3 }),
      now: () => clk,
      powBits: 0,
      handoverCapPowBits: 0,
    });
    const code = buildEvmSepoliaInvite();
    const pv = op.previewOf({ code, note: "first", markTaken: true });
    const validHpub = note.getPublicKey("22".repeat(32));
    await poster.post({ dir: tmpDir, code, note: "first", markTaken: true, confirm: pv.digest, handoverPub: validHpub });
    const st1 = op.readState(tmpDir);
    assert.equal(st1.handover_enabled, true);
    assert.equal(st1.handover_used, true);
    // Advance past 24h expiry and re-post WITHOUT handoverPub
    clk += 86401;
    const pv2 = op.previewOf({ code, note: "second", markTaken: true });
    await poster.post({ dir: tmpDir, code, note: "second", markTaken: true, confirm: pv2.digest });
    const st2 = op.readState(tmpDir);
    assert.equal(st2.handover_enabled, undefined, "non-handover re-post must not advertise handover_enabled");
    assert.equal(st2.handover_used, true, "P1-3: non-handover re-post must preserve handover_used: true");

    // P1-1 & P1-2: OrderbookHandoverManager lease extension on await_ready + consumed-folder close instead of reopen
    const { net } = setupFakeRelays();
    let nowMs = NOW_S * 1000;
    const makerDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-p1-maker-"));
    try {
      let consumedCalls = 0;
      let releasedCalls = 0;
      const mgr = new OrderbookHandoverManager({
        sealer: makeRealAesSealer()("01".repeat(16)),
        WebSocket: net.WebSocket,
        now: () => nowMs,
        poolOpts: { backoff: [10, 20] },
        callbacks: {
          onOfferConsumed: () => {
            consumedCalls += 1;
          },
          onLeaseReleased: () => {
            releasedCalls += 1;
          },
        },
      });
      try {
        const offerId = "f1".repeat(32);
        mgr.registerOfferHandover({
          offerId,
          d: "a9".repeat(16),
          dir: makerDir,
          chainFamily: "evm",
          bobNoid: BOB_NOID,
          bobSender: BOB_ETH,
          terms: { swapId: "s1" },
        });
        const entry = mgr.makers.get(offerId);
        // Simulate active lease + consumed folder (bob/bob.swap.json exists)
        entry.state.lease = { active: true, taker: "e2".repeat(32), startedAtMs: nowMs, expiresAtMs: nowMs + 10 * 60 * 1000, committed: false };
        fs.mkdirSync(path.join(makerDir, "bob"), { recursive: true });
        fs.writeFileSync(path.join(makerDir, "bob", "bob.swap.json"), JSON.stringify({ role: "bob" }) + "\n");
        // Verify P1-1 extension calculation: depositWindowS is 1800s (30m) > 10m lease
        assert.ok(DEFAULT_LIMITS.depositWindowS * 1000 > 10 * 60 * 1000, "depositWindowS must exceed initial 10m lease");
        // Trigger stop before checked on consumed folder -> MUST NOT reopen (releasedCalls === 0), MUST unregister & call onOfferConsumed!
        mgr.guarded(entry, () => {
          mgr.applyMachineOut(entry, { stopped: { reason: "cancel", nothingFunded: true }, send: [], actions: [] });
        });
        assert.equal(releasedCalls, 0, "P1-2: consumed folder must NEVER reopen lease");
        assert.equal(consumedCalls, 1, "P1-2: consumed folder must invoke onOfferConsumed to close public offer");
        assert.equal(mgr.makers.has(offerId), false, "P1-2: consumed maker must be unregistered");
      } finally {
        mgr.stop();
      }
    } finally {
      fs.rmSync(makerDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("15. [v0.8.0 ChatGPT audit P0-02 / P1-01 / P2-01 / P2-03] Solana prepareAlice seals claiming key & gates before checked, backups keep handover/taker-v2, and live.js matches arbitrum_l1_gas", async () => {
  const backupset = require("../lib/backupset");
  const solBackup = require("../lib/sol-backup");
  const evmChains = require(path.join(REPO_ROOT, "eth", "scripts", "evm-chains.js"));
  const liveJsSrc = fs.readFileSync(path.join(REPO_ROOT, "eth", "scripts", "live.js"), "utf8");

  // P2-01: live.js deposit reserve floor matches canonical Arbitrum feeModel ("arbitrum_l1_gas")
  assert.equal(evmChains.EVM_CHAINS.arbitrum.feeModel, "arbitrum_l1_gas");
  assert.equal(evmChains.EVM_CHAINS["arbitrum-sepolia"].feeModel, "arbitrum_l1_gas");
  assert.match(liveJsSrc, /chain\.feeModel === "arbitrum_l1_gas"/, "P2-01: live.js must match canonical arbitrum_l1_gas feeModel");
  assert.doesNotMatch(liveJsSrc, /chain\.feeModel === "arbitrum_nitro"/, "P2-01: stale arbitrum_nitro string must be removed");

  // P2-03 & P1-01 backup allowlists
  assert.ok(backupset.OTHER_INCLUDED_FILES.includes("taker-v2.json"), "P2-03: EVM backups must preserve taker-v2.json");
  assert.ok(solBackup.SOL_SWAP_COMMON_SUFFIXES.includes(".sol.handover.json"), "P1-01: Solana backups must preserve .sol.handover.json");

  // P0-02 & P1-01: Solana prepareAlice passes generateSolKey: true (not aliceReceiver), writes pending .sol.handover.json, and solAutopilot refuses hasSolKey:false & gates before checked
  const env = makeEnv();
  const { net } = setupFakeRelays();
  try {
    env.program.vault.boardSealer = makeRealAesSealer();
    const solDir = path.join(env.program.dataDir, "sol");
    fs.mkdirSync(solDir, { recursive: true, mode: 0o700 });
    const captured = [];
    const createdSwaps = new Map();
    const digestSol = "ef".repeat(32);
    const fakeSolOps = {
      ...solOps.createSolOps({ solDir }),
      keygenAndCreateSwap: async (args) => {
        captured.push(args);
        fs.writeFileSync(path.join(solDir, `${args.id}.sol.json`), JSON.stringify({ v: 1, id: args.id }) + "\n", { mode: 0o600 });
        fs.writeFileSync(path.join(solDir, `${args.id}.bundle.json`), JSON.stringify({ params: { h_create: 100 } }) + "\n", { mode: 0o600 });
        createdSwaps.set(args.id, {
          id: args.id,
          role: args.role,
          profile: args.profile,
          asset: args.asset,
          assetSymbol: args.asset.toUpperCase(),
          mint: "11111111111111111111111111111111",
          phase: "created",
          hasSolKey: args.generateSolKey === true,
          hasNoidWallet: args.generateNoidWallet === true,
          noidWalletAddress: ALICE_NOID,
          noidPayout: args.noidPayout || ALICE_NOID,
          bobSender: args.bobSender,
          aliceReceiver: ALICE_SOL,
          bobNoid: args.bobNoid,
          aliceNoid: ALICE_NOID,
          amountMicronoid: args.amountMicronoid,
          solAmountUnits: args.solAmountUnits,
          programId: args.programId,
          hashlock: "11".repeat(32),
          contractRoot: "22".repeat(32),
          hCreate: 100,
          deadlineHeight: 200,
          lockByHeight: 150,
          timelock: NOW_S + 7200,
          mainnetBlocked: false,
          deposit: { address: ALICE_NOID },
        });
        return { ok: true };
      },
      getSwap: (id) => {
        if (createdSwaps.has(id)) return { ...createdSwaps.get(id) };
        throw Object.assign(new Error("not found"), { status: 404 });
      },
      listSolSwaps: () => ({ swaps: [...createdSwaps.values()] }),
      listSolAtStake: () => [],
      runSolBundleDigest: async () => ({ ok: true, bundle_digest: digestSol, bundle_check: digestSol.slice(0, 16) }),
      readSolBundle: () => ({ bundleText: JSON.stringify({ params: { h_create: 100 } }) }),
      runSolTick: async () => ({ ok: true, tick: { action: "lock_sol", blockers: [], noid_tip: 120 } }),
      runSolDepositPlan: async () => ({ ok: true, plan: { ready: false, missingLamports: "1000" } }),
    };

    const { srv } = await env.start({
      now: () => NOW_S * 1000,
      handoverWebSocket: net.WebSocket,
      handoverPoolOpts: { backoff: [10, 20] },
      sol: {
        solDir,
        solOps: fakeSolOps,
        getRpcConfig: () => ({
          solRpc: "https://api.devnet.solana.com",
          solRpc2: "https://rpc.ankr.com/solana_devnet",
          noidRpc: "http://127.0.0.1:9601",
          noidRpc2: null,
          allowSingleRpc: true,
          allowPlainHttp: true,
          mainnetBlocked: false,
          noidWalletConfigured: true,
        }),
      },
    });
    try {
      const mgr = srv.getHandoverManager({ create: true });
      const solInvite = buildSolDevnetInvite();
      const offerId = "c3".repeat(32);
      const prepRes = await mgr.defaultCallbacks.prepareAlice(
        {
          offerId,
          chainFamily: "sol",
          invite: solInvite,
          own: { noidPayout: ALICE_NOID, solPayout: ALICE_SOL },
        },
        { bob_noid: BOB_NOID, bob_sol: BOB_SOL },
      );
      assert.equal(prepRes.ok, true, JSON.stringify(prepRes));
      assert.equal(captured.length, 1);
      assert.equal(captured[0].generateSolKey, true, "P0-02: Solana prepareAlice MUST pass generateSolKey: true");
      assert.equal(captured[0].aliceReceiver, undefined, "P0-02: Solana prepareAlice MUST NOT overwrite generated key with external aliceReceiver");

      // P1-01: Pending .sol.handover.json must exist immediately with sig_verified: false -> gates autopilot BEFORE checked!
      const stem = prepRes.swapId.replace(/^sol:/, "");
      const hoFile = path.join(solDir, `${stem}.sol.handover.json`);
      assert.equal(fs.existsSync(hoFile), true, "P1-01: pending .sol.handover.json must be written immediately at prepareAlice");
      const pendingObj = JSON.parse(fs.readFileSync(hoFile, "utf8"));
      assert.equal(pendingObj.sig_verified, false, "P1-01: pending marker must have sig_verified: false");

      const ap = srv.solAutopilot;
      // P0-02: arm() refuses a swap with hasSolKey: false
      const noKeyId = "nokey-test";
      createdSwaps.set(noKeyId, { ...createdSwaps.get(stem), id: noKeyId, hasSolKey: false });
      assert.throws(
        () =>
          ap.arm({
            swapId: noKeyId,
            typedAmount: "10 NOID",
            statements: { stay_on: true, no_manual_steps: true, counter_check_matches: true },
          }),
        (e) => e.status === 409 && e.code === "SOL_KEY_MISSING",
        "P0-02: solAutopilot.arm must refuse when hasSolKey === false",
      );

      // P1-01: arm() succeeds on the generated-key swap, and stepSwap MUST gate funding while sig_verified === false!
      ap.arm({
        swapId: stem,
        typedAmount: "10 NOID",
        statements: { stay_on: true, no_manual_steps: true, counter_check_matches: true },
      });
      const gatedStep = await ap.stepSwap(stem);
      assert.equal(gatedStep.action, "waiting_handover", `P1-01: stepSwap must fail closed before checked; got ${JSON.stringify(gatedStep)}`);
      assert.match(String(gatedStep.reason || ""), /handover_check_sender/);
      assert.match(String(gatedStep.reason || ""), /handover_check_missing/);
    } finally {
      await srv.stop();
    }
  } finally {
    await env.cleanup();
  }
});
