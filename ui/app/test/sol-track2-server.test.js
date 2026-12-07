"use strict";
/**
 * Track 2C Backend End-to-End Integration Tests (`ui/app/server.js` + `sol-routes.js` + `sol-ops.js` + `sol-autopilot.js` + `sol-backup.js`).
 *
 * Covers:
 *  - POST /api/sol/swaps/deposit-plan (program mode & standalone read-only mode)
 *  - GET  /api/sol/swaps/:id/autopilot
 *  - POST /api/sol/swaps/autopilot/arm (with statements, typed_amount, auto_sweep, sweep_to, RPC hints)
 *  - POST /api/sol/swaps/autopilot/clear-needs-you
 *  - POST /api/sol/swaps/autopilot/disarm
 *  - POST /api/sol/swaps/backup (real AES-256-GCM `.no1dbackup` seal + save, zero path/secret leakage)
 *  - POST /api/sol/offer/backup (real AES-256-GCM `.no1dbackup` seal + save, zero path/secret leakage)
 *  - Unified POST /api/backup/restore:
 *      * Restores `no1d-sol-swap-backup` into fresh `solDir` (byte-for-byte match, zeroes buffers, 409 `already_exists` on retry)
 *      * Restores `no1d-sol-offer-backup` into fresh offers dir (byte-for-byte match, 409 `already_exists` on retry)
 *      * Preserves standard ETH `no1d-swap-backup` restore cleanly (calls `openBackupFile` only ONCE)
 *  - Read-only guards across standalone (`!allowActions`) & program mode (`sol.readOnly: true`)
 *  - Secret-key rejection, recursive prototype-pollution rejection, unknown-field rejection, SOL_BODY_MAX (413)
 *  - Zero dangling timers on close (`startProgramServer().stop()` & standalone `createServer().close()`)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const serverMod = require("../server");
const solOps = require("../lib/sol-ops");
const solInv = require("../lib/sol-invitation");
const solBackup = require("../lib/sol-backup");
const { makeEnv } = require("./program-harness");
const { ALICE_NOID, BOB_NOID, noidAddress, makeSettings } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));
const backupfile = require(path.join(REPO, "desktop", "lib", "backupfile.js"));
const sealed = require(path.join(REPO, "desktop", "lib", "sealed.js"));
const derive = require(path.join(REPO, "desktop", "lib", "derive.js"));

const PROGRAM_MAINNET = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
const ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x31)).publicKey32);
const BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x41)).publicKey32);
const SWEEP_TO = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x77)).publicKey32);
const CONTRACT_ROOT = noidAddress(0xd5);
const HASHLOCK_HEX = "22".repeat(32);
const PASS = "track2-e2e-passphrase-0001";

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

function makeSolSwapJson({ role = "bob", profile = "sol-devnet", asset = "sol", phase = "noid_funded", programId } = {}) {
  const mint =
    asset === "sol"
      ? solInv.NATIVE_SOL_MINT_B58
      : solInv.SOL_ASSET_SPECS[profile === "sol-mainnet" ? "mainnet" : "devnet"][asset.toUpperCase()].mint;
  return {
    version: 1,
    chain: "solana",
    role,
    phase,
    created_at: 1735000000,
    noid_funded_final: phase === "noid_funded",
    public: {
      contract_version: 2,
      contract_root: CONTRACT_ROOT,
      claim_authority: ALICE_NOID,
      hashlock: "0x" + HASHLOCK_HEX,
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
        mint,
        program_id: programId || (profile === "sol-mainnet" ? PROGRAM_MAINNET : solOps.DEVNET_SUGGESTED_PROGRAM_ID),
        amount_units: asset === "sol" ? "100000000" : "25000000",
        alice_receiver: ALICE_SOL,
        bob_sender: BOB_SOL,
        timelock: 1735086400,
      },
    },
    sealed_secret: { alg: "argon2id", ct: "TRACK2_SUPER_SECRET_CT" },
    sol_key: {
      pubkey: role === "alice" ? ALICE_SOL : BOB_SOL,
      sealed: { alg: "argon2id", ct: "TRACK2_SOLKEY_SECRET_CT" },
    },
  };
}

/** Real AES-256-GCM `.no1dbackup` seal/inspect/open wiring attached onto a test `env.program`. */
function attachRealBackupCrypto(program, { installSecret, backupDir }) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stats = { openCalls: 0, savedFiles: [], chosenFile: null, lastOpenedParsed: null };

  program.vaultReady = () => program.vault.ready();
  program.sealBackup = (runId, payloadObj) => {
    const plain = backupfile.buildPlain(payloadObj);
    let envText;
    try {
      const key = derive.backupKey(installSecret, runId);
      try {
        envText = sealed.sealToText({ key, label: "swap-backup", runId, fileName: "swap-backup", plain });
      } finally {
        key.fill(0);
      }
    } finally {
      plain.fill(0);
    }
    return Buffer.from(backupfile.formatOuter({ runId, sealedEnvelope: envText }), "utf8");
  };
  program.saveBackup = async (runId, bytes) => {
    const target = path.join(backupDir, backupfile.defaultBackupName(runId));
    fs.writeFileSync(target, bytes, { mode: 0o600 });
    stats.savedFiles.push(target);
    return { status: "saved", target };
  };
  program.chooseBackupFile = async () => stats.chosenFile;
  program.inspectBackupFile = (filePath) => backupfile.parseOuter(fs.readFileSync(filePath));
  program.openBackupFile = async (filePath, opts = {}) => {
    stats.openCalls++;
    const outer = program.inspectBackupFile(filePath);
    const key = derive.backupKey(installSecret, outer.runId);
    let plain;
    try {
      plain = sealed.open({
        key,
        label: "swap-backup",
        runId: outer.runId,
        fileName: "swap-backup",
        envelope: outer.sealedText,
      });
    } finally {
      key.fill(0);
    }
    let parsed;
    try {
      parsed = backupfile.parsePlain(plain, { expectedRunId: outer.runId, currentVersion: "0.5.0" });
      if (opts && typeof opts.validateParsed === "function") {
        await opts.validateParsed(parsed);
      }
    } finally {
      plain.fill(0);
    }
    stats.lastOpenedParsed = parsed;
    return { ok: true, runId: outer.runId, parsed, payload: parsed, adopted: false, pendingAdopt: null };
  };
  return stats;
}

