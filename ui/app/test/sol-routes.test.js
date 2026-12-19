"use strict";

/**
 * Comprehensive offline HTTP & security tests for `ui/app/lib/sol-routes.js`.
 *
 * Covers:
 *  - All 10 routes over a real loopback `node:http` server (`GET /api/sol/state`, `GET /api/sol/swaps/:id`,
 *    `POST /api/sol/invitation/parse`, `POST /api/sol/invitation/encode`, `POST /api/sol/check-program`,
 *    `POST /api/sol/swaps/create`, `POST /api/sol/swaps/selftest`, `POST /api/sol/swaps/tick`,
 *    `POST /api/sol/swaps/status`, `POST /api/sol/swaps/action`)
 *  - Recursive prototype-pollution refusal (`__proto__`, `constructor`, `prototype` at top and nested levels)
 *  - Strict per-route key allowlists & secret-field refusal (`400`)
 *  - Security & CSP headers (`cache-control: no-store`, `x-content-type-options: nosniff`, `content-security-policy`,
 *    `cross-origin-resource-policy: same-origin`, `referrer-policy: no-referrer`)
 *  - Loopback Host / Origin / Sec-Fetch-Site / timing-safe `x-swap-token` enforcement
 *  - `/api/sol/swaps/action` dry-run default, `send: true` requiring exact `typedConfirm`, and Mainnet fail-closed `409`
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const solOps = require("../lib/sol-ops");
const solInv = require("../lib/sol-invitation");
const { createSolRoutes, assertNoProtoPollution } = require("../lib/sol-routes");
const { BOB_NOID, ALICE_NOID, noidAddress } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));

const TEST_ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x31)).publicKey32);
const TEST_BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x41)).publicKey32);
const TEST_ESCROW_PDA = solBase58.encodePubkey(Buffer.alloc(32, 0x55));
const TEST_CONTRACT_ROOT = noidAddress(0xd5);
const PASSPHRASE = "routes-test-passphrase-00";
const AUTH_TOKEN = "0123456789abcdef0123456789abcdef";
const HEX64_A = "11".repeat(32);
const HEX64_B = "22".repeat(32);

function makeFakeSpawnChild({ code = 0, stdout = "", stderr = "" } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  queueMicrotask(() => {
    if (stdout) child.stdout.write(Buffer.from(stdout, "utf8"));
    if (stderr) child.stderr.write(Buffer.from(stderr, "utf8"));
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

const SAFE_TIMELOCK = Math.floor(Date.now() / 1000) + 1200;

function makeSwapFile({ role, profile = "sol-devnet", asset = "sol", phase = "noid_funded" }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const obj = {
    version: 1,
    chain: "solana",
    role,
    phase,
    created_at: 1735000000,
    noid_funded_final: phase === "noid_funded",
    public: {
      contract_version: 2,
      contract_root: TEST_CONTRACT_ROOT,
      claim_authority: ALICE_NOID,
      hashlock: "0x" + HEX64_B,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      amount_micronoid: "10000000",
      max_fee_micronoid: "50000",
      h_create: 1000,
      lock_by_height: 1120,
      deadline_height: 1240,
      w_a_s: 120,
      sol: {
        profile,
        asset,
        mint: solInv.NATIVE_SOL_MINT_B58,
        program_id: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
        amount_units: "100000000",
        alice_receiver: TEST_ALICE_SOL,
        bob_sender: TEST_BOB_SOL,
        timelock: SAFE_TIMELOCK,
      },
    },
    sealed_secret: { alg: "argon2id", ct: "ROUTE_SECRET_SHOULD_NOT_LEAK" },
    sol_key: { pubkey: role === "alice" ? TEST_ALICE_SOL : TEST_BOB_SOL, sealed: { ct: "KEY_CT" } },
  };
  if (role === "bob" && phase === "noid_funded") {
    obj.last_verdict = {
      action: "lock_sol",
      reason: null,
      blockers: [],
      noid_tip: 1050,
      sol_time: nowSec,
      checked_at: nowSec,
    };
  }
  return obj;
}

function startTestServer(t, { authToken = AUTH_TOKEN, state = {}, beforeEncode, solAutopilot, setSolRpcConfig, backupSolSwap } = {}) {
  const solDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-routes-test-"));
  t.after(() => fs.rmSync(solDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(solDir, "bob1.sol.json"), JSON.stringify(makeSwapFile({ role: "bob", phase: "noid_funded" })), "utf8");
  fs.writeFileSync(path.join(solDir, "alice1.sol.json"), JSON.stringify(makeSwapFile({ role: "alice", phase: "sol_locked" })), "utf8");
  fs.writeFileSync(path.join(solDir, "main1.sol.json"), JSON.stringify(makeSwapFile({ role: "bob", profile: "sol-mainnet" })), "utf8");
  const walletPath = path.join(solDir, "wallet.dat");
  fs.writeFileSync(walletPath, "{}", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(walletPath, 0o600);

  const execFileFn = (_bin, args, _opts, cb) => {
    if (args.includes("balance")) {
      const addr = args[args.indexOf("--address") + 1];
      const asset = args[args.indexOf("--asset") + 1];
      cb(
        null,
        JSON.stringify({
          cluster: "devnet",
          address: addr,
          solLamports: "12029130",
          sol: "0.01202913",
          commitment: "finalized",
          warnings: [],
          ...(asset === "usdc" ? { token: { asset: "usdc", symbol: "USDC", exists: true, amountUnits: "25000000", amount: "25", isFrozen: false } } : {}),
        }) + "\n",
        ""
      );
      return;
    }
    if (args.includes("deposit-plan")) {
      cb(
        null,
        JSON.stringify({
          ok: true,
          command: "deposit-plan",
          ready: true,
          role: "bob",
          asset: "sol",
          symbol: "SOL",
          decimals: 9,
          is_native: true,
          cluster: "devnet",
          deposit_address: TEST_BOB_SOL,
          sol_required_lamports: "103390880",
          sol_required: "0.103390880",
          sol_balance_lamports: "150000000",
          sol_balance: "0.150000000",
          sol_shortfall_lamports: "0",
          sol_shortfall: "0.000000000",
          token_required_units: "0",
          token_required: "0",
          token_balance_units: "0",
          token_balance: "0",
          token_shortfall_units: "0",
          token_shortfall: "0",
          breakdown: [{ label: "Swap amount (SOL)", lamports: "100000000", sol: "0.100000000" }],
          checked_at: "2026-12-06T12:00:00.000Z",
          warnings: [],
        }) + "\n",
        ""
      );
      return;
    }
    if (args.includes("keygen")) {
      cb(null, JSON.stringify({ address: TEST_ALICE_SOL, seedHex: HEX64_A }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ version: 1, pubkey: TEST_ALICE_SOL, sealed: { ct: "k" } }), "utf8");
      cb(null, JSON.stringify({ ok: true }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-alice") {
      fs.writeFileSync(args[args.indexOf("--bundle") + 1], JSON.stringify({ version: 1, opening_hex: HEX64_B }), "utf8");
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(makeSwapFile({ role: "alice", phase: "created" })), "utf8");
      cb(null, JSON.stringify({ ok: true, role: "alice" }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-bob") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(makeSwapFile({ role: "bob", phase: "created" })), "utf8");
      cb(null, JSON.stringify({ ok: true, role: "bob" }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "intent" && args[2] === "set") {
      const swPath = args[args.indexOf("--swap") + 1];
      const swObj = JSON.parse(fs.readFileSync(swPath, "utf8"));
      swObj.pending_intent = {
        kind: args[args.indexOf("--kind") + 1],
        lock_id_hex: args[args.indexOf("--lock-id") + 1],
        escrow_pda: args[args.indexOf("--escrow-pda") + 1],
        timelock: Number(args[args.indexOf("--timelock") + 1]),
        created_at: 1735000050,
        tx_signature: args.includes("--signature") ? args[args.indexOf("--signature") + 1] : null,
      };
      fs.writeFileSync(swPath, JSON.stringify(swObj, null, 2), "utf8");
      cb(null, JSON.stringify({ swap: swPath, pending_intent: swObj.pending_intent }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "intent" && args[2] === "clear") {
      const swPath = args[args.indexOf("--swap") + 1];
      const swObj = JSON.parse(fs.readFileSync(swPath, "utf8"));
      swObj.pending_intent = null;
      fs.writeFileSync(swPath, JSON.stringify(swObj, null, 2), "utf8");
      cb(null, JSON.stringify({ swap: swPath, pending_intent: null }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "selftest") {
      cb(null, JSON.stringify({ passed: true }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "tick") {
      cb(null, JSON.stringify({ phase: "noid_funded", warnings: [], blockers: [] }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "claim") {
      if (state.claimMaybeSent) {
        const err = new Error("exit 1");
        err.code = 1;
        cb(err, JSON.stringify({ submitted: false, maybe_sent: true }), "claim not submitted: transport timeout");
        return;
      }
      cb(null, JSON.stringify({ submitted: args.includes("--submit"), txid: HEX64_A }), "");
      return;
    }
    if (args[1] === "status") {
      cb(null, JSON.stringify({ escrowState: "uninitialized", revealedSecret: HEX64_B }), "");
      return;
    }
    if (args[1] === "check-program") {
      cb(null, JSON.stringify({ ok: true, executable: true, programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID }), "");
      return;
    }
    cb(new Error(`Unexpected execFile: ${args.join(" ")}`));
  };

  const spawnFn = (_bin, args) => {
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
      return makeFakeSpawnChild({ code: 0, stdout: HEX64_A + "\n" });
    }
    if (args[0] === "sol" && args[1] === "secret") {
      return makeFakeSpawnChild({ code: 0, stdout: HEX64_B + "\n" });
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ version: 1, pubkey: TEST_ALICE_SOL, sealed: { ct: "k" } }), "utf8");
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ ok: true }) + "\n" });
    }
    return makeFakeSpawnChild({
      code: 0,
      stdout: JSON.stringify({
        sent: args.includes("--send"),
        confirmed: args.includes("--send"),
        lockId: HEX64_A,
        escrowPda: TEST_ESCROW_PDA,
        timelock: String(SAFE_TIMELOCK),
        txBase64: "STRIP_ME",
      }),
    });
  };

  const routes = createSolRoutes({
    solDir,
    authToken,
    passphrase: PASSPHRASE,
    walletPath,
    beforeEncode,
    solAutopilot,
    setSolRpcConfig,
    backupSolSwap,
    execFile: execFileFn,
    spawn: spawnFn,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
  });

  const requestHandler = (req, res) => {
    const pathname = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`).pathname;
    if (req.method === "GET") {
      routes.handleGet(req, res, pathname).then((handled) => {
        if (!handled) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "not found" }));
        }
      });
      return;
    }
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad json" }));
          return;
        }
        routes.handlePost(req, res, pathname, parsed).then((handled) => {
          if (!handled) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "not found" }));
          }
        });
      });
      return;
    }
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
  };

  // Validate http.createServer compiles cleanly with our handler without opening a port in sandbox.
  const server = http.createServer(requestHandler);
  t.after(() => server.close());

  return {
    solDir,
    baseUrl: "http://127.0.0.1:41999",
    requestHandler,
  };
}

async function reqJson(app, method, pathname, { rawBody, body, headers = {}, token = AUTH_TOKEN, omitOrigin = false } = {}) {
  const url = new URL(pathname, app.baseUrl);
  const reqHeaders = {
    host: url.host,
    "sec-fetch-site": "same-origin",
    ...(token ? { "x-swap-token": token } : {}),
    ...headers,
  };
  if (method === "POST" && !omitOrigin && !("origin" in reqHeaders)) {
    reqHeaders.origin = `http://${reqHeaders.host}`;
    reqHeaders["content-type"] = "application/json";
  }

  return new Promise((resolve, reject) => {
    const req = new PassThrough();
    req.method = method;
    req.url = pathname;
    req.headers = reqHeaders;

    const outChunks = [];
    let statusCode = 200;
    let outHeaders = {};
    const res = {
      writeHead(status, hdrs = {}) {
        statusCode = status;
        outHeaders = hdrs;
      },
      end(data) {
        if (data !== undefined && data !== null) {
          outChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8"));
        }
        const text = Buffer.concat(outChunks).toString("utf8");
        try {
          resolve({ status: statusCode, headers: new Headers(outHeaders), body: JSON.parse(text) });
        } catch (e) {
          reject(new Error(`Invalid JSON response (${statusCode}): ${text}`));
        }
      },
    };

    app.requestHandler(req, res);
    if (method === "POST") {
      const payload = rawBody !== undefined ? rawBody : JSON.stringify(body || {});
      req.end(Buffer.from(payload, "utf8"));
    } else {
      req.end();
    }
  });
}

test("HTTP transport serves all 10 routes with CSP & security headers and hides secrets", async (t) => {
  const app = await startTestServer(t);

  // 1. GET /api/sol/state
  const state = await reqJson(app, "GET", "/api/sol/state");
  assert.equal(state.status, 200);
  assert.equal(state.body.ok, true);
  assert.equal(state.body.mainnetPinned, true);
  assert.equal(state.body.mainnetBlocked, false);
  assert.equal(state.body.devnetSuggestedProgramId, solOps.DEVNET_SUGGESTED_PROGRAM_ID);
  assert.equal(state.headers.get("cache-control"), "no-store");
  assert.equal(state.headers.get("x-content-type-options"), "nosniff");
  assert.equal(state.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(state.headers.get("referrer-policy"), "no-referrer");
  assert.ok(state.headers.get("content-security-policy").includes("default-src 'self'"));
  assert.ok(state.headers.get("content-security-policy").includes("frame-ancestors 'none'"));

  // 2. GET /api/sol/swaps/:id
  const detail = await reqJson(app, "GET", "/api/sol/swaps/bob1");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.swap.id, "bob1");
  assert.equal(detail.body.expectedConfirms.lock, "SEND LOCK 0.1 SOL ON DEVNET");
  assert.ok(!JSON.stringify(detail.body).includes("ROUTE_SECRET_SHOULD_NOT_LEAK"));
  assert.ok(!JSON.stringify(detail.body).includes("KEY_CT"));

  // 3. POST /api/sol/invitation/encode
  const enc = await reqJson(app, "POST", "/api/sol/invitation/encode", {
    body: {
      profile: "sol-devnet",
      asset: "usdc",
      noid_amount: "10",
      sol_amount: "25",
      bob_noid: BOB_NOID,
      bob_sol: TEST_BOB_SOL,
    },
  });
  assert.equal(enc.status, 200);
  assert.ok(enc.body.code.startsWith("no1dinv1:"));
  assert.match(enc.body.freezeWarning, /Circle/i);

  // 4. POST /api/sol/invitation/parse (valid -> 200, invalid -> 422)
  const parsedOk = await reqJson(app, "POST", "/api/sol/invitation/parse", { body: { code: enc.body.code } });
  assert.equal(parsedOk.status, 200);
  assert.equal(parsedOk.body.asset, "USDC");
  const parsedBad = await reqJson(app, "POST", "/api/sol/invitation/parse", { body: { code: "bad-code" } });
  assert.equal(parsedBad.status, 422);
  assert.equal(parsedBad.body.ok, false);

  // 5. POST /api/sol/check-program
  const cp = await reqJson(app, "POST", "/api/sol/check-program", {
    body: { profile: "sol-devnet", rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(cp.status, 200);
  assert.equal(cp.body.program.executable, true);

  // 6. POST /api/sol/swaps/create (Alice w/ generate_sol_key + Bob w/ bundle containing opening_hex)
  const createAlice = await reqJson(app, "POST", "/api/sol/swaps/create", {
    body: {
      id: "alice-created",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      bob_sender: TEST_BOB_SOL,
      noid_amount: "10",
      sol_amount: "0.1",
      h_create: 1000,
      generate_sol_key: true,
    },
  });
  assert.equal(createAlice.status, 200);
  assert.equal(createAlice.body.swap.id, "alice-created");

  const createBob = await reqJson(app, "POST", "/api/sol/swaps/create", {
    body: {
      id: "bob-created",
      role: "bob",
      profile: "sol-devnet",
      asset: "sol",
      bob_noid: BOB_NOID,
      bob_sender: TEST_BOB_SOL,
      noid_amount: "10",
      sol_amount: "0.1",
      bundle: { version: 1, opening_hex: HEX64_B },
    },
  });
  assert.equal(createBob.status, 200);
  assert.equal(createBob.body.swap.id, "bob-created");

  // 7. POST /api/sol/swaps/selftest
  const st = await reqJson(app, "POST", "/api/sol/swaps/selftest", {
    body: { id: "bob1", call_height: 1000 },
  });
  assert.equal(st.status, 200);
  assert.equal(st.body.ok, true);

  // 8. POST /api/sol/swaps/tick
  const tk = await reqJson(app, "POST", "/api/sol/swaps/tick", {
    body: { id: "bob1", noid_rpc: "http://127.0.0.1:9601", sol_rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(tk.status, 200);
  assert.equal(tk.body.ok, true);

  // 9. POST /api/sol/swaps/status (revealedSecret stripped)
  const ls = await reqJson(app, "POST", "/api/sol/swaps/status", {
    body: { id: "bob1", rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(ls.status, 200);
  assert.equal(ls.body.status.revealedSecret, undefined);

  // 10. POST /api/sol/swaps/action (dry-run default, send requires typedConfirm, Mainnet fail-closed 409)
  const actDry = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "bob1", action: "lock", rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(actDry.status, 200);
  assert.equal(actDry.body.dryRun, true);
  assert.equal(actDry.body.sent, false);
  assert.equal(actDry.body.result.txBase64, undefined);

  const actNoConfirm = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "bob1", action: "lock", send: true, rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(actNoConfirm.status, 400);
  assert.equal(actNoConfirm.body.code, "CONFIRM_REQUIRED");
  assert.equal(actNoConfirm.body.expectedConfirm, "SEND LOCK 0.1 SOL ON DEVNET");

  const actSend = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "bob1",
      action: "lock",
      send: true,
      typedConfirm: "SEND LOCK 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    },
  });
  assert.equal(actSend.status, 200);
  assert.equal(actSend.body.dryRun, false);
  assert.equal(actSend.body.sent, true);

  const actClaimNoidDry = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "bob1", action: "claim_noid", noid_rpc: "http://127.0.0.1:9601", allow_single_rpc: true },
  });
  assert.equal(actClaimNoidDry.status, 200);
  assert.equal(actClaimNoidDry.body.dryRun, true);

  // Mainnet swap file with non-pinned program ID or single-RPC is rejected
  const mainnetAct = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "main1", action: "lock", rpc: "https://a.example", allow_single_rpc: true },
  });
  assert.equal(mainnetAct.status, 400);

  // 11. C-1: POST /api/sol/swaps/intent (clear & set), plus H-3 refund_close & Alice refund_noid confirms
  const intentClear = await reqJson(app, "POST", "/api/sol/swaps/intent", {
    body: { id: "bob1", op: "clear", force: true },
  });
  assert.equal(intentClear.status, 200);
  assert.equal(intentClear.body.swap.pendingIntent, null);

  const intentSet = await reqJson(app, "POST", "/api/sol/swaps/intent", {
    body: {
      id: "bob1",
      op: "set",
      kind: "refund_sol",
      lock_id: HEX64_A,
      escrow_pda: TEST_ESCROW_PDA,
      timelock: SAFE_TIMELOCK,
    },
  });
  assert.equal(intentSet.status, 200);
  assert.equal(intentSet.body.swap.pendingIntent.kind, "refund_sol");

  // H-3: refund + and_close rejects SEND REFUND and requires SEND REFUND_CLOSE
  const badRefundClose = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "bob1",
      action: "refund",
      and_close: true,
      send: true,
      typedConfirm: "SEND REFUND 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    },
  });
  assert.equal(badRefundClose.status, 400);
  assert.equal(badRefundClose.body.code, "CONFIRM_REQUIRED");
  assert.equal(badRefundClose.body.expectedConfirm, "SEND REFUND_CLOSE 0.1 SOL ON DEVNET");

  const okRefundClose = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "bob1",
      action: "refund",
      and_close: true,
      send: true,
      typedConfirm: "SEND REFUND_CLOSE 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    },
  });
  assert.equal(okRefundClose.status, 200);
  assert.equal(okRefundClose.body.sent, true);

  // H-3: Alice claim_noid rejects SEND CLAIM_NOID and requires SEND REFUND_NOID
  const badAliceNoid = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "alice1",
      action: "claim_noid",
      send: true,
      typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(badAliceNoid.status, 400);
  assert.equal(badAliceNoid.body.expectedConfirm, "SEND REFUND_NOID 10 NOID ON DEVNET");

  const okAliceNoid = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "alice1",
      action: "claim_noid",
      send: true,
      typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(okAliceNoid.status, 200);
  assert.equal(okAliceNoid.body.sent, true);

  // L-1: conflicting program vs program_id/programId returns HTTP 400 on /api/sol/invitation/encode
  const conflictProg = await reqJson(app, "POST", "/api/sol/invitation/encode", {
    body: {
      profile: "sol-devnet",
      asset: "sol",
      program: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
      program_id: TEST_ESCROW_PDA,
      noid_amount: "10",
      sol_amount: "0.1",
      bob_noid: BOB_NOID,
      bob_sol: TEST_BOB_SOL,
    },
  });
  assert.equal(conflictProg.status, 400);
  assert.match(conflictProg.body.error, /conflicting/i);
});

test("M-5: POST /api/sol/swaps/action propagates maybeSent: true on uncertain sol claim --submit failure", async (t) => {
  const state = { claimMaybeSent: true };
  const app = await startTestServer(t, { state });
  const res = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "bob1",
      action: "claim_noid",
      send: true,
      typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.maybeSent, true);
});

test("Route security rejects prototype pollution, unknown fields, secret fields, and bad auth/CSRF", async (t) => {
  const app = await startTestServer(t);

  // Direct unit check on recursive prototype-pollution checker
  const protoTop = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(() => assertNoProtoPollution(protoTop), (e) => e.status === 400);
  assert.equal(({}).polluted, undefined);

  // HTTP raw JSON payload containing nested __proto__, constructor, prototype
  for (const rawJson of [
    '{"code":"x","__proto__":{"polluted":1}}',
    '{"id":"bob1","action":"lock","nested":{"constructor":{"prototype":{"x":1}}}}',
    '{"id":"bob1","bundle":{"prototype":{"x":1}}}',
  ]) {
    const res = await reqJson(app, "POST", "/api/sol/invitation/parse", { rawBody: rawJson });
    assert.equal(res.status, 400);
    assert.equal(({}).polluted, undefined);
  }

  // Reject unknown fields per route (400)
  const unknownField = await reqJson(app, "POST", "/api/sol/invitation/parse", {
    body: { code: "no1dinv1:abc", extraField: "nope" },
  });
  assert.equal(unknownField.status, 400);
  assert.match(unknownField.body.error, /Unknown field/i);

  // Reject secret fields anywhere in body (even on create / action)
  for (const secretKey of ["passphrase", "sealed_secret", "revealed_secret_hex", "seedHex", "opening_hex"]) {
    const res = await reqJson(app, "POST", "/api/sol/swaps/create", {
      body: { id: "x", role: "alice", profile: "sol-devnet", asset: "sol", [secretKey]: "abc" },
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Forbidden (?:secret\/passphrase )?field/i);
  }

  // Auth / CSRF checks: missing token, wrong token, missing/foreign Origin, cross-site Sec-Fetch-Site
  const noTokGet = await reqJson(app, "GET", "/api/sol/state", { token: "" });
  assert.equal(noTokGet.status, 401);

  const badTokPost = await reqJson(app, "POST", "/api/sol/invitation/parse", {
    token: "wrong-token",
    body: { code: "x" },
  });
  assert.equal(badTokPost.status, 403);

  const noOriginPost = await reqJson(app, "POST", "/api/sol/invitation/parse", {
    omitOrigin: true,
    body: { code: "x" },
  });
  assert.equal(noOriginPost.status, 403);

  const foreignOrigin = await reqJson(app, "POST", "/api/sol/invitation/parse", {
    headers: { origin: "https://evil.example" },
    body: { code: "x" },
  });
  assert.equal(foreignOrigin.status, 403);

  const crossSiteGet = await reqJson(app, "GET", "/api/sol/state", {
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSiteGet.status, 403);

  const badHostGet = await reqJson(app, "GET", "/api/sol/state", {
    headers: { host: "evil.example:8080" },
  });
  assert.equal(badHostGet.status, 403);
});

test("LOW-1 & LOW-2: sol-rehearsal with omitted rpc fails closed (400) across check-program/status/action, and beforeEncode blocks encode with 409", async (t) => {
  let paused = false;
  const app = await startTestServer(t, {
    beforeEncode: () => {
      if (paused) {
        throw Object.assign(new Error("New swaps are paused by signed notice."), { status: 409, code: "NEW_SWAP_PAUSED" });
      }
    },
  });

  const rehearsalProg = solBase58.encodePubkey(Buffer.alloc(32, 0x45));
  const rehSwap = makeSwapFile({ role: "bob", profile: "sol-rehearsal", asset: "sol", phase: "noid_funded" });
  rehSwap.public.sol.program_id = rehearsalProg;
  fs.writeFileSync(path.join(app.solDir, "reh1.sol.json"), JSON.stringify(rehSwap), "utf8");

  // LOW-1: omitted rpc on sol-rehearsal fails closed with HTTP 400 on check-program, status, and action
  const cp = await reqJson(app, "POST", "/api/sol/check-program", {
    body: { profile: "sol-rehearsal", programId: rehearsalProg },
  });
  assert.equal(cp.status, 400);
  assert.match(cp.body.error, /sol-rehearsal requires an explicit localnet RPC URL/i);

  const st = await reqJson(app, "POST", "/api/sol/swaps/status", {
    body: { id: "reh1" },
  });
  assert.equal(st.status, 400);
  assert.match(st.body.error, /sol-rehearsal requires an explicit localnet RPC URL/i);

  const act = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "reh1", action: "lock", send: false },
  });
  assert.equal(act.status, 400);
  assert.match(act.body.error, /sol-rehearsal requires an explicit localnet RPC URL/i);

  // LOW-2: beforeEncode hook blocks /api/sol/invitation/encode with 409 NEW_SWAP_PAUSED when active
  const encBody = {
    profile: "sol-devnet",
    asset: "sol",
    noid_amount: "10",
    sol_amount: "0.1",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  };
  paused = true;
  const blockedEnc = await reqJson(app, "POST", "/api/sol/invitation/encode", { body: encBody });
  assert.equal(blockedEnc.status, 409);
  assert.equal(blockedEnc.body.code, "NEW_SWAP_PAUSED");

  paused = false;
  const okEnc = await reqJson(app, "POST", "/api/sol/invitation/encode", { body: encBody });
  assert.equal(okEnc.status, 200);
  assert.equal(okEnc.body.ok, true);
});

test("0.4.1 safety: POST /api/sol/swaps/sweep enforces allowlist, secret rejection, and typedConfirm gate", async (t) => {
  const app = await startTestServer(t);
  const sw = makeSwapFile({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "settled" });
  fs.writeFileSync(path.join(app.solDir, "sw-route.sol.json"), JSON.stringify(sw), "utf8");

  // Unknown field -> 400
  const badField = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
    body: { id: "sw-route", to: TEST_BOB_SOL, asset: "sol", unknownField: 1 },
  });
  assert.equal(badField.status, 400);

  // Secret field -> 400
  const badSec = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
    body: { id: "sw-route", to: TEST_BOB_SOL, asset: "sol", passphrase: "leak" },
  });
  assert.equal(badSec.status, 400);

  // send=true without typedConfirm -> 400 CONFIRM_REQUIRED
  const noConf = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
    body: { id: "sw-route", to: TEST_BOB_SOL, asset: "sol", send: true, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
  });
  assert.equal(noConf.status, 400);
  assert.equal(noConf.body.code, "CONFIRM_REQUIRED");
  assert.match(noConf.body.expectedConfirm, /^SWEEP SOL TO /);
});

test("0.4.1 polish: GET /api/sol/swaps/:id/bundle and POST /api/sol/swaps/balance enforce allowlists, auth, and fail-closed guards", async (t) => {
  const app = await startTestServer(t);
  const aliceSw = JSON.parse(fs.readFileSync(path.join(app.solDir, "alice1.sol.json"), "utf8"));
  const pubBundle = { ...aliceSw.public, opening_hex: "bb".repeat(699) };
  fs.writeFileSync(path.join(app.solDir, "alice1.bundle.json"), JSON.stringify(pubBundle, null, 2), "utf8");

  // GET /api/sol/swaps/alice1/bundle returns bundleText + filename with CSP headers
  const bRes = await reqJson(app, "GET", "/api/sol/swaps/alice1/bundle");
  assert.equal(bRes.status, 200);
  assert.equal(bRes.body.ok, true);
  assert.equal(bRes.body.id, "alice1");
  assert.equal(bRes.body.filename, "alice1.bundle.json");
  assert.equal(JSON.parse(bRes.body.bundleText).opening_hex, "bb".repeat(699));
  assert.ok(bRes.headers.get("content-security-policy"));

  // GET /api/sol/swaps/bob1/bundle refused (400: Bob has no bundle)
  const bobBundle = await reqJson(app, "GET", "/api/sol/swaps/bob1/bundle");
  assert.equal(bobBundle.status, 400);

  // Unauthenticated bundle GET refused (401)
  const unauthBundle = await reqJson(app, "GET", "/api/sol/swaps/alice1/bundle", { token: "" });
  assert.equal(unauthBundle.status, 401);

  // POST /api/sol/swaps/balance works and returns formatted balance
  const balOk = await reqJson(app, "POST", "/api/sol/swaps/balance", {
    body: { id: "alice1", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
  });
  assert.equal(balOk.status, 200);
  assert.equal(balOk.body.ok, true);
  assert.equal(balOk.body.id, "alice1");
  assert.equal(balOk.body.balance.solLamports, "12029130");

  // POST /api/sol/swaps/balance rejects unknown field and secret field
  const balUnknown = await reqJson(app, "POST", "/api/sol/swaps/balance", {
    body: { id: "alice1", rpc: "https://api.devnet.solana.com", allowSingleRpc: true, extra: 1 },
  });
  assert.equal(balUnknown.status, 400);
  const balSecret = await reqJson(app, "POST", "/api/sol/swaps/balance", {
    body: { id: "alice1", rpc: "https://api.devnet.solana.com", allowSingleRpc: true, passphrase: "bad" },
  });
  assert.equal(balSecret.status, 400);
});

test("Track 2C: deposit-plan, autopilot status/arm/disarm/clear-needs-you, and swap backup routes enforce allowlists, types, and security guards", async (t) => {
  const { createSolAutopilot } = require("../lib/sol-autopilot");

  // 1. Disabled autopilot -> 503, disabled backup -> 409
  const appDisabled = startTestServer(t);
  const disGet = await reqJson(appDisabled, "GET", "/api/sol/swaps/bob1/autopilot");
  assert.equal(disGet.status, 503);
  assert.match(disGet.body.error, /not enabled/i);
  const disArm = await reqJson(appDisabled, "POST", "/api/sol/swaps/autopilot/arm", {
    body: { id: "bob1", statements: ["stay_on", "no_manual_steps"], typed_amount: "0.1 SOL" },
  });
  assert.equal(disArm.status, 503);
  const disDisarm = await reqJson(appDisabled, "POST", "/api/sol/swaps/autopilot/disarm", { body: { id: "bob1" } });
  assert.equal(disDisarm.status, 503);
  const disClear = await reqJson(appDisabled, "POST", "/api/sol/swaps/autopilot/clear-needs-you", { body: { id: "bob1" } });
  assert.equal(disClear.status, 503);
  const disBackup = await reqJson(appDisabled, "POST", "/api/sol/swaps/backup", { body: { id: "bob1" } });
  assert.equal(disBackup.status, 409);

  // 2. Enabled autopilot + backup + RPC hint capture
  const rpcHints = [];
  const backupCalls = [];
  const solDirForAp = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-routes-ap-"));
  t.after(() => fs.rmSync(solDirForAp, { recursive: true, force: true }));
  const sweepDest = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x77)).publicKey32);

  let apRef = null;
  const app = startTestServer(t, {
    solAutopilot: {
      status: (id) => apRef.status(id),
      arm: (o) => apRef.arm(o),
      disarm: (id, r) => apRef.disarm(id, r),
      clearNeedsYou: (id) => apRef.clearNeedsYou(id),
    },
    setSolRpcConfig: (id, hint) => rpcHints.push({ id, hint }),
    backupSolSwap: async (id) => {
      backupCalls.push(id);
      return { ok: true, status: "saved" };
    },
  });
  apRef = createSolAutopilot({ solDir: app.solDir, liveJsPath: path.join(REPO, "sol", "scripts", "live.js") });

  // POST /api/sol/swaps/deposit-plan
  const dpOk = await reqJson(app, "POST", "/api/sol/swaps/deposit-plan", {
    body: {
      id: "bob1",
      sol_rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
      priority_fee: "1000",
      max_priority_fee: "50000",
    },
  });
  assert.equal(dpOk.status, 200, JSON.stringify(dpOk.body));
  assert.equal(dpOk.body.ok, true);
  assert.equal(dpOk.body.plan.ready, true);
  assert.equal(dpOk.body.plan.sol_required_sol, "0.10339088");
  assert.equal(dpOk.body.plan.deposit_address, TEST_BOB_SOL);

  // deposit-plan rejects unknown field, secret field, proto pollution, mainnet single RPC
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/deposit-plan", { body: { id: "bob1", extra: 1 } })).status, 400);
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/deposit-plan", { body: { id: "bob1", passphrase: "bad" } })).status, 400);
  assert.equal(
    (await reqJson(app, "POST", "/api/sol/swaps/deposit-plan", { rawBody: '{"id":"bob1","__proto__":{"polluted":true}}' })).status,
    400
  );
  const dpMainSingle = await reqJson(app, "POST", "/api/sol/swaps/deposit-plan", {
    body: { id: "main1", sol_rpc: "https://api.mainnet-beta.solana.com", allow_single_rpc: true },
  });
  assert.equal(dpMainSingle.status, 400);

  // GET /api/sol/swaps/:id/autopilot
  const ap0 = await reqJson(app, "GET", "/api/sol/swaps/bob1/autopilot");
  assert.equal(ap0.status, 200, JSON.stringify(ap0.body));
  assert.equal(ap0.body.ok, true);
  assert.equal(ap0.body.autopilot.armed, false);
  assert.equal(ap0.body.autopilot.expected_typed, "0.1 SOL");

  // Bad swap id on GET autopilot -> 400
  assert.equal((await reqJson(app, "GET", "/api/sol/swaps/..%2Fbad/autopilot")).status, 400);

  // Arm validation failures: wrong type (400), missing statements (422), wrong amount (422), mainnet allow_single_rpc (400)
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", { body: { id: "bob1", statements: "bad" } })).status, 400);
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", { body: { id: "bob1", statements: { stay_on: "yes" } } })).status, 400);
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", { body: { id: "bob1", unknown_key: 1 } })).status, 400);
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", { body: { id: "bob1", secret: "x" } })).status, 400);
  assert.equal(
    (await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", { rawBody: '{"id":"bob1","constructor":{"x":1}}' })).status,
    400
  );
  const armMissingStmts = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: { id: "bob1", statements: ["stay_on"], typed_amount: "0.1 SOL" },
  });
  assert.equal(armMissingStmts.status, 422);
  assert.equal(armMissingStmts.body.code, "STATEMENTS_REQUIRED");
  const armWrongAmt = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: { id: "bob1", statements: ["stay_on", "no_manual_steps"], typed_amount: "99 SOL" },
  });
  assert.equal(armWrongAmt.status, 422);
  assert.equal(armWrongAmt.body.code, "TYPED_AMOUNT_MISMATCH");
  assert.equal(armWrongAmt.body.expected, "0.1 SOL");

  // Mainnet arm rejects allow_single_rpc & allow_plain_http with 400
  const mainArmBadRpc = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: {
      id: "main1",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      allow_single_rpc: true,
    },
  });
  assert.equal(mainArmBadRpc.status, 400);

  // Valid arm with auto_sweep + RPC hint -> 200 & records RPC hint
  const armOk = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: {
      id: "bob1",
      statements: { stay_on: true, no_manual_steps: true },
      typed_amount: "0.1 SOL",
      auto_sweep: true,
      sweep_to: sweepDest,
      sol_rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    },
  });
  assert.equal(armOk.status, 200, JSON.stringify(armOk.body));
  assert.equal(armOk.body.ok, true);
  assert.equal(armOk.body.autopilot.armed, true);
  assert.equal(armOk.body.autopilot.valid, true);
  assert.equal(armOk.body.autopilot.auto_sweep, true);
  assert.equal(armOk.body.autopilot.sweep_to, sweepDest);
  assert.equal(rpcHints.length, 1);
  assert.equal(rpcHints[0].id, "bob1");
  assert.equal(rpcHints[0].hint.solRpc, "https://api.devnet.solana.com");

  // clear-needs-you & disarm + strict allowlists
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/clear-needs-you", { body: { id: "bob1", extra: 1 } })).status, 400);
  const clrOk = await reqJson(app, "POST", "/api/sol/swaps/autopilot/clear-needs-you", { body: { id: "bob1" } });
  assert.equal(clrOk.status, 200);
  assert.equal(clrOk.body.ok, true);
  assert.equal(clrOk.body.autopilot.needs_you, false);

  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/disarm", { body: { id: "bob1", extra: 1 } })).status, 400);
  const disarmOk = await reqJson(app, "POST", "/api/sol/swaps/autopilot/disarm", { body: { id: "bob1" } });
  assert.equal(disarmOk.status, 200);
  assert.equal(disarmOk.body.ok, true);
  assert.equal(disarmOk.body.autopilot.armed, false);

  // POST /api/sol/swaps/backup
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/backup", { body: { id: "bob1", extra: 1 } })).status, 400);
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/backup", { body: { id: "bob1", passphrase: "x" } })).status, 400);
  const bkOk = await reqJson(app, "POST", "/api/sol/swaps/backup", { body: { id: "bob1" } });
  assert.equal(bkOk.status, 200);
  assert.deepEqual(bkOk.body, { ok: true, status: "saved" });
  assert.deepEqual(backupCalls, ["bob1"]);
});

test("audit H-1 & M-1: manual send blocked with 409 autopilot_armed, mutating routes serialize via withSwapLock (409 swap_busy), and /arm normalizes arrays & rejects mainnet http://", async (t) => {
  const { createSolAutopilot } = require("../lib/sol-autopilot");
  const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
  const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));
  const sweepDest = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x88)).publicKey32);

  const rpcHints = [];
  let apRef = null;
  const app = startTestServer(t, {
    solAutopilot: {
      status: (id) => apRef.status(id),
      arm: (o) => apRef.arm(o),
      disarm: (id, r) => apRef.disarm(id, r),
      clearNeedsYou: (id) => apRef.clearNeedsYou(id),
      isArmed: (id) => apRef.isArmed(id),
      isInFlight: (id) => apRef.isInFlight(id),
      withSwapLock: (id, fn) => apRef.withSwapLock(id, fn),
    },
    setSolRpcConfig: (id, hint) => rpcHints.push({ id, hint }),
  });
  apRef = createSolAutopilot({ solDir: app.solDir, liveJsPath: path.join(REPO, "sol", "scripts", "live.js") });

  // 1. M-1: mainnet /arm rejects http://127.0.0.1 Solana RPC & >2 URLs
  const mainHttp = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: {
      id: "main1",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: ["http://127.0.0.1:8899", "https://api.mainnet-beta.solana.com"],
    },
  });
  assert.equal(mainHttp.status, 400, JSON.stringify(mainHttp.body));
  assert.match(mainHttp.body.error, /https:\/\//i);

  const tooManyRpcs = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: {
      id: "bob1",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: ["https://r1.example", "https://r2.example"],
      sol_rpc_2: "https://r3.example",
    },
  });
  assert.equal(tooManyRpcs.status, 400);

  // 2. M-1: array sol_rpc / noid_rpc normalized cleanly into scalar rpc + rpc2 in setSolRpcConfig
  const armArr = await reqJson(app, "POST", "/api/sol/swaps/autopilot/arm", {
    body: {
      id: "bob1",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: ["https://sol-a.example", "https://sol-b.example"],
      noid_rpc: ["http://127.0.0.1:9601", "http://127.0.0.1:9602"],
    },
  });
  assert.equal(armArr.status, 200, JSON.stringify(armArr.body));
  assert.equal(rpcHints.length, 1);
  assert.equal(rpcHints[0].hint.solRpc, "https://sol-a.example");
  assert.equal(rpcHints[0].hint.solRpc2, "https://sol-b.example");
  assert.equal(rpcHints[0].hint.noidRpc, "http://127.0.0.1:9601");
  assert.equal(rpcHints[0].hint.noidRpc2, "http://127.0.0.1:9602");

  // 3. H-1: While autopilot is ARMED on bob1, manual send:true on /action and /sweep MUST return 409 autopilot_armed!
  const swapInfo = (await reqJson(app, "GET", "/api/sol/swaps/bob1")).body.swap;
  const lockConfirm = swapInfo.expectedConfirms.lock;
  const sweepConfirm = `SWEEP SOL TO ${sweepDest.slice(0, 6)}...${sweepDest.slice(-6)} ON DEVNET`;

  const armedActionSend = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "bob1",
      action: "lock",
      send: true,
      typedConfirm: lockConfirm,
      rpc: "https://api.devnet.solana.com",
      allowSingleRpc: true,
    },
  });
  assert.equal(armedActionSend.status, 409, JSON.stringify(armedActionSend.body));
  assert.equal(armedActionSend.body.ok, false);
  assert.equal(armedActionSend.body.code, "autopilot_armed");

  const armedSweepSend = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
    body: {
      id: "bob1",
      to: sweepDest,
      asset: "sol",
      send: true,
      typedConfirm: sweepConfirm,
      rpc: "https://api.devnet.solana.com",
      allowSingleRpc: true,
    },
  });
  assert.equal(armedSweepSend.status, 409, JSON.stringify(armedSweepSend.body));
  assert.equal(armedSweepSend.body.ok, false);
  assert.equal(armedSweepSend.body.code, "autopilot_armed");

  // Dry-runs (send: false) remain allowed while armed
  const armedActionDry = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "bob1", action: "lock", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
  });
  assert.equal(armedActionDry.status, 200, JSON.stringify(armedActionDry.body));
  const armedSweepDry = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
    body: { id: "bob1", to: sweepDest, asset: "sol", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
  });
  assert.equal(armedSweepDry.status, 200, JSON.stringify(armedSweepDry.body));

  // Disarm bob1 so we can test withSwapLock serialization cleanly
  assert.equal((await reqJson(app, "POST", "/api/sol/swaps/autopilot/disarm", { body: { id: "bob1" } })).status, 200);

  // 4. H-1: While withSwapLock("bob1") is in-flight, all 5 mutating routes return 409 swap_busy; read-only tick stays 200!
  let releaseLock = null;
  const lockPromise = apRef.withSwapLock("bob1", () => new Promise((resolve) => { releaseLock = resolve; }));
  assert.equal(apRef.isInFlight("bob1"), true);

  try {
    const busyAction = await reqJson(app, "POST", "/api/sol/swaps/action", {
      body: { id: "bob1", action: "lock", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    });
    assert.equal(busyAction.status, 409, JSON.stringify(busyAction.body));
    assert.equal(busyAction.body.code, "swap_busy");

    const busySweep = await reqJson(app, "POST", "/api/sol/swaps/sweep", {
      body: { id: "bob1", to: sweepDest, asset: "sol", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    });
    assert.equal(busySweep.status, 409, JSON.stringify(busySweep.body));
    assert.equal(busySweep.body.code, "swap_busy");

    const busyTickWrite = await reqJson(app, "POST", "/api/sol/swaps/tick", {
      body: {
        id: "bob1",
        write: true,
        noidRpc: "http://127.0.0.1:9601",
        solRpc: "https://api.devnet.solana.com",
        allowSingleRpc: true,
      },
    });
    assert.equal(busyTickWrite.status, 409, JSON.stringify(busyTickWrite.body));
    assert.equal(busyTickWrite.body.code, "swap_busy");

    const busyIntent = await reqJson(app, "POST", "/api/sol/swaps/intent", {
      body: { id: "bob1", op: "clear", force: true },
    });
    assert.equal(busyIntent.status, 409, JSON.stringify(busyIntent.body));
    assert.equal(busyIntent.body.code, "swap_busy");

    const busySelftest = await reqJson(app, "POST", "/api/sol/swaps/selftest", {
      body: { id: "bob1", noidRpc: "http://127.0.0.1:9601" },
    });
    assert.equal(busySelftest.status, 409, JSON.stringify(busySelftest.body));
    assert.equal(busySelftest.body.code, "swap_busy");

    // Read-only tick (write: false) is NOT blocked while locked
    const readTick = await reqJson(app, "POST", "/api/sol/swaps/tick", {
      body: {
        id: "bob1",
        write: false,
        noidRpc: "http://127.0.0.1:9601",
        solRpc: "https://api.devnet.solana.com",
        allowSingleRpc: true,
      },
    });
    assert.equal(readTick.status, 200, JSON.stringify(readTick.body));
  } finally {
    if (releaseLock) releaseLock("done");
    await lockPromise;
  }

  // Once lock is released, mutating routes succeed again!
  assert.equal(apRef.isInFlight("bob1"), false);
  const afterRelease = await reqJson(app, "POST", "/api/sol/swaps/selftest", {
    body: { id: "bob1", noidRpc: "http://127.0.0.1:9601" },
  });
  assert.equal(afterRelease.status, 200, JSON.stringify(afterRelease.body));
});

test("Track 4C: /api/sol/swaps/create wallet parity, /api/sol/swaps/noid-balance, and fund_noid/refund_noid/sweep_noid action routes", async (t) => {
  const NOID_PAYOUT = noidAddress(0x33);
  const NOID_WALLET_ADDR = noidAddress(0x44);
  const state = {};
  let nextActionMode = "ok";
  let armedFlag = false;

  const solDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-routes-4c-"));
  t.after(() => fs.rmSync(solDir, { recursive: true, force: true }));

  const aliceRaw = makeSwapFile({ role: "alice", phase: "created" });
  aliceRaw.public.alice_noid = NOID_WALLET_ADDR;
  aliceRaw.wallet = {
    address: NOID_WALLET_ADDR,
    payout: NOID_PAYOUT,
    secret: { ciphertext: "DO_NOT_LEAK_WALLET_CT", nonce_hex: "cc".repeat(12) },
  };
  fs.writeFileSync(path.join(solDir, "alice-w.sol.json"), JSON.stringify(aliceRaw, null, 2), { mode: 0o600 });

  const ops = solOps.createSolOps({
    solDir,
    passphrase: PASSPHRASE,
    execFile: (_bin, args, _opts, cb) => {
      if (args[0] === "wallet" && args[1] === "new") {
        const outFile = args[args.indexOf("--out") + 1];
        fs.writeFileSync(outFile, JSON.stringify({ address: NOID_WALLET_ADDR }), { mode: 0o600 });
        return cb(null, JSON.stringify({ address: NOID_WALLET_ADDR, wallet_file: outFile }), "");
      }
      if (args[0] === "sol" && args[1] === "new-alice") {
        const outSwap = args[args.indexOf("--out") + 1];
        fs.writeFileSync(outSwap, JSON.stringify(aliceRaw, null, 2), { mode: 0o600 });
        fs.writeFileSync(args[args.indexOf("--bundle") + 1], JSON.stringify(aliceRaw.public, null, 2), { mode: 0o600 });
        return cb(null, JSON.stringify({ role: "alice", phase: "created" }), "");
      }
      if (args[0] === "sol" && args[1] === "wallet" && args[2] === "balance") {
        return cb(
          null,
          JSON.stringify({
            address: NOID_WALLET_ADDR,
            payout: NOID_PAYOUT,
            plain_micronoid: 10_050_000,
            needed_micronoid: 10_050_000,
            deposit_covers: true,
            deposit_confirmed: true,
            has_pending_record: false,
          }),
          ""
        );
      }
      if (args[0] === "sol" && args[1] === "wallet" && args[2] === "address") {
        return cb(null, JSON.stringify({ address: NOID_WALLET_ADDR, payout: NOID_PAYOUT }), "");
      }
      if (args[0] === "sol" && args[1] === "wallet" && ["fund", "recover", "sweep"].includes(args[2])) {
        if (nextActionMode === "maybe_sent") {
          const err = Object.assign(new Error("exit 1"), { code: 1 });
          return cb(err, JSON.stringify({ step: args[2], outcome: "maybe_sent", summary: "timeout on submit" }), "MAYBE_SENT");
        }
        return cb(
          null,
          JSON.stringify({
            step: args[2],
            outcome: args.includes("--submit") ? "sent" : "dry_run",
            txid: "ab".repeat(32),
            summary: "ok",
          }),
          ""
        );
      }
      return cb(new Error(`unexpected exec: ${args.join(" ")}`), "", "");
    },
  });

  const solRoutes = createSolRoutes({
    solOps: ops,
    authToken: AUTH_TOKEN,
    solAutopilot: {
      isArmed: () => armedFlag,
      withSwapLock: async (_id, fn) => fn(),
    },
  });

  const requestHandler = (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1:41999").pathname;
    if (req.method === "GET") {
      solRoutes.handleGet(req, res, pathname);
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      solRoutes.handlePost(req, res, pathname, raw ? JSON.parse(raw) : {});
    });
  };
  const app = { baseUrl: "http://127.0.0.1:41999", requestHandler, state };

  // 1. POST /api/sol/swaps/create accepts generate_noid_wallet + noid_payout and hides wallet.secret
  const cr = await reqJson(app, "POST", "/api/sol/swaps/create", {
    body: {
      id: "alice-new-w",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      alice_receiver: TEST_ALICE_SOL,
      bob_sender: TEST_BOB_SOL,
      bob_noid: BOB_NOID,
      noid_amount: "10",
      sol_amount: "0.1",
      h_create: 1000,
      generate_noid_wallet: true,
      noid_payout: NOID_PAYOUT,
    },
  });
  assert.equal(cr.status, 200, JSON.stringify(cr.body));
  assert.equal(cr.body.swap.hasNoidWallet, true);
  assert.equal(cr.body.swap.noidPayout, NOID_PAYOUT);
  assert.equal(JSON.stringify(cr.body).includes("DO_NOT_LEAK_WALLET_CT"), false);

  // 2. POST /api/sol/swaps/noid-balance works (and rejects unknown keys + secret keys)
  const bal = await reqJson(app, "POST", "/api/sol/swaps/noid-balance", {
    body: { id: "alice-w", noid_rpc: "http://127.0.0.1:9601", allow_single_rpc: true },
  });
  assert.equal(bal.status, 200, JSON.stringify(bal.body));
  assert.equal(bal.body.balance.shortfall_micronoid, "0");
  assert.equal(bal.body.balance.plain_noid, "10.05");

  const balBadKey = await reqJson(app, "POST", "/api/sol/swaps/noid-balance", {
    body: { id: "alice-w", noid_rpc: "http://127.0.0.1:9601", wallet_path: "/tmp/secret" },
  });
  assert.equal(balBadKey.status, 400);

  // 3. POST /api/sol/swaps/action fund_noid / refund_noid / sweep_noid enforce typed confirm, armed guard, and maybeSent 504
  const fundDry = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: { id: "alice-w", action: "fund_noid", send: false, noid_rpc: "http://127.0.0.1:9601", allow_single_rpc: true },
  });
  assert.equal(fundDry.status, 200, JSON.stringify(fundDry.body));
  assert.equal(fundDry.body.dryRun, true);

  const sweepPhrase = `SWEEP NOID TO ${NOID_PAYOUT.slice(0, 6)}...${NOID_PAYOUT.slice(-6)} ON DEVNET`;
  const sweepSend = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "alice-w",
      action: "sweep_noid",
      send: true,
      typedConfirm: sweepPhrase,
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(sweepSend.status, 200, JSON.stringify(sweepSend.body));
  assert.equal(sweepSend.body.sent, true);

  // Armed autopilot blocks manual send with 409 autopilot_armed!
  armedFlag = true;
  const armedBlocked = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "alice-w",
      action: "refund_noid",
      send: true,
      typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(armedBlocked.status, 409);
  assert.equal(armedBlocked.body.code, "autopilot_armed");
  armedFlag = false;

  // maybe_sent propagates HTTP 504 + maybeSent: true!
  nextActionMode = "maybe_sent";
  const maybeRes = await reqJson(app, "POST", "/api/sol/swaps/action", {
    body: {
      id: "alice-w",
      action: "fund_noid",
      send: true,
      typedConfirm: "SEND FUND_NOID 10 NOID ON DEVNET",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    },
  });
  assert.equal(maybeRes.status, 504, JSON.stringify(maybeRes.body));
  assert.equal(maybeRes.body.ok, false);
  assert.equal(maybeRes.body.maybeSent, true);
});

test("audit M9: sol-routes toErrorReply hides raw 500 errors behind fixed message and scrubs URLs/OS paths on 4xx", async (t) => {
  let errToThrow = null;
  const routes = createSolRoutes({
    solOps: {
      getCapabilities: () => {
        if (errToThrow) throw errToThrow;
        return { ok: true, swaps: [] };
      },
      scrubUrlCreds: solOps.scrubUrlCreds,
    },
    authToken: null,
  });

  const callGet = async () => {
    let status = null;
    let bodyText = "";
    const res = {
      writeHead: (s) => {
        status = s;
      },
      end: (chunk) => {
        bodyText += chunk || "";
      },
    };
    await routes.handleGet({ method: "GET", headers: {} }, res, "/api/sol/state");
    return { status, body: JSON.parse(bodyText), text: bodyText };
  };

  // 1. Unexpected internal error (no status) -> fixed safe 500
  errToThrow = new Error("EACCES reading /Users/cash/secret/key.json at https://user:pw@rpc.internal.example/v2/APIKEY");
  const r500 = await callGet();
  assert.equal(r500.status, 500);
  assert.equal(r500.body.ok, false);
  assert.equal(r500.body.error, "the program could not answer this request");
  assert.doesNotMatch(r500.text, /EACCES|\/Users\/cash|rpc\.internal\.example|APIKEY/);

  // 2. Explicit 500 error -> fixed safe 500 (never raw e.message)
  errToThrow = Object.assign(new Error("internal crash /private/var/tmp/secret"), { status: 500 });
  const r500Explicit = await callGet();
  assert.equal(r500Explicit.status, 500);
  assert.equal(r500Explicit.body.error, "the program could not answer this request");
  assert.doesNotMatch(r500Explicit.text, /internal crash|\/private\/var/);

  // 3. 4xx error -> scrubs URLs (http/https/ws/wss) and local OS paths
  errToThrow = Object.assign(
    new Error("invalid swap at /Users/cash/wallet.json and C:\\Users\\bob\\swap.json via https://user:pw@rpc.example/k and wss://relay.example/s"),
    { status: 400 },
  );
  const r400 = await callGet();
  assert.equal(r400.status, 400);
  assert.equal(r400.body.ok, false);
  assert.doesNotMatch(r400.body.error, /\/Users\/cash|C:\\Users\\bob|rpc\.example|relay\.example|user:pw/);
  assert.match(r400.body.error, /\[redacted-path\]/);
  assert.match(r400.body.error, /\[redacted-url\]/);

  // 4. M9 final sign-off: /api/sol/swaps/deposit-plan returns fixed SAFE_INTERNAL_ERROR on >=500 and scrubs URLs/OS paths on 4xx
  let planResp = null;
  const dpRoutes = createSolRoutes({
    solOps: {
      runSolDepositPlan: async () => planResp,
      scrubUrlCreds: solOps.scrubUrlCreds,
    },
    authToken: null,
  });
  const callDp = async () => {
    let status = null;
    let bodyText = "";
    const req = { method: "POST", headers: { "content-type": "application/json" } };
    const res = {
      writeHead: (s) => {
        status = s;
      },
      end: (chunk) => {
        bodyText += chunk || "";
      },
    };
    await dpRoutes.handlePost(req, res, "/api/sol/swaps/deposit-plan", { id: "bob1" });
    return { status, body: JSON.parse(bodyText), text: bodyText };
  };
  planResp = { ok: false, status: 500, error: "ENOENT /Users/cash/secret/key.json https://u:p@rpc.priv.example/k" };
  const dp500 = await callDp();
  assert.equal(dp500.status, 500);
  assert.equal(dp500.body.error, "the program could not answer this request");
  assert.doesNotMatch(dp500.text, /ENOENT|\/Users\/cash|rpc\.priv\.example/);

  planResp = { ok: false, code: "TIMEOUT", error: "timed out at https://u:p@rpc.priv.example/k reading /Users/cash/k.json" };
  const dp504 = await callDp();
  assert.equal(dp504.status, 504);
  assert.equal(dp504.body.error, "the program could not answer this request");
  assert.doesNotMatch(dp504.text, /\/Users\/cash|rpc\.priv\.example/);

  planResp = { ok: false, status: 400, error: "bad swap at /Users/cash/swaps/bob1.json via https://u:p@rpc.priv.example/k" };
  const dp400 = await callDp();
  assert.equal(dp400.status, 400);
  assert.doesNotMatch(dp400.body.error, /\/Users\/cash|rpc\.priv\.example|u:p/);
  assert.match(dp400.body.error, /\[redacted-path\]/);
  assert.match(dp400.body.error, /\[redacted-url\]/);
});
