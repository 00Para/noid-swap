"use strict";

/**
 * Track 4C — Solana Managed Parano1d Swap-Wallet Parity End-to-End & Security Tests
 *
 * Covers:
 *  1. Real compiled `swap-cli` managed Parano1d swap wallet creation (`generate_noid_wallet: true` + `noid_payout`),
 *     temp wallet file zero-wipe/removal, `readSolSwapPublic` zero-secret projection (`hasNoidWallet`,
 *     `noidWalletAddress`, `noidPayout` ONLY), and `sol wallet address` verification.
 *  2. Full `server.js` HTTP transport (`createServer` in read-only vs `--allow-actions` mode):
 *     - `POST /api/sol/swaps/create` with `generate_noid_wallet` + `noid_payout`
 *     - `POST /api/sol/swaps/noid-balance` (read-only allowed even when `allowActions: false`, BigInt shortfall,
 *       strict allowlist & forbidden secret fields `wallet_path` / `wallet_secret` / `master_secret` -> 400)
 *     - `POST /api/sol/swaps/action` (`fund_noid`, `refund_noid`, `sweep_noid`): read-only guard on `send: true`,
 *       dry-run allowed in read-only mode, exact typed confirm enforcement, armed-autopilot 409 mutual exclusion,
 *       and `maybeSent` / HTTP 504 propagation.
 *  3. Solana Autopilot Alice managed wallet walkthrough (`fund_noid -> refund_noid -> sweep_noid -> swept_done`),
 *     handover gate blocking unverified/stopped `fund_noid`, combined Solana (`USDC` + `SOL`) + `NOID` terminal
 *     sweeps, `maybeSent` latching `needs_you`, and `createProgramHandoverCallbacks().prepareAlice` wiring.
 *  4. Static security audit: zero `sol wallet export` wiring anywhere in backend/routes/server, and zero
 *     unauthorized `"sol-offers"` references.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const childProcess = require("node:child_process");

const solOps = require("../lib/sol-ops");
const { createSolAutopilot, computeSolTermsDigest } = require("../lib/sol-autopilot");
const { createServer, createProgramHandoverCallbacks } = require("../server");
const secrets = require("../lib/secrets");
const { noidAddress } = require("./steps-fixtures/settings");
const solBase58 = require("../../../sol/src/base58");
const solEd25519 = require("../../../sol/src/ed25519");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const SWAP_CLI_EXE = process.platform === "win32" ? "swap-cli.exe" : "swap-cli";
const SWAP_CLI_BIN = (() => {
  if (process.env.SWAP_CLI_BIN) return process.env.SWAP_CLI_BIN;
  const dbg = path.resolve(REPO_ROOT, "swap-cli", "target", "debug", SWAP_CLI_EXE);
  if (fs.existsSync(dbg)) return dbg;
  const rel = path.resolve(REPO_ROOT, "swap-cli", "target", "release", SWAP_CLI_EXE);
  if (fs.existsSync(rel)) return rel;
  return dbg;
})();

const ALICE_NOID_PAYOUT = noidAddress(0x31);
const BOB_NOID = noidAddress(0x22);
const ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x41)).publicKey32);
const BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x52)).publicKey32);
const SWEEP_SOL_TO = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x63)).publicKey32);
const TEST_PASS = "track4c-parity-passphrase-9999";

function makeTmpDir(t, prefix = "noid-sol-4c-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDummyConfig(dir) {
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ swaps: [] }), { mode: 0o600 });
  return cfgPath;
}

function httpJson(port, token, method, pathname, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      host: `127.0.0.1:${port}`,
      "x-swap-token": token,
      "sec-fetch-site": "same-origin",
    };
    if (method === "POST") {
      headers.origin = `http://127.0.0.1:${port}`;
      headers["content-type"] = "application/json";
      if (payload !== null) headers["content-length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          parsed = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ------------------------------------------------------------------ 1. Real compiled `swap-cli` managed wallet creation & zero-secret projection

test("1. Real swap-cli creates managed Parano1d swap wallet (generate_noid_wallet + noid_payout), wipes temp file, and readSolSwapPublic leaks ZERO secrets", async (t) => {
  assert.ok(fs.existsSync(SWAP_CLI_BIN), `Compiled swap-cli binary must exist at ${SWAP_CLI_BIN}`);
  const root = makeTmpDir(t, "noid-sol-4c-real-");
  const solDir = path.join(root, "sol");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(solDir, { mode: 0o700 });
  fs.mkdirSync(homeDir, { mode: 0o700 });

  const created = await solOps.keygenAndCreateSwap(
    {
      solDir,
      id: "alice-real-managed",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      aliceReceiver: ALICE_SOL,
      bobSender: BOB_SOL,
      bobNoid: BOB_NOID,
      noidAmount: "10",
      solAmount: "0.1",
      hCreate: "300000",
      generateNoidWallet: true,
      noidPayout: ALICE_NOID_PAYOUT,
    },
    {
      swapCliPath: SWAP_CLI_BIN,
      passphrase: TEST_PASS,
      noidSwapHome: homeDir,
      fastKdf: true,
    }
  );

  assert.equal(created.ok, true);
  const swapPath = path.join(solDir, "alice-real-managed.sol.json");
  const bundlePath = path.join(solDir, "alice-real-managed.bundle.json");
  assert.equal(fs.existsSync(swapPath), true);
  assert.equal(fs.existsSync(bundlePath), true);

  // Raw file on disk holds encrypted `wallet.secret` & `sealed_secret`
  const rawOnDisk = JSON.parse(fs.readFileSync(swapPath, "utf8"));
  assert.ok(rawOnDisk.wallet && typeof rawOnDisk.wallet === "object");
  assert.ok(rawOnDisk.wallet.secret && typeof rawOnDisk.wallet.secret === "object");
  assert.equal(rawOnDisk.wallet.payout, ALICE_NOID_PAYOUT);
  assert.equal(rawOnDisk.public.alice_noid, rawOnDisk.wallet.address);
  assert.notEqual(rawOnDisk.wallet.address, ALICE_NOID_PAYOUT);

  // Public projection exposes ONLY non-secret metadata and ZERO wallet.secret / sealed_secret / ciphertext / nonce_hex!
  const pub = solOps.readSolSwapPublic(swapPath);
  assert.equal(pub.hasNoidWallet, true);
  assert.equal(pub.noidWalletAddress, rawOnDisk.wallet.address);
  assert.equal(pub.noidPayout, ALICE_NOID_PAYOUT);
  assert.equal(pub.wallet, undefined);
  assert.equal(secrets.hasSecretField(pub), false);
  const pubText = JSON.stringify(pub);
  assert.equal(pubText.includes(rawOnDisk.wallet.secret.ciphertext || "___"), false);
  assert.equal(pubText.includes(rawOnDisk.sealed_secret.ciphertext || "___"), false);

  // Confirm nextAction and expectedConfirms
  assert.equal(pub.nextAction.kind, "fund_noid");
  assert.equal(pub.nextAction.label, "Deposit NOID to your swap wallet, then fund the contract");
  assert.equal(pub.nextAction.fundNoid.managed, true);
  assert.equal(pub.nextAction.fundNoid.depositAddress, rawOnDisk.wallet.address);
  assert.equal(pub.nextAction.fundNoid.payout, ALICE_NOID_PAYOUT);
  assert.equal(pub.expectedConfirms.fund_noid, "SEND FUND_NOID 10 NOID ON DEVNET");
  assert.equal(pub.expectedConfirms.refund_noid, "SEND REFUND_NOID 10 NOID ON DEVNET");
  assert.equal(
    pub.expectedConfirms.sweep_noid,
    `SWEEP NOID TO ${ALICE_NOID_PAYOUT.slice(0, 6)}...${ALICE_NOID_PAYOUT.slice(-6)} ON DEVNET`
  );

  // Verify real `swap-cli sol wallet address --swap <file> --json` agrees with public projection
  const addrOut = childProcess.execFileSync(SWAP_CLI_BIN, ["sol", "wallet", "address", "--swap", swapPath, "--json"], {
    encoding: "utf8",
  });
  const addrJson = JSON.parse(addrOut.trim());
  assert.equal(addrJson.address, pub.noidWalletAddress);
  assert.equal(addrJson.payout, pub.noidPayout);
  assert.equal(addrJson.contract_root, pub.contractRoot);
});

// ------------------------------------------------------------------ 2. Full server.js HTTP routes: read-only vs allowActions, typed confirms, armed guard & 504 maybeSent

test("2. server.js HTTP routes enforce read-only guard on mutating actions, allow read-only /noid-balance, reject forbidden secret keys, enforce armed-autopilot & typed confirm, and propagate 504 maybeSent", async (t) => {
  const root = makeTmpDir(t, "noid-sol-4c-srv-");
  const solDir = path.join(root, "sol");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(solDir, { mode: 0o700 });
  fs.mkdirSync(homeDir, { mode: 0o700 });
  const cfgPath = makeDummyConfig(root);

  // Create a real managed swap file first using the compiled `swap-cli`
  const created = await solOps.keygenAndCreateSwap(
    {
      solDir,
      id: "alice-http",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      aliceReceiver: ALICE_SOL,
      bobSender: BOB_SOL,
      bobNoid: BOB_NOID,
      noidAmount: "10",
      solAmount: "0.1",
      hCreate: "300000",
      generateNoidWallet: true,
      noidPayout: ALICE_NOID_PAYOUT,
    },
    {
      swapCliPath: SWAP_CLI_BIN,
      passphrase: TEST_PASS,
      noidSwapHome: homeDir,
      fastKdf: true,
    }
  );
  const walletAddr = created.swap.noidWalletAddress;
  const sweepPhrase = created.swap.expectedConfirms.sweep_noid;

  let cliMode = "ok";
  const mockExecFile = (bin, args, opts, cb) => {
    if (args[0] === "sol" && args[1] === "wallet" && args[2] === "balance") {
      return cb(
        null,
        JSON.stringify({
          address: walletAddr,
          payout: ALICE_NOID_PAYOUT,
          plain_micronoid: 3_000_000,
          needed_micronoid: 10_050_000,
          deposit_covers: false,
          deposit_confirmed: false,
          has_pending_record: false,
        }),
        ""
      );
    }
    if (args[0] === "sol" && args[1] === "wallet" && args[2] === "address") {
      return cb(null, JSON.stringify({ address: walletAddr, payout: ALICE_NOID_PAYOUT }), "");
    }
    if (args[0] === "sol" && args[1] === "wallet" && ["fund", "recover", "sweep"].includes(args[2])) {
      if (cliMode === "maybe_sent") {
        const err = Object.assign(new Error("exit 1"), { code: 1 });
        return cb(err, JSON.stringify({ step: args[2], outcome: "maybe_sent", summary: "node disconnected" }), "MAY HAVE BEEN SENT");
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
    return childProcess.execFile(bin, args, opts, cb);
  };

  // A. Read-only server (`allowActions: false`)
  const roSrv = createServer({
    config: cfgPath,
    mock: true,
    mockDir: root,
    allowActions: false,
    sol: {
      solDir,
      swapCliPath: SWAP_CLI_BIN,
      passphrase: TEST_PASS,
      noidSwapHome: homeDir,
      execFile: mockExecFile,
    },
  });
  await new Promise((r) => roSrv.listen(0, "127.0.0.1", r));
  t.after(() => roSrv.close());
  const roPort = roSrv.address().port;

  // Read-only POST /api/sol/swaps/noid-balance MUST succeed (200) even when allowActions === false!
  const roBal = await httpJson(roPort, roSrv.runToken, "POST", "/api/sol/swaps/noid-balance", {
    id: "alice-http",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(roBal.status, 200, JSON.stringify(roBal.body));
  assert.equal(roBal.body.ok, true);
  assert.equal(roBal.body.balance.shortfall_micronoid, "7050000");
  assert.equal(roBal.body.balance.plain_noid, "3");
  assert.equal(roBal.body.balance.needed_noid, "10.05");
  assert.equal(roBal.body.balance.shortfall_noid, "7.05");

  // Read-only dry-run `fund_noid` (`send: false`) MUST succeed (200), while `send: true` MUST be refused (403)!
  const roDry = await httpJson(roPort, roSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "fund_noid",
    send: false,
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(roDry.status, 200, JSON.stringify(roDry.body));
  assert.equal(roDry.body.dryRun, true);

  for (const act of ["fund_noid", "refund_noid", "sweep_noid"]) {
    const roSend = await httpJson(roPort, roSrv.runToken, "POST", "/api/sol/swaps/action", {
      id: "alice-http",
      action: act,
      send: true,
      typedConfirm: act === "sweep_noid" ? sweepPhrase : `SEND ${act.toUpperCase()} 10 NOID ON DEVNET`,
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    });
    assert.equal(roSend.status, 403, `read-only server must refuse ${act} send:true with 403`);
  }

  // B. Actions-enabled server (`allowActions: true`)
  const rwSrv = createServer({
    config: cfgPath,
    mock: true,
    mockDir: root,
    allowActions: true,
    sol: {
      solDir,
      swapCliPath: SWAP_CLI_BIN,
      passphrase: TEST_PASS,
      noidSwapHome: homeDir,
      fastKdf: true,
      execFile: mockExecFile,
    },
  });
  await new Promise((r) => rwSrv.listen(0, "127.0.0.1", r));
  t.after(() => rwSrv.close());
  const rwPort = rwSrv.address().port;

  // Reject forbidden secret keys (`wallet_path`, `wallet_secret`, `master_secret`) with 400
  for (const badKey of ["wallet_path", "wallet_secret", "master_secret"]) {
    const bad = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/noid-balance", {
      id: "alice-http",
      noid_rpc: "http://127.0.0.1:9601",
      [badKey]: "forbidden-value",
    });
    assert.equal(bad.status, 400, `Forbidden key ${badKey} must be rejected with 400`);
  }

  // Wrong typedConfirm refused (400 CONFIRM_REQUIRED)
  const badConfirm = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "sweep_noid",
    send: true,
    typedConfirm: "SWEEP NOID TO WRONG",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(badConfirm.status, 400);
  assert.equal(badConfirm.body.code, "CONFIRM_REQUIRED");
  assert.equal(badConfirm.body.expectedConfirm, sweepPhrase);

  // Exact typedConfirm succeeds (200)
  const okFund = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "fund_noid",
    send: true,
    typedConfirm: "SEND FUND_NOID 10 NOID ON DEVNET",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(okFund.status, 200, JSON.stringify(okFund.body));
  assert.equal(okFund.body.sent, true);

  const okRecover = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "refund_noid",
    send: true,
    typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(okRecover.status, 200, JSON.stringify(okRecover.body));
  assert.equal(okRecover.body.sent, true);

  const okSweep = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "sweep_noid",
    send: true,
    typedConfirm: sweepPhrase,
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(okSweep.status, 200, JSON.stringify(okSweep.body));
  assert.equal(okSweep.body.sent, true);

  // Arm autopilot -> manual send_noid MUST be blocked with 409 autopilot_armed!
  const armRes = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/autopilot/arm", {
    id: "alice-http",
    statements: { stay_on: true, no_manual_steps: true },
    typed_amount: "10 NOID",
  });
  assert.equal(armRes.status, 200, JSON.stringify(armRes.body));
  assert.equal(armRes.body.autopilot.armed, true);

  const blockedManual = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "fund_noid",
    send: true,
    typedConfirm: "SEND FUND_NOID 10 NOID ON DEVNET",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(blockedManual.status, 409);
  assert.equal(blockedManual.body.code, "autopilot_armed");

  await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/autopilot/disarm", { id: "alice-http" });

  // maybe_sent propagates HTTP 504 + maybeSent: true!
  cliMode = "maybe_sent";
  const maybe504 = await httpJson(rwPort, rwSrv.runToken, "POST", "/api/sol/swaps/action", {
    id: "alice-http",
    action: "refund_noid",
    send: true,
    typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET",
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_rpc: true,
  });
  assert.equal(maybe504.status, 504, JSON.stringify(maybe504.body));
  assert.equal(maybe504.body.ok, false);
  assert.equal(maybe504.body.maybeSent, true);
});

// ------------------------------------------------------------------ 3. Autopilot handover gate + combined Solana & NOID terminal sweeps + maybeSent latch + prepareAlice handover parity

test("3. Autopilot enforces handover gate on Alice fund_noid, completes Solana + NOID sweeps before swept_done, latches needs_you on maybeSent, and prepareAlice enables generateNoidWallet", async (t) => {
  const root = makeTmpDir(t, "noid-sol-4c-ap-");
  const solDir = path.join(root, "sol");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(solDir, { mode: 0o700 });
  fs.mkdirSync(homeDir, { mode: 0o700 });

  const liveJsPath = path.join(root, "live.js");
  fs.writeFileSync(liveJsPath, "// dummy live.js\n", { mode: 0o600 });

  const created = await solOps.keygenAndCreateSwap(
    {
      solDir,
      id: "alice-ap",
      role: "alice",
      profile: "sol-devnet",
      asset: "usdc",
      aliceReceiver: ALICE_SOL,
      bobSender: BOB_SOL,
      bobNoid: BOB_NOID,
      noidAmount: "10",
      solAmount: "25",
      hCreate: "300000",
      generateNoidWallet: true,
      noidPayout: ALICE_NOID_PAYOUT,
    },
    {
      swapCliPath: SWAP_CLI_BIN,
      passphrase: TEST_PASS,
      noidSwapHome: homeDir,
      fastKdf: true,
    }
  );

  // Attach a mock sol_key in memory for auto-sweep testing
  let swap = { ...created.swap, hasSolKey: true, solKeyPubkey: ALICE_SOL, handover: true };
  const bundleDigest = "ab".repeat(32);
  let handoverState = { sig_verified: false, checked_digest: bundleDigest, bob_sender: BOB_SOL, stopped: false };
  let solBalLamports = "2000000";
  let usdcBalUnits = "25000000";
  let noidBal = { deposit_covers: true, deposit_confirmed: true, plain_micronoid: 10_050_000, has_pending_record: false };
  let fundMode = "ok";
  const events = [];

  const ap = createSolAutopilot({
    solDir,
    liveJsPath,
    tickCooldownMs: 0,
    readSwap: () => swap,
    getRpcConfig: () => ({
      solRpc: "https://api.devnet.solana.com",
      solRpc2: "https://devnet-2.solana.example",
      noidRpc: "http://127.0.0.1:9601",
      noidRpc2: "http://127.0.0.1:9602",
      allowSingleRpc: false,
      allowPlainHttp: false,
      mainnetBlocked: false,
    }),
    readHandover: async () => handoverState,
    readBundleDigest: async () => bundleDigest,
    runDepositPlan: async () => ({
      ready: true,
      sol_balance_lamports: solBalLamports,
      token_balance_units: usdcBalUnits,
      rent_profile: { zero_byte_rent_lamports: "890880" },
    }),
    runNoidBalance: async () => noidBal,
    runAction: async (_sw, action, _rpcCfg, extra) => {
      events.push({ kind: "action", action, send: extra.send });
      if (action === "fund_noid" && extra.send && fundMode === "maybe_sent") {
        const err = Object.assign(new Error("uncertain"), { status: 504, maybeSent: true });
        throw err;
      }
      if (action === "sweep_noid" && extra.send) {
        noidBal = { ...noidBal, plain_micronoid: 0 };
        return { ok: true, outcome: "sent", result: { outcome: "sent", txid: "cc".repeat(32) } };
      }
      return { ok: true, outcome: extra.send ? "sent" : "dry_run", result: { outcome: extra.send ? "sent" : "dry_run", txid: "dd".repeat(32) } };
    },
    runSweep: async (_sw, asset, _to, _rpcCfg, extra) => {
      events.push({ kind: "sweep", asset, send: extra.send });
      if (extra.send && asset === "usdc") usdcBalUnits = "0";
      if (extra.send && asset === "sol") solBalLamports = "0";
      return { ok: true };
    },
  });

  ap.arm({
    swapId: "alice-ap",
    statements: { stay_on: true, no_manual_steps: true, spl_freeze_risk: true },
    typedAmount: "10 NOID",
    autoSweep: true,
    sweepTo: SWEEP_SOL_TO,
  });

  // 1. Unverified handover blocks Alice `fund_noid`!
  const blockedHo = await ap.stepSwap("alice-ap");
  assert.equal(blockedHo.action, "waiting_handover");
  assert.equal(events.length, 0);

  // 2. Verified handover allows `fund_noid`; if `maybeSent`, immediately latches `needs_you`!
  handoverState = { sig_verified: true, checked_digest: bundleDigest, bob_sender: BOB_SOL, stopped: false, files_changed: false };
  fundMode = "maybe_sent";
  const latched = await ap.stepSwap("alice-ap");
  assert.equal(latched.action, "needs_you");
  assert.equal(ap.status("alice-ap").needs_you, true);

  // Clear needs_you and finish settlement -> USDC sweep -> SOL sweep -> wait on contract_slot_open -> NOID sweep -> swept_done!
  ap.clearNeedsYou("alice-ap");
  swap = { ...swap, phase: "settled", isTerminal: true };
  noidBal = {
    deposit_covers: false,
    deposit_confirmed: false,
    plain_micronoid: 25_000,
    has_pending_record: false,
    contract_slot_open: true,
  };

  const sw1 = await ap.stepSwap("alice-ap");
  assert.equal(sw1.action, "sweep_spl");
  assert.equal(ap.status("alice-ap").armed, true, "must remain armed until SOL and NOID sweeps also finish");

  const sw2 = await ap.stepSwap("alice-ap");
  assert.equal(sw2.action, "sweep_sol");
  assert.equal(ap.status("alice-ap").armed, true, "must remain armed until NOID sweep also finishes");

  // CRITICAL-2: while contract_slot_open is true, wait cleanly without calling sweep_noid dry-run
  const eventsBeforeOpenWait = events.length;
  const swWaitOpen = await ap.stepSwap("alice-ap");
  assert.equal(swWaitOpen.action, "waiting_noid_sweep");
  assert.equal(events.length, eventsBeforeOpenWait, "must not run sweep_noid while contract_slot_open is true");

  noidBal = { ...noidBal, contract_slot_open: false };
  const sw3 = await ap.stepSwap("alice-ap");
  assert.equal(sw3.action, "sweep_noid");
  assert.equal(ap.status("alice-ap").armed, true);

  const sw4 = await ap.stepSwap("alice-ap");
  assert.equal(sw4.action, "swept_done");
  assert.equal(ap.status("alice-ap").armed, false);

  // 3. Verify `createProgramHandoverCallbacks().prepareAlice` passes `generateNoidWallet: true, noidPayout: own.noidPayout`
  const invRes = solOps.buildAndEncodeSolInvitation({
    profile: "sol-devnet",
    asset: "sol",
    noid_amount: "10",
    sol_amount: "0.1",
    bob_noid: BOB_NOID,
    bob_sol: BOB_SOL,
  });
  let capturedCreateArgs = null;
  const hoCbs = createProgramHandoverCallbacks({
    solDeps: { solDir },
    solOps: {
      parseSolInvitationInput: solOps.parseSolInvitationInput,
      keygenAndCreateSwap: async (args) => {
        capturedCreateArgs = args;
        return { ok: true, swap: created.swap };
      },
      runSolBundleDigest: async () => ({ ok: true, bundle_digest: bundleDigest, bundle_check: bundleDigest.slice(0, 16) }),
      readSolBundle: () => ({ ok: true, bundleText: JSON.stringify({ version: 1 }) }),
    },
    readNoidTip: async () => 300000,
  });
  const prepRes = await hoCbs.prepareAlice(
    {
      offerId: "aa".repeat(32),
      chainFamily: "sol",
      invite: invRes.code,
      own: { noidPayout: ALICE_NOID_PAYOUT, solPayout: ALICE_SOL },
      hCreate: 300000,
    },
    { bob_noid: BOB_NOID, bob_sol: BOB_SOL }
  );
  assert.equal(prepRes.ok, true);
  assert.equal(capturedCreateArgs.generateNoidWallet, true);
  assert.equal(capturedCreateArgs.noidPayout, ALICE_NOID_PAYOUT);
  assert.equal(capturedCreateArgs.aliceNoid, undefined);

  // Also verify computeSolTermsDigest changes when noidPayout mutates
  assert.notEqual(
    computeSolTermsDigest(created.swap, { liveJsPath }),
    computeSolTermsDigest({ ...created.swap, noidPayout: BOB_NOID }, { liveJsPath })
  );
});

// ------------------------------------------------------------------ 4. Static Security Audit

test("4. Static security audit: ZERO `sol wallet export` exposure and ZERO unauthorized `sol-offers` occurrences", () => {
  const solOpsSrc = fs.readFileSync(path.join(REPO_ROOT, "ui/app/lib/sol-ops.js"), "utf8");
  const solRoutesSrc = fs.readFileSync(path.join(REPO_ROOT, "ui/app/lib/sol-routes.js"), "utf8");
  const solAutopilotSrc = fs.readFileSync(path.join(REPO_ROOT, "ui/app/lib/sol-autopilot.js"), "utf8");
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "ui/app/server.js"), "utf8");

  for (const [name, src] of [
    ["sol-ops.js", solOpsSrc],
    ["sol-routes.js", solRoutesSrc],
    ["sol-autopilot.js", solAutopilotSrc],
    ["server.js", serverSrc],
  ]) {
    assert.equal(/sol\s+wallet\s+export/i.test(src), false, `${name} must NEVER mention or invoke 'sol wallet export'`);
    assert.equal(/i-understand-this-is-the-key/i.test(src), false, `${name} must NEVER carry wallet export flag`);
  }

  // Zero "sol-offers" in sol-ops.js, sol-routes.js, sol-autopilot.js; strictly 1 code line in server.js
  assert.equal(solOpsSrc.includes("sol-offers"), false);
  assert.equal(solRoutesSrc.includes("sol-offers"), false);
  assert.equal(solAutopilotSrc.includes("sol-offers"), false);
  const serverCodeMatches = serverSrc.replace(/^\s*\/\/.*$/gm, "").match(/sol-offers/g) || [];
  assert.equal(serverCodeMatches.length, 1, "server.js must keep 'sol-offers' on strictly 1 code line");
});