function makeMockSolExec({ failPlan = false } = {}) {
  const execCalls = [];
  const execFile = (bin, args, _opts, cb) => {
    execCalls.push({ bin, args: [...args] });
    if (args.includes("deposit-plan")) {
      if (failPlan) {
        const e = new Error("exit 1");
        e.code = 1;
        return cb(e, "", "RPC error https://rpc.example/v2/SECRET_API_KEY?api-key=LEAK");
      }
      return cb(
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
          deposit_address: BOB_SOL,
          sol_required_lamports: "103390880",
          sol_required: "0.103390880",
          sol_balance_lamports: "200000000",
          sol_balance: "0.200000000",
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
    }
    if (args.includes("keygen")) {
      return cb(null, JSON.stringify({ address: BOB_SOL, seedHex: "11".repeat(32) }) + "\n", "");
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "OFFER_KEY_CT_SECRET" } }) + "\n", { flag: "wx", mode: 0o600 });
      return cb(null, JSON.stringify({ pubkey: BOB_SOL }) + "\n", "");
    }
    cb(new Error(`Unexpected execFile: ${args.join(" ")}`));
  };
  const spawn = (_bin, args) => {
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "OFFER_KEY_CT_SECRET" } }) + "\n", { flag: "wx", mode: 0o600 });
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ pubkey: BOB_SOL }) + "\n" });
    }
    return makeFakeSpawnChild({ code: 1, stderr: `Unexpected spawn: ${args.join(" ")}` });
  };
  return {
    execCalls,
    solOpts: {
      execFile,
      spawn,
      getPassphrase: async () => PASS,
      fastKdf: true,
      swapCliPath: "/fake/swap-cli",
      liveJsPath: path.join(REPO, "sol", "scripts", "live.js"),
    },
  };
}

async function reqStandalone(server, method, pathname, { body, rawBody, headers = {}, token = server.runToken } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = pathname;
  req.socket = { localPort: 41998 };
  const host = "127.0.0.1:41998";
  req.headers = {
    host,
    "sec-fetch-site": "same-origin",
    ...(token ? { "x-swap-token": token } : {}),
    ...(method === "POST" ? { origin: `http://${host}`, "content-type": "application/json" } : {}),
    ...headers,
  };
  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const chunks = [];
    const resHeaders = {};
    const res = {
      writeHead(code, hdrs) {
        statusCode = code;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        resolve({ status: statusCode, headers: resHeaders, text, body: parsed });
      },
    };
    server.requestHandler(req, res).catch(reject);
    const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : "";
    if (payload) req.write(payload);
    req.end();
  });
}

test("program mode E2E: deposit-plan, autopilot lifecycle (status/arm/clear-needs-you/disarm), and security guards", async () => {
  const env = makeEnv();
  const mock = makeMockSolExec();
  try {
    const solDir = path.join(env.dataDir, "sol");
    fs.mkdirSync(solDir, { recursive: true });
    fs.writeFileSync(path.join(solDir, "bob-dev.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })), "utf8");

    const { api } = await env.start({ sol: mock.solOpts });

    // 1. POST /api/sol/swaps/deposit-plan
    const dp = await api("POST", "/api/sol/swaps/deposit-plan", {
      id: "bob-dev",
      sol_rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
      priority_fee: "2000",
      max_priority_fee: "25000",
    });
    assert.equal(dp.status, 200, JSON.stringify(dp.body));
    assert.equal(dp.body.ok, true);
    assert.equal(dp.body.plan.ready, true);
    assert.equal(dp.body.plan.sol_required_sol, "0.10339088");
    assert.equal(dp.body.plan.sol_balance_sol, "0.2");
    assert.equal(dp.body.plan.deposit_address, BOB_SOL);

    // 2. GET /api/sol/swaps/:id/autopilot (initially disarmed)
    const ap0 = await api("GET", "/api/sol/swaps/bob-dev/autopilot");
    assert.equal(ap0.status, 200, JSON.stringify(ap0.body));
    assert.equal(ap0.body.ok, true);
    assert.equal(ap0.body.autopilot.armed, false);
    assert.equal(ap0.body.autopilot.expected_typed, "0.1 SOL");

    // 3. POST /api/sol/swaps/autopilot/arm with statements + typed_amount + auto_sweep + sweep_to + RPC hints
    const armed = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "bob-dev",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      auto_sweep: true,
      sweep_to: SWEEP_TO,
      sol_rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));
    assert.equal(armed.body.ok, true);
    assert.equal(armed.body.autopilot.armed, true);
    assert.equal(armed.body.autopilot.valid, true);
    assert.equal(armed.body.autopilot.auto_sweep, true);
    assert.equal(armed.body.autopilot.sweep_to, SWEEP_TO);

    // 4. Simulate latched needs_you -> clear-needs-you clears it cleanly
    const apFile = path.join(solDir, "bob-dev.sol.autopilot.json");
    const rec = JSON.parse(fs.readFileSync(apFile, "utf8"));
    rec.needs_you = true;
    rec.needs_you_reason = "Manual verify needed";
    fs.writeFileSync(apFile, JSON.stringify(rec, null, 2) + "\n", "utf8");

    const latched = await api("GET", "/api/sol/swaps/bob-dev/autopilot");
    assert.equal(latched.body.autopilot.needs_you, true);

    const cleared = await api("POST", "/api/sol/swaps/autopilot/clear-needs-you", { id: "bob-dev" });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.ok, true);
    assert.equal(cleared.body.autopilot.needs_you, false);
    assert.equal(cleared.body.autopilot.needs_you_reason, null);

    // 5. POST /api/sol/swaps/autopilot/disarm
    const disarmed = await api("POST", "/api/sol/swaps/autopilot/disarm", { id: "bob-dev" });
    assert.equal(disarmed.status, 200, JSON.stringify(disarmed.body));
    assert.equal(disarmed.body.ok, true);
    assert.equal(disarmed.body.autopilot.armed, false);

    // 6. Security: secret keys, prototype pollution, unknown fields, and SOL_BODY_MAX (413)
    for (const ep of [
      "/api/sol/swaps/deposit-plan",
      "/api/sol/swaps/autopilot/arm",
      "/api/sol/swaps/autopilot/disarm",
      "/api/sol/swaps/autopilot/clear-needs-you",
      "/api/sol/swaps/backup",
    ]) {
      assert.equal((await api("POST", ep, { id: "bob-dev", passphrase: "leak" })).status, 400, `${ep} rejects secret`);
      assert.equal((await api("POST", ep, { id: "bob-dev", unknown_field: 1 })).status, 400, `${ep} rejects unknown`);
      assert.equal(
        (await api("POST", ep, '{"id":"bob-dev","__proto__":{"pwn":true}}')).status,
        400,
        `${ep} rejects __proto__`
      );
      assert.equal(
        (await api("POST", ep, { id: "a".repeat(5000) })).status,
        413,
        `${ep} enforces SOL_BODY_MAX`
      );
    }
  } finally {
    await env.cleanup();
  }
});

test("program mode E2E: Solana swap & offer .no1dbackup save + unified /api/backup/restore (swap, offer, and ETH) with fail-closed 409 already_exists", async () => {
  const installSecret = crypto.randomBytes(32);
  const extBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-track2-bk-"));
  const envSrc = makeEnv();
  const envDst = makeEnv();
  const mockSrc = makeMockSolExec();
  const mockDst = makeMockSolExec();
  try {
    const srcBk = attachRealBackupCrypto(envSrc.program, { installSecret, backupDir: extBackupDir });
    const dstBk = attachRealBackupCrypto(envDst.program, { installSecret, backupDir: extBackupDir });

    // Create source Solana swap + bundle + autopilot file
    const srcSolDir = path.join(envSrc.dataDir, "sol");
    fs.mkdirSync(srcSolDir, { recursive: true });
    const origSwapText = JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "usdc", phase: "noid_funded" }), null, 2) + "\n";
    const origBundleText = JSON.stringify({ version: 1, opening_hex: "ab".repeat(32) }) + "\n";
    fs.writeFileSync(path.join(srcSolDir, "alice-bk.sol.json"), origSwapText, "utf8");
    fs.writeFileSync(path.join(srcSolDir, "alice-bk.bundle.json"), origBundleText, "utf8");

    const pub = async () => ({ accepted: 3, total: 3 });
    const { api: srcApi } = await envSrc.start({ offerPublisher: pub, sol: mockSrc.solOpts });
    const { api: dstApi } = await envDst.start({
      offerPublisher: pub,
      sol: mockDst.solOpts,
      homeDir: path.join(envDst.root, "home"),
      verifySwap: async () => ({ ok: true }),
      readChainTick: async () => ({ ok: true, noid_tip: 1000, eth_block: 500 }),
    });

    // ---- 1. Solana SWAP backup save -> unified restore -> 409 on retry ----
    const saveSwap = await srcApi("POST", "/api/sol/swaps/backup", { id: "alice-bk" });
    assert.equal(saveSwap.status, 200, JSON.stringify(saveSwap.body));
    assert.deepEqual(saveSwap.body, { ok: true, status: "saved" });
    assert.ok(!saveSwap.text.includes(extBackupDir), "backup response must never leak local target path");
    assert.ok(!saveSwap.text.includes("TRACK2_SUPER_SECRET_CT"), "backup response must never leak secret ct");

    const swapBackupFile = srcBk.savedFiles[0];
    assert.ok(fs.existsSync(swapBackupFile));
    dstBk.chosenFile = swapBackupFile;

    const restSwap = await dstApi("POST", "/api/backup/restore", {});
    assert.equal(restSwap.status, 200, JSON.stringify(restSwap.body));
    assert.equal(restSwap.body.ok, true);
    assert.equal(restSwap.body.kind, solBackup.SOL_SWAP_KIND);
    assert.equal(restSwap.body.swap_name, "alice-bk");
    assert.equal(restSwap.body.offer_id, null);
    assert.equal(restSwap.body.restored, true);

    const dstSolDir = path.join(envDst.dataDir, "sol");
    assert.equal(fs.readFileSync(path.join(dstSolDir, "alice-bk.sol.json"), "utf8"), origSwapText);
    assert.equal(fs.readFileSync(path.join(dstSolDir, "alice-bk.bundle.json"), "utf8"), origBundleText);
    // Verify parsed buffers were zeroed in finally!
    assert.ok(dstBk.lastOpenedParsed.files.every((f) => f.bytes.every((b) => b === 0)), "decrypted backup buffers must be zeroed");

    // Second restore of same swap MUST fail closed with 409 already_exists!
    const restSwapDup = await dstApi("POST", "/api/backup/restore", {});
    assert.equal(restSwapDup.status, 409, JSON.stringify(restSwapDup.body));
    assert.equal(restSwapDup.body.code, "already_exists");

    // ---- 2. Solana OFFER backup save -> unified restore -> 409 on retry ----
    const prep = await srcApi("POST", "/api/sol/offer/prepare", {
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_noid: BOB_NOID,
    });
    assert.equal(prep.status, 200, JSON.stringify(prep.body));
    const offerId = prep.body.offer.offer;
    const swapName = prep.body.offer.swap_name;

    const saveOffer = await srcApi("POST", "/api/sol/offer/backup", { offer: offerId });
    assert.equal(saveOffer.status, 200, JSON.stringify(saveOffer.body));
    assert.deepEqual(saveOffer.body, { ok: true, status: "saved" });
    assert.ok(!saveOffer.text.includes(extBackupDir), "offer backup must never leak target path");
    assert.ok(!saveOffer.text.includes("OFFER_KEY_CT_SECRET"), "offer backup must never leak sealed key bytes");

    const offerBackupFile = srcBk.savedFiles[1];
    dstBk.chosenFile = offerBackupFile;

    const restOffer = await dstApi("POST", "/api/backup/restore", {});
    assert.equal(restOffer.status, 200, JSON.stringify(restOffer.body));
    assert.equal(restOffer.body.ok, true);
    assert.equal(restOffer.body.kind, solBackup.SOL_OFFER_KIND);
    assert.equal(restOffer.body.offer_id, offerId);
    assert.equal(restOffer.body.swap_name, swapName);
    assert.equal(restOffer.body.restored, true);

    // Restored offer now appears on destination GET /api/sol/offers!
    const dstOffersList = await dstApi("GET", "/api/sol/offers");
    assert.equal(dstOffersList.status, 200);
    assert.equal(dstOffersList.body.offers.length, 1);
    assert.equal(dstOffersList.body.offers[0].offer, offerId);
    assert.equal(dstOffersList.body.offers[0].key_ready, true);

    // Second restore of same offer MUST fail closed with 409 already_exists!
    const restOfferDup = await dstApi("POST", "/api/backup/restore", {});
    assert.equal(restOfferDup.status, 409, JSON.stringify(restOfferDup.body));
    assert.equal(restOfferDup.body.code, "already_exists");

    // ---- 3. Standard ETH `.no1dbackup` still restores cleanly via unified /api/backup/restore with ONE openBackupFile call ----
    const ethRunId = "0123456789abcdef0123456789abcdef";
    const ethSettings = makeSettings({
      role: "alice",
      run_id: ethRunId,
      profile: "sepolia",
      chain_id: 11155111,
      alice_noid: null,
      alice_eth: null,
    });
    const runBuf = Buffer.from(JSON.stringify(ethSettings, null, 2) + "\n", "utf8");
    const swapBuf = Buffer.from(
      JSON.stringify({
        role: "alice",
        phase: { phase: "created" },
        public: { hashlock: "0x" + HASHLOCK_HEX, params: { profile: "sepolia", eth: { chain_id: 11155111 } } },
        history: [],
      }) + "\n",
      "utf8"
    );
    const ethBytes = envSrc.program.sealBackup(ethRunId, {
      madeBy: "0.5.0",
      madeAt: "2026-12-06T12:00:00.000Z",
      seq: 1,
      runId: ethRunId,
      role: "alice",
      profile: "sepolia",
      chainId: 11155111,
      phase: "created",
      safetyDigest: "c".repeat(64),
      registry: { hashlock: HASHLOCK_HEX, role: "alice" },
      files: [
        { path: "run.json", bytes: runBuf },
        { path: "alice.swap.json", bytes: swapBuf },
      ],
      home: [],
    });
    const ethBackupFile = path.join(extBackupDir, "eth-swap.no1dbackup");
    fs.writeFileSync(ethBackupFile, ethBytes);

    const openCallsBeforeEth = dstBk.openCalls;
    dstBk.chosenFile = ethBackupFile;
    const restEth = await dstApi("POST", "/api/backup/restore", {});
    assert.equal(restEth.status, 200, JSON.stringify(restEth.body));
    assert.equal(restEth.body.ok, true);
    assert.equal(restEth.body.swap, ethRunId);
    assert.equal(dstBk.openCalls - openCallsBeforeEth, 1, "ETH backup must open only ONCE (single recovery prompt)");
    assert.ok(fs.existsSync(path.join(envDst.runsDir, ethRunId, "alice.swap.json")));
  } finally {
    fs.rmSync(extBackupDir, { recursive: true, force: true });
    await envSrc.cleanup();
    await envDst.cleanup();
  }
});

test("read-only guards & zero dangling timers across standalone createServer and startProgramServer", async (t) => {
  const solDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-track2-ro-"));
  const cfgPath = path.join(solDir, "swaps.json");
  t.after(() => fs.rmSync(solDir, { recursive: true, force: true }));
  fs.writeFileSync(cfgPath, JSON.stringify({ swaps: [] }), "utf8");
  fs.writeFileSync(path.join(solDir, "bob-ro.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet" })), "utf8");

  const mock = makeMockSolExec();

  // 1. Standalone server WITHOUT allowActions (read-only)
  const roSrv = serverMod.createServer({
    config: cfgPath,
    host: "127.0.0.1",
    allowActions: false,
    solDir,
    sol: mock.solOpts,
  });
  t.after(() => roSrv.close());

  assert.equal(roSrv.solAutopilot.isRunning(), false, "read-only standalone server must not auto-start autopilot timer");

  // deposit-plan IS read-only -> 200
  const roDp = await reqStandalone(roSrv, "POST", "/api/sol/swaps/deposit-plan", {
    body: { id: "bob-ro", sol_rpc: "https://api.devnet.solana.com", allow_single_rpc: true },
  });
  assert.equal(roDp.status, 200, JSON.stringify(roDp.body));
  assert.equal(roDp.body.ok, true);

  // Mutating routes MUST be refused with 403 in read-only standalone mode!
  for (const [ep, payload] of [
    ["/api/sol/swaps/autopilot/arm", { id: "bob-ro", statements: ["stay_on", "no_manual_steps"], typed_amount: "0.1 SOL" }],
    ["/api/sol/swaps/autopilot/disarm", { id: "bob-ro" }],
    ["/api/sol/swaps/autopilot/clear-needs-you", { id: "bob-ro" }],
    ["/api/sol/swaps/backup", { id: "bob-ro" }],
  ]) {
    const r = await reqStandalone(roSrv, "POST", ep, { body: payload });
    assert.equal(r.status, 403, `standalone read-only must refuse ${ep} with 403`);
  }

  // 2. Standalone server WITH allowActions + solDir starts solAutopilot and stops cleanly on close()
  const rwSrv = serverMod.createServer({
    config: cfgPath,
    host: "127.0.0.1",
    allowActions: true,
    solDir,
    sol: { ...mock.solOpts, solAutopilotIntervalMs: 60_000 },
  });
  assert.equal(rwSrv.solAutopilot.isRunning(), true, "actions standalone server starts solAutopilot");
  rwSrv.close();
  assert.equal(rwSrv.solAutopilot.isRunning(), false, "server.close() stops solAutopilot with zero dangling timers");

  // 3. Program mode read-only guard + timer stop lifecycle
  const env = makeEnv();
  try {
    const pSolDir = path.join(env.dataDir, "sol");
    fs.mkdirSync(pSolDir, { recursive: true });
    fs.writeFileSync(path.join(pSolDir, "bob-ro.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet" })), "utf8");

    const started = await env.start({
      sol: { ...mock.solOpts, readOnly: true },
      solAutopilotAutoStart: true,
      solAutopilotIntervalMs: 60_000,
    });
    assert.equal(started.srv.solAutopilot.isRunning(), true, "program mode started solAutopilot");

    // deposit-plan works in program read-only mode
    const pDp = await started.api("POST", "/api/sol/swaps/deposit-plan", {
      id: "bob-ro",
      sol_rpc: "https://api.devnet.solana.com",
      allow_single_rpc: true,
    });
    assert.equal(pDp.status, 200, JSON.stringify(pDp.body));

    // Mutating Solana routes refused with 403 when sol.readOnly === true
    for (const [ep, payload] of [
      ["/api/sol/swaps/autopilot/arm", { id: "bob-ro", statements: ["stay_on", "no_manual_steps"], typed_amount: "0.1 SOL" }],
      ["/api/sol/swaps/autopilot/disarm", { id: "bob-ro" }],
      ["/api/sol/swaps/autopilot/clear-needs-you", { id: "bob-ro" }],
      ["/api/sol/swaps/backup", { id: "bob-ro" }],
    ]) {
      const r = await started.api("POST", ep, payload);
      assert.equal(r.status, 403, `program read-only must refuse ${ep} with 403`);
    }

    await started.srv.stop();
    assert.equal(started.srv.solAutopilot.isRunning(), false, "program stop() stops solAutopilot with zero dangling timers");
  } finally {
    await env.cleanup();
  }
});

test("audit C-2, H-2, L-2: cross-machine pendingAdopt Solana swap & offer restore writes sol/vault-check.json, returns swap:'sol:<name>', and rolls back on commit failure", async () => {
  const secretSrc = crypto.randomBytes(32);
  const checkSrc = derive.keyCheck(secretSrc);
  const extBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-track2-c2-"));
  const envSrc = makeEnv();
  const mockSrc = makeMockSolExec();
  const pub = async () => ({ accepted: 3, total: 3 });

  /** Attach cross-machine openBackupFile returning a strict vault.js-compatible pendingAdopt (throws on keyCheck() after commit()). */
  function attachPendingAdoptOpen(envDst, { failCommit = false } = {}) {
    const stats = { openCalls: 0, commitCalls: 0, discardCalls: 0, chosenFile: null };
    envDst.program.chooseBackupFile = async () => stats.chosenFile;
    envDst.program.inspectBackupFile = (filePath) => backupfile.parseOuter(fs.readFileSync(filePath));
    envDst.program.openBackupFile = async (filePath, opts = {}) => {
      stats.openCalls++;
      const outer = envDst.program.inspectBackupFile(filePath);
      const key = derive.backupKey(secretSrc, outer.runId);
      let plain;
      try {
        plain = sealed.open({
          key,
          label: "swap-backup",
          runId: outer.runId,
          fileName: "swap-backup",
          envelope: outer.sealedText,
        });
      } finally {
        key.fill(0);
      }
      let parsed;
      try {
        parsed = backupfile.parsePlain(plain, { expectedRunId: outer.runId, currentVersion: "0.5.0" });
        if (opts && typeof opts.validateParsed === "function") {
          await opts.validateParsed(parsed);
        }
      } finally {
        plain.fill(0);
      }
      let state = "pending";
      const pendingAdopt = {
        keyCheck() {
          if (state !== "pending") throw new Error("pending adoption is no longer active");
          return checkSrc;
        },
        async commit() {
          stats.commitCalls++;
          if (state !== "pending") throw new Error("pending adoption is no longer active");
          state = "committed";
          if (failCommit) {
            throw Object.assign(new Error("the secret could not be stored"), { code: "store-failed" });
          }
          envDst.vaultState.check = checkSrc;
        },
        discard() {
          stats.discardCalls++;
          if (state === "pending") state = "discarded";
        },
      };
      return { ok: true, runId: outer.runId, parsed, payload: parsed, adopted: false, pendingAdopt };
    };
    return stats;
  }

  try {
    const srcBk = attachRealBackupCrypto(envSrc.program, { installSecret: secretSrc, backupDir: extBackupDir });
    const srcSolDir = path.join(envSrc.dataDir, "sol");
    fs.mkdirSync(srcSolDir, { recursive: true });
    const origSwapText = JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" }), null, 2) + "\n";
    fs.writeFileSync(path.join(srcSolDir, "cross-bob.sol.json"), origSwapText, "utf8");

    const { api: srcApi } = await envSrc.start({ offerPublisher: pub, sol: mockSrc.solOpts });
    assert.equal((await srcApi("POST", "/api/sol/swaps/backup", { id: "cross-bob" })).status, 200);
    const swapBackupFile = srcBk.savedFiles[0];

    const prep = await srcApi("POST", "/api/sol/offer/prepare", {
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_noid: BOB_NOID,
    });
    assert.equal(prep.status, 200);
    const offerId = prep.body.offer.offer;
    assert.equal((await srcApi("POST", "/api/sol/offer/backup", { offer: offerId })).status, 200);
    const offerBackupFile = srcBk.savedFiles[1];

    // 1. Cross-machine SWAP restore succeeds without throwing "pending adoption is no longer active", writes sol/vault-check.json, and returns swap: "sol:cross-bob"
    const envDstSwap = makeEnv();
    try {
      const dstStats = attachPendingAdoptOpen(envDstSwap);
      const { api: dstApi } = await envDstSwap.start({ offerPublisher: pub, sol: makeMockSolExec().solOpts });
      dstStats.chosenFile = swapBackupFile;
      const r = await dstApi("POST", "/api/backup/restore", {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.ok, true);
      assert.equal(r.body.adopted, true);
      assert.equal(r.body.swap, "sol:cross-bob");
      assert.equal(r.body.swap_name, "cross-bob");
      assert.equal(r.body.restored, true);
      assert.equal(dstStats.commitCalls, 1);
      const vcPath = path.join(envDstSwap.dataDir, "sol", "vault-check.json");
      assert.equal(fs.existsSync(vcPath), true, "sol/vault-check.json must be written on swap restore");
      assert.deepEqual(JSON.parse(fs.readFileSync(vcPath, "utf8")), { v: 1, check: checkSrc });
    } finally {
      await envDstSwap.cleanup();
    }

    // 2. Cross-machine OFFER restore on a completely fresh machine (no sol/ dir yet) succeeds, creates sol/vault-check.json (H-2), and protects against mismatched vault-check!
    const envDstOffer = makeEnv();
    try {
      const dstStats = attachPendingAdoptOpen(envDstOffer);
      const { api: dstApi } = await envDstOffer.start({ offerPublisher: pub, sol: makeMockSolExec().solOpts });
      assert.equal(fs.existsSync(path.join(envDstOffer.dataDir, "sol")), false, "sol dir starts absent");
      dstStats.chosenFile = offerBackupFile;
      const r = await dstApi("POST", "/api/backup/restore", {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.ok, true);
      assert.equal(r.body.adopted, true);
      assert.equal(r.body.swap, null);
      assert.equal(r.body.offer_id, offerId);
      assert.equal(r.body.restored, true);
      const vcPath = path.join(envDstOffer.dataDir, "sol", "vault-check.json");
      assert.equal(fs.existsSync(vcPath), true, "H-2: sol/vault-check.json MUST be written for restored Solana offers too");
      assert.deepEqual(JSON.parse(fs.readFileSync(vcPath, "utf8")), { v: 1, check: checkSrc });

      // Tampering or mismatched vault-check on sol/vault-check.json MUST refuse subsequent restore with 409 vault_check_mismatch and NEVER overwrite!
      const foreignCheck = "fedcba9876543210";
      fs.writeFileSync(vcPath, JSON.stringify({ v: 1, check: foreignCheck }, null, 2) + "\n", "utf8");
      dstStats.chosenFile = swapBackupFile;
      const badVc = await dstApi("POST", "/api/backup/restore", {});
      assert.equal(badVc.status, 409, JSON.stringify(badVc.body));
      assert.equal(badVc.body.code, "vault_check_mismatch");
      assert.equal(JSON.parse(fs.readFileSync(vcPath, "utf8")).check, foreignCheck, "mismatched vault-check.json must never be overwritten");
      assert.equal(fs.existsSync(path.join(envDstOffer.dataDir, "sol", "cross-bob.sol.json")), false, "swap file must not be written on vault-check mismatch");
    } finally {
      await envDstOffer.cleanup();
    }

    // 3. Rollback when pendingAdopt.commit() fails: newly written swap & offer files must be unlinked (zero orphans left behind)!
    const envDstFail = makeEnv();
    try {
      const dstStats = attachPendingAdoptOpen(envDstFail, { failCommit: true });
      const { api: dstApi } = await envDstFail.start({ offerPublisher: pub, sol: makeMockSolExec().solOpts });

      dstStats.chosenFile = swapBackupFile;
      const failSwap = await dstApi("POST", "/api/backup/restore", {});
      assert.equal(failSwap.status, 422, JSON.stringify(failSwap.body));
      assert.equal(failSwap.body.code, "store-failed");
      assert.equal(fs.existsSync(path.join(envDstFail.dataDir, "sol", "cross-bob.sol.json")), false, "swap file must be rolled back on commit failure");
      assert.equal(fs.existsSync(path.join(envDstFail.dataDir, "sol", "vault-check.json")), false, "vault-check.json must not be written on commit failure");

      dstStats.chosenFile = offerBackupFile;
      const failOffer = await dstApi("POST", "/api/backup/restore", {});
      assert.equal(failOffer.status, 422, JSON.stringify(failOffer.body));
      assert.equal(failOffer.body.code, "store-failed");
      const offerDir = path.join(envDstFail.dataDir, "sol-offers", offerId);
      assert.equal(fs.existsSync(path.join(offerDir, "offer.json")), false, "offer.json must be rolled back on commit failure");
      assert.equal(fs.existsSync(path.join(offerDir, "sol-key.json")), false, "sol-key.json must be rolled back on commit failure");
      assert.equal(fs.existsSync(offerDir), false, "freshly created offer dir must be removed on commit failure");
    } finally {
      await envDstFail.cleanup();
    }
  } finally {
    fs.rmSync(extBackupDir, { recursive: true, force: true });
    await envSrc.cleanup();
  }
});

test("audit M-1: RPC hint normalization (arrays -> scalars), single-RPC devnet never injects Ankr fallback, stale rpc2 cleared, mainnet http://127.0.0.1 rejected on /arm", async () => {
  const env = makeEnv();
  const captured = { selftest: [], depositPlan: [], tick: [] };
  const solDir = path.join(env.dataDir, "sol");
  fs.mkdirSync(solDir, { recursive: true });

  const devSwapA = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" });
  const devSwapB = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" });
  const mainSwap = makeSolSwapJson({ role: "bob", profile: "sol-mainnet", asset: "sol", phase: "noid_funded" });
  fs.writeFileSync(path.join(solDir, "dev-single.sol.json"), JSON.stringify(devSwapA), "utf8");
  fs.writeFileSync(path.join(solDir, "dev-arr.sol.json"), JSON.stringify(devSwapB), "utf8");
  fs.writeFileSync(path.join(solDir, "main-http.sol.json"), JSON.stringify(mainSwap), "utf8");

  const baseSolOpts = makeMockSolExec().solOpts;
  const realOps = solOps.createSolOps({ ...baseSolOpts, solDir });
  const wrappedOps = {
    ...realOps,
    runSolSelftest: async (params) => {
      captured.selftest.push(params);
      return { ok: true, id: params.id, result: { passed: true } };
    },
    runSolTick: async (params) => {
      captured.tick.push(params);
      return { ok: true, id: params.id, swap: realOps.getSwap(params.id), result: { phase: "noid_funded" } };
    },
    runSolDepositPlan: async (params) => {
      captured.depositPlan.push(params);
      return {
        ok: true,
        plan: {
          ready: false,
          swap: { profile: "sol-devnet" },
          sol_required_lamports: "100000000",
          sol_balance_lamports: "0",
        },
      };
    },
  };

  try {
    const { srv, api } = await env.start({
      sol: { ...baseSolOpts, solOps: wrappedOps },
    });

    // 1. Mainnet /arm MUST reject http://127.0.0.1 Solana RPC (both scalar and array forms)
    const mainScalarHttp = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "main-http",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: "http://127.0.0.1:8899",
      sol_rpc_2: "https://api.mainnet-beta.solana.com",
    });
    assert.equal(mainScalarHttp.status, 400, JSON.stringify(mainScalarHttp.body));
    assert.match(mainScalarHttp.body.error, /https:\/\//i);

    const mainArrayHttp = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "main-http",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: ["https://api.mainnet-beta.solana.com", "http://127.0.0.1:8899"],
    });
    assert.equal(mainArrayHttp.status, 400, JSON.stringify(mainArrayHttp.body));
    assert.match(mainArrayHttp.body.error, /https:\/\//i);

    // 2. Single-RPC devnet /arm MUST NOT inject SOL_DEVNET_DEFAULT_RPCS[1] (Ankr) during autopilot stepSwap
    const armSingle = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "dev-single",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: "https://custom-devnet.example",
      noid_rpc: "http://127.0.0.1:9601",
      allow_single_rpc: true,
    });
    assert.equal(armSingle.status, 200, JSON.stringify(armSingle.body));

    await srv.solAutopilot.stepSwap("dev-single");
    assert.ok(captured.tick.length >= 1, "tick ran during stepSwap");
    const singleTick = captured.tick.at(-1);
    assert.equal(singleTick.solRpc, "https://custom-devnet.example");
    assert.equal(singleTick.solRpc2, null, "devnet single-RPC must NOT inject Ankr default fallback");
    assert.equal(singleTick.noidRpc, "http://127.0.0.1:9601");
    assert.equal(singleTick.noidRpc2, null);

    // 3. Array RPC normalization on /arm -> scalar rpc + rpc2 (selftest gets string, never array; validateRpcList never sees 3 URLs)
    const armArr = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "dev-arr",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
      sol_rpc: ["https://sol-one.example", "https://sol-two.example"],
      noid_rpc: ["http://127.0.0.1:9601", "http://127.0.0.1:9602"],
    });
    assert.equal(armArr.status, 200, JSON.stringify(armArr.body));

    await srv.solAutopilot.stepSwap("dev-arr");
    const arrTick = captured.tick.at(-1);
    assert.equal(arrTick.solRpc, "https://sol-one.example");
    assert.equal(arrTick.solRpc2, "https://sol-two.example");
    assert.equal(arrTick.noidRpc, "http://127.0.0.1:9601");
    assert.equal(arrTick.noidRpc2, "http://127.0.0.1:9602");
    assert.ok(captured.selftest.length >= 1, "selftest ran during stepSwap");
    assert.equal(typeof captured.selftest.at(-1).noidRpc, "string", "runSelftest must receive scalar string, never array");
    assert.equal(captured.selftest.at(-1).noidRpc, "http://127.0.0.1:9601");

    // 4. onSolRpcHint clears stale solRpc2 when a newer single-RPC hint arrives on the same profile
    fs.writeFileSync(path.join(solDir, "dev-prof.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })), "utf8");
    const armProf = await api("POST", "/api/sol/swaps/autopilot/arm", {
      id: "dev-prof",
      statements: ["stay_on", "no_manual_steps"],
      typed_amount: "0.1 SOL",
    });
    assert.equal(armProf.status, 200);

    // First hint with 2 Solana RPCs via /tick
    const t1 = await api("POST", "/api/sol/swaps/tick", {
      id: "dev-prof",
      write: false,
      sol_rpc: "https://old-one.example",
      sol_rpc_2: "https://stale-two.example",
      noid_rpc: "http://127.0.0.1:9601",
      noid_rpc_2: "http://127.0.0.1:9602",
    });
    assert.equal(t1.status, 200);

    // Newer single-RPC hint via /deposit-plan -> must clear stale solRpc2!
    const dp2 = await api("POST", "/api/sol/swaps/deposit-plan", {
      id: "dev-prof",
      sol_rpc: "https://fresh-single.example",
      allow_single_rpc: true,
    });
    assert.equal(dp2.status, 200);

    // Newer single-RPC noid hint via /tick -> must clear stale noidRpc2!
    const t2 = await api("POST", "/api/sol/swaps/tick", {
      id: "dev-prof",
      write: false,
      sol_rpc: "https://fresh-single.example",
      noid_rpc: "http://127.0.0.1:9603",
      allow_single_rpc: true,
    });
    assert.equal(t2.status, 200);

    await srv.solAutopilot.stepSwap("dev-prof");
    const profTick = captured.tick.at(-1);
    assert.equal(profTick.solRpc, "https://fresh-single.example");
    assert.equal(profTick.solRpc2, null, "stale solRpc2 must be cleared when newer hint omits solRpc2");
    assert.equal(profTick.noidRpc, "http://127.0.0.1:9603");
    assert.equal(profTick.noidRpc2, null, "stale noidRpc2 must be cleared when newer hint omits noidRpc2");
  } finally {
    await env.cleanup();
  }
});

test("audit M-3 & L-2: restore concurrency lock (409 restore_busy), ETH duplicate/invalid pre-validation before adoption prompt, and /api/sol/offer/backup folder guard", async () => {
  const installSecret = crypto.randomBytes(32);
  const extBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-track2-m3-"));
  const env = makeEnv();
  const mock = makeMockSolExec();
  const pub = async () => ({ accepted: 3, total: 3 });

  try {
    const bk = attachRealBackupCrypto(env.program, { installSecret, backupDir: extBackupDir });

    // Prepare a real ETH backup (valid) and a board ETH backup (must fail validateParsed BEFORE adoption!)
    const ethRunId = "fedcba9876543210fedcba9876543210";
    const boardRunId = "11112222333344445555666677778888";
    const mkEthBackup = (runId, extraRun = {}) => {
      const settings = {
        ...makeSettings({
          role: "alice",
          run_id: runId,
          profile: "sepolia",
          chain_id: 11155111,
          alice_noid: null,
          alice_eth: null,
        }),
        ...extraRun,
      };
      const runBuf = Buffer.from(JSON.stringify(settings, null, 2) + "\n", "utf8");
      const swapBuf = Buffer.from(
        JSON.stringify({
          role: "alice",
          phase: { phase: "created" },
          public: { hashlock: "0x" + HASHLOCK_HEX, params: { profile: "sepolia", eth: { chain_id: 11155111 } } },
          history: [],
        }) + "\n",
        "utf8"
      );
      const bytes = env.program.sealBackup(runId, {
        madeBy: "0.5.0",
        madeAt: "2026-12-06T12:00:00.000Z",
        seq: 1,
        runId,
        role: "alice",
        profile: "sepolia",
        chainId: 11155111,
        phase: "created",
        safetyDigest: "d".repeat(64),
        registry: { hashlock: HASHLOCK_HEX, role: "alice" },
        files: [
          { path: "run.json", bytes: runBuf },
          { path: "alice.swap.json", bytes: swapBuf },
        ],
        home: [],
      });
      const f = path.join(extBackupDir, `${runId}.no1dbackup`);
      fs.writeFileSync(f, bytes);
      return f;
    };

    const dupEthFile = mkEthBackup(ethRunId);
    const boardEthFile = mkEthBackup(boardRunId, { handover: "board" });

    // Pre-create runs/<ethRunId> on disk to simulate duplicate ETH swap
    fs.mkdirSync(path.join(env.runsDir, ethRunId), { recursive: true });

    // Wrap openBackupFile to track whether adoption prompt was reached (runs AFTER validateParsed!)
    let adoptPromptCalls = 0;
    const origOpen = env.program.openBackupFile;
    env.program.openBackupFile = async (filePath, opts = {}) => {
      const opened = await origOpen(filePath, opts);
      // Only reached if validateParsed did NOT throw!
      adoptPromptCalls++;
      return opened;
    };

    // Controllable chooseBackupFile gate for concurrency test
    let releaseChooser = null;
    env.program.chooseBackupFile = async () => {
      if (releaseChooser) {
        return await new Promise((resolve) => {
          releaseChooser.resolve = resolve;
        });
      }
      return bk.chosenFile;
    };

    const { api } = await env.start({
      offerPublisher: pub,
      sol: mock.solOpts,
      verifySwap: async () => ({ ok: true }),
      readChainTick: async () => ({ ok: true, noid_tip: 1000, eth_block: 500 }),
    });

    // 1. Overlapping POST /api/backup/restore -> 409 restore_busy
    releaseChooser = { resolve: null };
    const firstPromise = api("POST", "/api/backup/restore", {});
    // Let first request enter chooseBackupFile
    await new Promise((r) => setImmediate(r));
    const second = await api("POST", "/api/backup/restore", {});
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.ok, false);
    assert.equal(second.body.code, "restore_busy");

    // Release first chooser with null (cancelled) -> clears restoreInFlight cleanly
    releaseChooser.resolve(null);
    releaseChooser = null;
    const first = await firstPromise;
    assert.equal(first.status, 200);
    assert.equal(first.body.code, "cancelled");

    // 2. Duplicate ETH run rejected BEFORE openBackupFile (zero prompts!)
    bk.chosenFile = dupEthFile;
    const openBefore = bk.openCalls;
    const dupRes = await api("POST", "/api/backup/restore", {});
    assert.equal(dupRes.status, 409, JSON.stringify(dupRes.body));
    assert.equal(dupRes.body.code, "already_here");
    assert.equal(bk.openCalls, openBefore, "duplicate ETH run must be rejected BEFORE openBackupFile / recovery prompt");

    // 3. Invalid ETH board backup rejected inside validateParsed BEFORE adoption prompt!
    bk.chosenFile = boardEthFile;
    const adoptBefore = adoptPromptCalls;
    const boardRes = await api("POST", "/api/backup/restore", {});
    assert.equal(boardRes.status, 422, JSON.stringify(boardRes.body));
    assert.equal(boardRes.body.code, "unsupported");
    assert.equal(adoptPromptCalls, adoptBefore, "board ETH backup must fail validateParsed BEFORE adoption prompt");

    // 4. L-2: POST /api/sol/offer/backup enforces checkFolderGuard (refuses with 409 when folder guard fails)
    const prep = await api("POST", "/api/sol/offer/prepare", {
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_noid: BOB_NOID,
    });
    assert.equal(prep.status, 200);
    const offerId = prep.body.offer.offer;

    const savedBefore = bk.savedFiles.length;
    env.guard.ok = false;
    env.guard.why = "Offer folder permissions are unsafe.";
    const guardFail = await api("POST", "/api/sol/offer/backup", { offer: offerId });
    assert.equal(guardFail.status, 409, JSON.stringify(guardFail.body));
    assert.equal(guardFail.body.ok, false);
    assert.match(guardFail.body.error, /unsafe/i);
    assert.equal(bk.savedFiles.length, savedBefore, "offer backup must not seal/save when folder guard fails");
    env.guard.ok = true;
    env.guard.why = null;
  } finally {
    fs.rmSync(extBackupDir, { recursive: true, force: true });
    await env.cleanup();
  }
});
