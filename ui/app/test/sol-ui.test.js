"use strict";

/**
 * Comprehensive offline tests for Priority 1B:
 *  - CSP/XSS static compliance and secret-free input/label naming (`sol-panel.js`, `sol.css`, `index.html`)
 *  - Standalone `server.js` integration (`/api/sol/*`, static assets, loopback/CSRF/token guards, `SWAP_PASSPHRASE` env handling, `--sol-dir`)
 *  - Program Mode `startProgramServer` integration (`POST /api/invitation/parse` ETH vs Solana v3, vault passphrase derivation for non-hex IDs, locked vault handling, `maxBody === 16384`)
 *  - Frontend DOM integration via `program-page-dom.js` (`#sol-toggle`, `#pg-sol-toggle`, lazy boot invariant, Program Mode Solana v3 invite handoff, Mainnet fail-closed UI gating, USDT devnet disablement, USDC freeze banner, FundNoid copy instructions, dry-run & typed-confirm live-send gating)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const { createServer, parseArgs } = require("../server");
const solOps = require("../lib/sol-ops");
const solInv = require("../lib/sol-invitation");
const inv = require("../lib/invitation");
const secrets = require("../lib/secrets");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { makeEnv } = require("./program-harness");
const { makeSettings, BOB_ETH, BOB_NOID, ALICE_NOID, noidAddress } = require("./steps-fixtures/settings");

const APP = path.join(__dirname, "..");
const REPO = path.resolve(APP, "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));
const vaultMod = require(path.join(REPO, "desktop", "lib", "vault.js"));

const TEST_ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x11)).publicKey32);
const TEST_BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x22)).publicKey32);
const TEST_ALT_PROGRAM_ID = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x77)).publicKey32);
const TEST_REHEARSAL_PROGRAM_ID = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x88)).publicKey32);
const TEST_CONTRACT_ROOT = noidAddress(0xd5);
const PASSPHRASE = "sol-ui-server-passphrase-00";
const HEX64_A = "aa".repeat(32);

function makeTempDir(t, prefix = "noid-sol-ui-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeSpawnChild({ code = 0, stdout = "", stderr = "" }) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const chunks = [];
  child.stdin.on("data", (c) => chunks.push(c));
  queueMicrotask(() => {
    if (stdout) child.stdout.write(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "utf8"));
    if (stderr) child.stderr.write(Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr, "utf8"));
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

function makeSolSwapJson({
  role = "alice",
  profile = "sol-devnet",
  asset = "sol",
  phase = "created",
  timelock = Math.floor(Date.now() / 1000) + 1200,
  withSolKey = true,
  solKeyPubkey = TEST_ALICE_SOL,
  lastVerdict = undefined,
} = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const network = profile === "sol-mainnet" ? "mainnet" : profile === "sol-rehearsal" ? "localnet" : "devnet";
  const programId = profile === "sol-devnet" ? solOps.DEVNET_SUGGESTED_PROGRAM_ID : solBase58.encodePubkey(Buffer.alloc(32, 0x45));
  const mint = asset === "sol" ? solInv.NATIVE_SOL_MINT_B58 : solInv.SOL_ASSET_SPECS[network][asset.toUpperCase()].mint;
  const amountUnits = asset === "sol" ? "100000000" : "25000000";
  const obj = {
    version: 1,
    chain: "solana",
    role,
    phase,
    created_at: 1735000000,
    noid_funded_final: phase === "noid_funded",
    public: {
      contract_version: 2,
      h_create: 1000,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      amount_micronoid: "10000000",
      max_fee_micronoid: "1000",
      claim_authority: ALICE_NOID,
      hashlock: "0x" + HEX64_A,
      contract_root: TEST_CONTRACT_ROOT,
      lock_by_height: 1500,
      deadline_height: 2000,
      w_a_s: 120,
      sol: {
        profile,
        cluster: profile === "sol-mainnet" ? "mainnet-beta" : network,
        program_id: programId,
        asset: asset.toUpperCase(),
        mint,
        token_program: asset === "sol" ? "11111111111111111111111111111111" : "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        amount_units: amountUnits,
        alice_receiver: TEST_ALICE_SOL,
        bob_sender: TEST_BOB_SOL,
        timelock,
      },
    },
  };
  if (lastVerdict !== undefined) {
    obj.last_verdict = lastVerdict;
  } else if (role === "bob" && phase === "noid_funded") {
    obj.last_verdict = {
      action: "lock_sol",
      reason: null,
      blockers: [],
      noid_tip: 1200,
      sol_time: nowSec,
      checked_at: nowSec,
    };
  }
  if (role === "alice") obj.sealed_secret = { version: 1, ct: "SECRET_CT_MUST_NOT_LEAK" };
  if (withSolKey) obj.sol_key = { pubkey: solKeyPubkey, sealed: { ct: "KEY_CT_MUST_NOT_LEAK" } };
  return obj;
}

function makeMockCliDeps(swapDir, { passphraseLog = [], spawnLog = [] } = {}) {
  const execFileFn = (bin, args, opts, cb) => {
    const passVal = opts && opts.env ? opts.env.SWAP_PASSPHRASE : undefined;
    passphraseLog.push({ kind: "execFile", bin: path.basename(bin), hasPass: Boolean(passVal), passVal, args: [...args] });
    if (args[1] === "keygen") {
      cb(null, JSON.stringify({ address: TEST_ALICE_SOL, seedHex: "11".repeat(32) }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-alice") {
      const outPath = args[args.indexOf("--out") + 1];
      const bundlePath = args[args.indexOf("--bundle") + 1];
      const obj = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", withSolKey: true });
      fs.writeFileSync(outPath, JSON.stringify(obj, null, 2), "utf8");
      if (bundlePath) fs.writeFileSync(bundlePath, JSON.stringify({ h_create: 1000, hashlock: "0x" + HEX64_A }), "utf8");
      cb(null, JSON.stringify({ created: true, role: "alice" }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-bob") {
      const outPath = args[args.indexOf("--out") + 1];
      const obj = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", withSolKey: true, solKeyPubkey: TEST_BOB_SOL });
      fs.writeFileSync(outPath, JSON.stringify(obj, null, 2), "utf8");
      cb(null, JSON.stringify({ created: true, role: "bob" }), "");
      return;
    }
    if (args[1] === "check-program") {
      cb(null, JSON.stringify({ ok: true, executable: true, programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "selftest") {
      cb(null, JSON.stringify({ passed: true, auth_version: "R-v1" }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "tick") {
      cb(null, JSON.stringify({ phase: "noid_funded", warnings: [], blockers: [] }), "");
      return;
    }
    if (args[1] === "status") {
      cb(null, JSON.stringify({ escrowState: "locked", warnings: [] }), "");
      return;
    }
    cb(new Error(`Unexpected execFile call: ${bin} ${args.join(" ")}`));
  };

  const spawnFn = (bin, args, opts) => {
    const passVal = opts && opts.env ? opts.env.SWAP_PASSPHRASE : undefined;
    passphraseLog.push({ kind: "spawn", bin: path.basename(bin), hasPass: Boolean(passVal), passVal, args: [...args] });
    spawnLog.push([...args]);
    if (path.basename(bin) === "node" && args[1] === "keygen") {
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ address: TEST_ALICE_SOL, seedHex: "11".repeat(32) }) });
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, JSON.stringify({ pubkey: TEST_ALICE_SOL, sealed: { ct: "SEALED_KEY" } }), "utf8");
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ pubkey: TEST_ALICE_SOL }) });
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
      return makeFakeSpawnChild({ code: 0, stdout: "11".repeat(32) + "\n" });
    }
    if (args[0] === "sol" && args[1] === "secret") {
      return makeFakeSpawnChild({ code: 0, stdout: HEX64_A + "\n" });
    }
    return makeFakeSpawnChild({
      code: 0,
      stdout: JSON.stringify({ sent: args.includes("--send"), confirmed: args.includes("--send"), warnings: [] }),
    });
  };

  return {
    solDir: swapDir,
    execFile: execFileFn,
    spawn: spawnFn,
    fastKdf: true,
    swapCliPath: "/bin/echo",
    liveJsPath: "/bin/echo",
  };
}

async function dispatchNodeHandler(handler, method, pathname, { host = "127.0.0.1:8787", token, headers = {}, body, rawBody, omitOrigin = false } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = pathname;
  req.socket = { localPort: Number(String(host).split(":")[1] || 80) };
  req.headers = {
    host,
    "sec-fetch-site": "same-origin",
    ...(token ? { "x-swap-token": token } : {}),
    ...headers,
  };
  if (method === "POST" && !omitOrigin && !("origin" in req.headers)) {
    req.headers.origin = `http://${host}`;
    req.headers["content-type"] = "application/json";
  }

  return new Promise((resolve, reject) => {
    let status = 200;
    let resHeaders = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs) {
        status = code;
        resHeaders = Object.fromEntries(Object.entries(hdrs || {}).map(([k, v]) => [k.toLowerCase(), v]));
      },
      setHeader(k, v) {
        resHeaders[String(k).toLowerCase()] = v;
      },
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = raw;
        if ((resHeaders["content-type"] || "").includes("application/json")) {
          try {
            parsed = JSON.parse(raw || "null");
          } catch {
            parsed = raw;
          }
        }
        resolve({ status, headers: resHeaders, body: parsed, raw });
      },
    };
    const maybePromise = handler(req, res);
    if (maybePromise && typeof maybePromise.catch === "function") {
      maybePromise.catch(reject);
    }
    const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : "";
    if (payload) req.write(payload);
    req.end();
  });
}

function makeDevnetInviteCode(asset = "SOL") {
  const spec = {
    profile: "sol-devnet",
    asset,
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
    noid_amount: "10",
    sol_amount: asset === "USDC" ? "25" : "0.1",
  };
  return solOps.buildAndEncodeSolInvitation(spec);
}

// ------------------------------------------------------------------ 1. Static & CSP compliance

test("static: sol-panel.js, sol.css, and index.html pass strict CSP, XSS-sink, and no-secret-input-name checks", async () => {
  const stripComments = (raw) => raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");

  const solPanelSrc = stripComments(fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8"));
  assert.doesNotMatch(
    solPanelSrc,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i
  );
  assert.doesNotMatch(solPanelSrc, /fetch\(\s*["'`]https?:/i, "sol-panel.js must never fetch external URLs directly");

  const solCss = fs.readFileSync(path.join(APP, "sol.css"), "utf8");
  assert.doesNotMatch(solCss, /url\(\s*["']?https?:/i, "sol.css must not load external URLs");

  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/sol\.css">/);
  assert.match(html, /<button\s+id="sol-toggle"[^>]*>Solana<\/button>/);
  assert.match(html, /<div\s+id="sol-root"\s+class="sol-root"\s+hidden><\/div>/);
  assert.match(html, /<script\s+src="\/sol-panel\.js"><\/script>/);

  // Open Solana panel in offline DOM and scan all rendered inputs/labels against boot test security rules.
  const page = await loadPage({
    hash: "#token=ui-static-tok",
    fetch: F.router({
      "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
      "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
      "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
      "GET /api/sol/state": () => ({ status: 200, body: solOps.getCapabilities(null, {}) }),
    }),
  });
  await page.byId("sol-toggle").click();
  await page.flush();

  const solRoot = page.byId("sol-root");
  assert.equal(solRoot.hidden, false);
  const controls = solRoot.all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select");
  assert.ok(controls.length >= 16);
  for (const c of controls) {
    const sig = `${c.attrs.type || ""} ${c.attrs.id || ""} ${c.attrs.name || ""} ${c.attrs.placeholder || ""}`;
    assert.doesNotMatch(sig, /pass(word|phrase)?|secret|recovery|mnemonic|seed|private|invite|\bkey\b|token/i, sig);
    assert.notEqual(c.attrs.type, "password");
  }
  for (const lbl of solRoot.all((n) => n.tag === "label")) {
    assert.doesNotMatch(textOf(lbl), /passphrase|recovery code|private key|invite secret|master secret/i, textOf(lbl));
  }
});

// ------------------------------------------------------------------ 2. Standalone server.js integration

test("standalone server.js enforces read-only (M-2), demo/mock solDir isolation, serves assets, wires /api/sol/* with --allow-actions, and isolates SWAP_PASSPHRASE", async (t) => {
  const solDir = makeTempDir(t, "noid-sol-standalone-");
  const dummyRunDir = makeTempDir(t, "noid-sol-dummy-run-");
  const prevPass = process.env.SWAP_PASSPHRASE;
  const prevSolDir = process.env.NOID_SOL_DIR;
  t.after(() => {
    if (prevPass === undefined) delete process.env.SWAP_PASSPHRASE;
    else process.env.SWAP_PASSPHRASE = prevPass;
    if (prevSolDir === undefined) delete process.env.NOID_SOL_DIR;
    else process.env.NOID_SOL_DIR = prevSolDir;
  });

  delete process.env.SWAP_PASSPHRASE;
  delete process.env.NOID_SOL_DIR;
  assert.equal(parseArgs(["--sol-dir", solDir, "--wallet-path", "/tmp/w.json"]).solDir, solDir);
  assert.equal(parseArgs(["--sol-dir", solDir, "--wallet-path", "/tmp/w.json"]).walletPath, "/tmp/w.json");

  // M-2: In --demo or --mock mode without explicit --sol-dir / NOID_SOL_DIR, runDirs[0] MUST NOT auto-bind as solDir.
  for (const modeFlag of [{ demo: true }, { mock: true }]) {
    const demoSrv = createServer({
      ...parseArgs([]),
      ...modeFlag,
      runDirs: [dummyRunDir],
      host: "127.0.0.1",
    });
    t.after(() => demoSrv.close());
    const demoSt = await dispatchNodeHandler(demoSrv.listeners("request")[0], "GET", "/api/sol/state", { token: demoSrv.runToken });
    assert.equal(demoSt.status, 200);
    assert.equal(demoSt.body.solDirConfigured, false, "demo/mock mode must not auto-bind runDirs[0] as solDir");
  }

  // M-2: Read-only standalone server (allowActions: false) rejects all mutating/spending /api/sol/* routes with 403,
  // while permitting read-only parse/encode/tick(write:false)/action(send:false).
  fs.writeFileSync(path.join(solDir, "ro-bob.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  const roSrv = createServer({
    ...parseArgs([]),
    mock: true,
    host: "127.0.0.1",
    sol: makeMockCliDeps(solDir, {}),
  });
  t.after(() => roSrv.close());
  const roHandler = roSrv.listeners("request")[0];
  const roToken = roSrv.runToken;

  for (const [route, body] of [
    ["/api/sol/swaps/create", { id: "x", role: "alice", profile: "sol-devnet", asset: "sol" }],
    ["/api/sol/swaps/intent", { id: "ro-bob", op: "clear" }],
    ["/api/sol/swaps/selftest", { id: "ro-bob", callHeight: 1000 }],
    ["/api/sol/swaps/tick", { id: "ro-bob", write: true, noidRpc: "https://n.example", solRpc: "https://s.example", allowSingleRpc: true }],
    ["/api/sol/swaps/action", { id: "ro-bob", action: "lock", send: true, typedConfirm: "SEND LOCK 0.1 SOL ON DEVNET", rpc: "https://s.example", allowSingleRpc: true }],
    ["/api/sol/swaps/action", { id: "ro-bob", action: "claim_noid", send: true, typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET", noidRpc: "https://n.example", allowSingleRpc: true }],
  ]) {
    const blocked = await dispatchNodeHandler(roHandler, "POST", route, { token: roToken, body });
    assert.equal(blocked.status, 403, `read-only standalone server must return 403 for mutating ${route}`);
  }
  const roTickDry = await dispatchNodeHandler(roHandler, "POST", "/api/sol/swaps/tick", {
    token: roToken,
    body: { id: "ro-bob", write: false, noidRpc: "http://127.0.0.1:9601", solRpc: "https://s.example", allowSingleRpc: true },
  });
  assert.equal(roTickDry.status, 200, "read-only tick (write:false) stays allowed");
  process.env.SWAP_PASSPHRASE = PASSPHRASE;
  const roActDry = await dispatchNodeHandler(roHandler, "POST", "/api/sol/swaps/action", {
    token: roToken,
    body: { id: "ro-bob", action: "lock", send: false, rpc: "https://s.example", allowSingleRpc: true },
  });
  assert.equal(roActDry.status, 200, "dry-run action (send:false) stays allowed");
  delete process.env.SWAP_PASSPHRASE;

  // Full flow with allowActions: true (Solana-only standalone actions mode without WSL)
  const passphraseLog = [];
  const srv = createServer({
    ...parseArgs([]),
    host: "127.0.0.1",
    allowActions: true,
    sol: makeMockCliDeps(solDir, { passphraseLog }),
  });
  t.after(() => srv.close());
  const handler = srv.listeners("request")[0];
  const token = srv.runToken;

  // Static files
  for (const [route, file, typePrefix] of [
    ["/sol-panel.js", "sol-panel.js", "text/javascript"],
    ["/sol.css", "sol.css", "text/css"],
  ]) {
    const r = await dispatchNodeHandler(handler, "GET", route);
    assert.equal(r.status, 200);
    assert.match(r.headers["content-type"], new RegExp(typePrefix));
    assert.equal(r.raw, fs.readFileSync(path.join(APP, file), "utf8"));
  }

  // Host / Token / Origin / Prototype pollution enforcement
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/sol/state", { host: "evil.example:8787", token })).status, 403);
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/sol/state", { token: "wrong" })).status, 401);
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/sol/state", { token, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await dispatchNodeHandler(handler, "POST", "/api/sol/invitation/parse", { token, omitOrigin: true, body: { code: "x" } })).status, 403);
  for (const rawProto of [
    '{"__proto__":{"polluted":true},"code":"x"}',
    '{"constructor":{"prototype":{"polluted":true}},"code":"x"}',
    '{"prototype":{"polluted":true},"code":"x"}',
  ]) {
    const pr = await dispatchNodeHandler(handler, "POST", "/api/sol/invitation/parse", { token, rawBody: rawProto });
    assert.equal(pr.status, 400);
  }
  assert.equal(({}).polluted, undefined);

  // Without SWAP_PASSPHRASE: passphraseReady === false, read-only parse works, Alice create fails cleanly with 409 PASSPHRASE_UNAVAILABLE
  const stLocked = await dispatchNodeHandler(handler, "GET", "/api/sol/state", { token });
  assert.equal(stLocked.status, 200);
  assert.equal(stLocked.body.passphraseReady, false);
  assert.equal(stLocked.body.solDirConfigured, true);
  assert.equal(stLocked.body.programMode, false);

  const built = makeDevnetInviteCode("SOL");
  const parsed = await dispatchNodeHandler(handler, "POST", "/api/sol/invitation/parse", { token, body: { code: built.code } });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.fields.asset, "SOL");

  const lockedCreate = await dispatchNodeHandler(handler, "POST", "/api/sol/swaps/create", {
    token,
    body: {
      id: "alice-locked",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      bobSender: TEST_BOB_SOL,
      noidAmount: "10",
      solAmount: "0.1",
      hCreate: 1000,
      generateSolKey: true,
    },
  });
  assert.equal(lockedCreate.status, 409);
  assert.equal(lockedCreate.body.code, "PASSPHRASE_UNAVAILABLE");

  // With SWAP_PASSPHRASE set server-side: passphraseReady === true, create succeeds without ever leaking passphrase
  process.env.SWAP_PASSPHRASE = PASSPHRASE;
  const stReady = await dispatchNodeHandler(handler, "GET", "/api/sol/state", { token });
  assert.equal(stReady.status, 200);
  assert.equal(stReady.body.passphraseReady, true);
  assert.ok(!stReady.raw.includes(PASSPHRASE));

  // Refuses passphrase if supplied in HTTP JSON body
  const bodyPassRefused = await dispatchNodeHandler(handler, "POST", "/api/sol/swaps/create", {
    token,
    body: { id: "bad", passphrase: PASSPHRASE },
  });
  assert.equal(bodyPassRefused.status, 400);

  const created = await dispatchNodeHandler(handler, "POST", "/api/sol/swaps/create", {
    token,
    body: {
      id: "alice-standalone",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      bobSender: TEST_BOB_SOL,
      noidAmount: "10",
      solAmount: "0.1",
      hCreate: 1000,
      generateSolKey: true,
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.swap.id, "alice-standalone");
  assert.ok(!created.raw.includes(PASSPHRASE));
  assert.equal(secrets.hasSecretField(created.body), false);
  const liveJsSawPass = passphraseLog.filter((e) => e.bin === "node" && e.hasPass);
  assert.equal(liveJsSawPass.length, 0, "live.js must never receive SWAP_PASSPHRASE");
  const cliSawPass = passphraseLog.filter((e) => e.bin !== "node" && e.passVal === PASSPHRASE);
  assert.ok(cliSawPass.length >= 2, "swap-cli receives SWAP_PASSPHRASE from server process env");

  const detail = await dispatchNodeHandler(handler, "GET", "/api/sol/swaps/alice-standalone", { token });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.swap.id, "alice-standalone");
  assert.equal(detail.body.fundNoid.amountMicronoid, "10000000");
  assert.equal(secrets.hasSecretField(detail.body), false);
  assert.ok(!detail.raw.includes(PASSPHRASE));
});

// ------------------------------------------------------------------ 3. Program Mode + invitationParseRoute + Vault

test("program mode: POST /api/invitation/parse supports ETH v1/v2 & Solana v3, srv.maxBody stays 16384, and vault supplies passphrases for non-hex swap IDs", async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const existingEthSwap = env.addSwap({ role: "alice" });

  const solDir = path.join(env.dataDir, "sol");
  const passphraseLog = [];
  const { srv, api } = await env.start({
    sol: makeMockCliDeps(solDir, { passphraseLog }),
  });

  // Assert exact maxBody contract from program-server.test.js & swapset.summary() keys (including profile & asset)
  assert.equal(srv.maxBody, 16384);
  const summary = srv.swapSet.summary(srv.swapSet.get(existingEthSwap.id));
  assert.deepEqual(Object.keys(summary), [
    "swap",
    "network",
    "profile",
    "role",
    "asset",
    "label",
    "give",
    "get",
    "phase",
    "active",
    "in_contract",
    "needs_you",
    "until_text",
    "refused",
    "created_at",
    "unstarted",
  ]);

  // Unmarked request directly to srv.handler is refused (403)
  const unmarkedRes = await dispatchNodeHandler(srv.handler, "GET", "/sol-panel.js", {
    host: "app",
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(unmarkedRes.status, 403);

  // Static files & routes through the real scheme adapter (api)
  const pgJs = await api("GET", "/sol-panel.js", undefined, { "x-swap-token": undefined });
  assert.equal(pgJs.status, 200);
  const pgCss = await api("GET", "/sol.css", undefined, { "x-swap-token": undefined });
  assert.equal(pgCss.status, 200);

  // Prototype pollution refused on Program Mode /api/sol/*
  const protoRes = await api("POST", "/api/sol/invitation/parse", '{"__proto__":{"polluted":true},"code":"x"}');
  assert.equal(protoRes.status, 400);
  assert.equal(({}).polluted, undefined);

  // Mixed ETH v1, ERC-20 v2, Solana v3 Devnet USDC & Mainnet fail-closed on POST /api/invitation/parse
  const ethCode = inv.encodeCode(makeSettings({ role: "bob", contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH);
  const ethRes = await api("POST", "/api/invitation/parse", { code: ethCode });
  assert.equal(ethRes.status, 200);
  assert.equal(ethRes.body.chain, undefined);
  assert.ok(ethRes.body.fields);

  const erc20Code = inv.encodeCode(
    {
      ...makeSettings({
        role: "bob",
        profile: "sepolia",
        contract: "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33",
        alice_noid: null,
        alice_eth: null,
        bob_eth: null,
      }),
      v: 2,
      eth_asset: "USDC",
      eth_token: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      eth_token_amount: "10000000",
    },
    BOB_ETH
  );
  const erc20Res = await api("POST", "/api/invitation/parse", { code: erc20Code });
  assert.equal(erc20Res.status, 200);
  assert.equal(erc20Res.body.chain, undefined);
  assert.equal(erc20Res.body.fields.eth_asset, "USDC");

  const solBuilt = makeDevnetInviteCode("USDC");
  const solRes = await api("POST", "/api/invitation/parse", { code: solBuilt.code });
  assert.equal(solRes.status, 200);
  assert.equal(solRes.body.chain, "solana");
  assert.equal(solRes.body.asset, "USDC");
  assert.equal(solRes.body.stablecoinIssuerFreezeRisk, true);
  assert.match(solRes.body.freezeWarning, /Circle/i);

  const solMainnetJson = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 3,
    chain: "solana",
    network: "mainnet",
    asset: "SOL",
    mint: null,
    program: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
    contract_version: 2,
    noid_micronoid: "10000000",
    sol_amount_units: "100000000",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  const solMainnetRes = await api("POST", "/api/invitation/parse", { code: solMainnetJson });
  assert.equal(solMainnetRes.status, 422);
  assert.equal(solMainnetRes.body.chain, "solana");
  assert.equal(solMainnetRes.body.code, "PROGRAM_PIN_MISMATCH");

  // Vault locked blocks Alice create (409), allows read-only /api/sol/state
  env.vaultState.ready = false;
  const lockedState = await api("GET", "/api/sol/state");
  assert.equal(lockedState.status, 200);
  assert.equal(lockedState.body.programMode, true);
  assert.equal(lockedState.body.passphraseReady, false);

  const lockedCreate = await api("POST", "/api/sol/swaps/create", {
    id: "pg-devnet-1",
    role: "alice",
    profile: "sol-devnet",
    asset: "sol",
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "10",
    solAmount: "0.1",
    hCreate: 1000,
    generateSolKey: true,
  });
  assert.equal(lockedCreate.status, 409);
  assert.equal(lockedCreate.body.code, "PASSPHRASE_UNAVAILABLE");

  // Unlock vault -> creates <dataDir>/sol and valid v1 vault-check.json, derives 32-hex runId for non-hex swap ID
  env.vaultState.ready = true;
  const created = await api("POST", "/api/sol/swaps/create", {
    id: "pg-devnet-1",
    role: "alice",
    profile: "sol-devnet",
    asset: "sol",
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "10",
    solAmount: "0.1",
    hCreate: 1000,
    generateSolKey: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(env.vault.calls.length, 1);
  assert.match(env.vault.calls[0].runId, /^[0-9a-f]{32}$/);
  assert.equal(path.resolve(env.vault.calls[0].runDir), path.resolve(solDir));

  // Verify vault-check.json matches real desktop/lib/vault.js RUN_CHECK_SHAPE
  const checkJson = JSON.parse(fs.readFileSync(path.join(solDir, "vault-check.json"), "utf8"));
  assert.deepEqual(checkJson, { v: 1, check: env.vaultState.check });
  assert.ok(vaultMod); // ensure desktop/lib/vault.js loaded cleanly
  assert.ok(env.guard.fresh >= 1, "H-6: folderGuard({ fresh: true }) must be called before creating Solana swap");

  // H-6: Unconfirmed recovery (newSwapAllowed() === false) blocks new Solana swaps (409)
  env.vaultState.confirmed = false;
  const unconfirmedCreate = await api("POST", "/api/sol/swaps/create", {
    id: "pg-unconfirmed",
    role: "bob",
    profile: "sol-devnet",
    asset: "sol",
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "10",
    solAmount: "0.1",
    bundle: { version: 1, opening_hex: HEX64_A },
  });
  assert.equal(unconfirmedCreate.status, 409);
  assert.equal(unconfirmedCreate.body.code, "NEW_SWAP_BLOCKED");
  env.vaultState.confirmed = true;

  // H-6 & LOW-2: Signed emergency pause (newSwapNotice) blocks BOTH /api/sol/invitation/encode AND /api/sol/swaps/create (409 NEW_SWAP_PAUSED)
  env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: true, unsafeNote: "Paused for upgrade" });
  const pausedEncode = await api("POST", "/api/sol/invitation/encode", {
    profile: "sol-devnet",
    asset: "sol",
    noid_amount: "10",
    sol_amount: "0.1",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  assert.equal(pausedEncode.status, 409);
  assert.equal(pausedEncode.body.code, "NEW_SWAP_PAUSED");

  const pausedCreate = await api("POST", "/api/sol/swaps/create", {
    id: "pg-paused",
    role: "bob",
    profile: "sol-devnet",
    asset: "sol",
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "10",
    solAmount: "0.1",
    bundle: { version: 1, opening_hex: HEX64_A },
  });
  assert.equal(pausedCreate.status, 409);
  assert.equal(pausedCreate.body.code, "NEW_SWAP_PAUSED");
  env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: false, unsafeNote: null });

  const resumedEncode = await api("POST", "/api/sol/invitation/encode", {
    profile: "sol-devnet",
    asset: "sol",
    noid_amount: "10",
    sol_amount: "0.1",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  assert.equal(resumedEncode.status, 200);
  assert.equal(resumedEncode.body.ok, true);

  // H-6: Failing folderGuard blocks mutating/spending operations (409 FOLDER_GUARD_FAILED)
  env.guard.ok = false;
  const guardBlocked = await api("POST", "/api/sol/swaps/tick", {
    id: "pg-devnet-1",
    write: true,
    noidRpc: "https://n.example",
    solRpc: "https://s.example",
    allowSingleRpc: true,
  });
  assert.equal(guardBlocked.status, 409);
  assert.equal(guardBlocked.body.code, "FOLDER_GUARD_FAILED");
  env.guard.ok = true;
});

test("H-6: Program Mode wires makeOwnerOnlyDir, curlPath, nodePath, and unpacked sol/scripts/live.js from program.tools", async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());

  // Stage an unpacked layout adjacent to eth/scripts/live.js
  const unpacked = path.join(env.root, "app.asar.unpacked");
  const ethLive = path.join(unpacked, "eth", "scripts", "live.js");
  const solLive = path.join(unpacked, "sol", "scripts", "live.js");
  fs.mkdirSync(path.dirname(ethLive), { recursive: true });
  fs.mkdirSync(path.dirname(solLive), { recursive: true });
  fs.writeFileSync(ethLive, "// eth\n", "utf8");
  fs.writeFileSync(solLive, "// sol\n", "utf8");

  const customNode = "/packaged/electron-node";
  const customCurl = "/packaged/bin/curl";
  env.program.tools = {
    ...env.program.tools,
    liveJs: [customNode, ethLive],
    solLiveJs: [customNode, solLive],
    liveJsEnv: { ELECTRON_RUN_AS_NODE: "1" },
    curl: customCurl,
  };
  const ownerDirs = [];
  const origMakeOwner = env.program.makeOwnerOnlyDir;
  env.program.makeOwnerOnlyDir = (d) => {
    ownerDirs.push(d);
    return origMakeOwner(d);
  };

  const execCalls = [];
  const execFileFn = (bin, args, opts, cb) => {
    execCalls.push({ bin, args: [...args], env: { ...(opts && opts.env) } });
    if (args[1] === "check-program") {
      cb(null, JSON.stringify({ ok: true, executable: true, programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-bob") {
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, JSON.stringify(makeSolSwapJson({ role: "bob", solKeyPubkey: TEST_BOB_SOL })), "utf8");
      cb(null, JSON.stringify({ ok: true }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "tick") {
      cb(null, JSON.stringify({ phase: "created", warnings: [], blockers: [] }), "");
      return;
    }
    cb(new Error(`Unexpected execFile: ${bin} ${args.join(" ")}`));
  };

  const { api } = await env.start({
    sol: { execFile: execFileFn },
  });

  // check-program uses packaged nodePath, unpacked sol/scripts/live.js, and ELECTRON_RUN_AS_NODE=1
  const cp = await api("POST", "/api/sol/check-program", {
    profile: "sol-devnet",
    rpc: "https://api.devnet.solana.com",
    allowSingleRpc: true,
  });
  assert.equal(cp.status, 200, JSON.stringify(cp.body));
  const cpCall = execCalls.find((c) => c.args[1] === "check-program");
  assert.equal(cpCall.bin, customNode);
  assert.equal(cpCall.args[0], solLive);
  assert.equal(cpCall.env.ELECTRON_RUN_AS_NODE, "1");

  // Create Bob swap calls program.makeOwnerOnlyDir(<dataDir>/sol)
  const bobCreated = await api("POST", "/api/sol/swaps/create", {
    id: "pkg-bob-1",
    role: "bob",
    profile: "sol-devnet",
    asset: "sol",
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "10",
    solAmount: "0.1",
    bundle: { version: 1, opening_hex: HEX64_A },
  });
  assert.equal(bobCreated.status, 200, JSON.stringify(bobCreated.body));
  assert.ok(ownerDirs.some((d) => path.resolve(d) === path.resolve(path.join(env.dataDir, "sol"))));

  // Tick over https uses program.tools.curl (dual remote Parano1d endpoints required by remote mode)
  const tk = await api("POST", "/api/sol/swaps/tick", {
    id: "pkg-bob-1",
    noidRpc: "https://noid1.dev.example",
    noidRpc2: "https://noid2.dev.example",
    solRpc: "https://api.devnet.solana.com",
    solRpc2: "https://solana-devnet.example",
  });
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  const tkCall = execCalls.find((c) => c.args[0] === "sol" && c.args[1] === "tick");
  assert.equal(tkCall.args[tkCall.args.indexOf("--curl-path") + 1], customCurl);
});

// ------------------------------------------------------------------ 4. Frontend DOM integration (`sol-panel.js` + `operator.js` + `program.js`)

test("frontend DOM: lazy boot invariant, #sol-toggle, Program Mode #pg-sol-toggle & Solana v3 invite handoff, Mainnet/USDT/LiveSend guards", async () => {
  const usdcInv = makeDevnetInviteCode("USDC");
  const ethInvCode = inv.encodeCode(makeSettings({ role: "bob", contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH);
  const ethInvParsed = inv.parseCode(ethInvCode);
  assert.equal(ethInvParsed.ok, true);

  const swapFileDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-dom-"));
  const swapPath = path.join(swapFileDir, "dom-devnet-1.sol.json");
  fs.writeFileSync(swapPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created" })), "utf8");
  const publicSwap = solOps.readSolSwapPublic(swapPath);
  fs.rmSync(swapFileDir, { recursive: true, force: true });

  const solCalls = [];
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE, walletPath: "/fake/wallet.json" }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [publicSwap],
    count: 1,
    programMode: true,
  };

  const token = "cd".repeat(16);
  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_payout: ALICE_NOID, eth_payout: "0x" + "9a".repeat(20), bob_noid: null } } }),
    "POST /api/invitation/parse": (u, body) => {
      const code = String(body.code || "").trim();
      if (code === ethInvCode) {
        return { status: 200, body: { ok: true, fields: ethInvParsed.fields } };
      }
      if (code === usdcInv.code) {
        return {
          status: 200,
          body: {
            ok: true,
            chain: "solana",
            fields: usdcInv.fields,
            invite: usdcInv.invite,
            canonicalCode: usdcInv.canonicalCode,
            profile: usdcInv.profile,
            network: usdcInv.network,
            cluster: usdcInv.cluster,
            asset: usdcInv.asset,
            freezeWarning: usdcInv.freezeWarning,
            stablecoinIssuerFreezeRisk: usdcInv.stablecoinIssuerFreezeRisk,
            mainnetBlocked: false,
          },
        };
      }
      return { status: 422, body: { ok: false, error: "bad code" } };
    },
    "GET /api/sol/state": () => {
      solCalls.push(["GET /api/sol/state"]);
      return { status: 200, body: capPayload };
    },
    "POST /api/sol/swaps/action": (u, body) => {
      solCalls.push(["POST /api/sol/swaps/action", body]);
      return {
        status: 200,
        body: {
          ok: true,
          action: body.action,
          dryRun: !body.send,
          sent: Boolean(body.send),
          confirmed: Boolean(body.send),
          expectedConfirm: publicSwap.expectedConfirms.lock,
          result: { sent: Boolean(body.send), signature: "test_sig_123" },
          swap: publicSwap,
        },
      };
    },
  };

  // Boot Program Mode: must NOT eagerly call /api/sol/* on load
  const page = await loadPage({ hash: `#token=${token}`, fetch: F.router(routes) });
  assert.equal(page.calls.some((c) => c.url.startsWith("/api/sol/")), false, "must lazy-load /api/sol/state only when opened");
  assert.equal(page.byId("sol-root").hidden, true);
  assert.ok(page.window.NoidSolPanel);

  // Toggle via Program Mode #pg-sol-toggle
  await page.byId("pg-sol-toggle").click();
  await page.flush();
  assert.equal(page.byId("sol-root").hidden, false);
  assert.ok(page.calls.some((c) => c.url === "/api/sol/state" && c.headers["x-swap-token"] === token));
  // The 0.4.0 release start: the panel opens on mainnet with the release's two endpoints, so nobody types a network or an address,
  // and it offers SOL and USDC on Solana but not USDT.
  assert.equal(page.byId("sol-profile-select").value, "sol-mainnet");
  // The release hides the test networks: the Network choice offers mainnet only (the practice swap is how people try things).
  assert.match(textOf(page.byId("sol-profile-select")), /Mainnet: real funds/);
  assert.doesNotMatch(textOf(page.byId("sol-profile-select")), /Test network|devnet|rehearsal/);
  assert.equal(page.byId("sol-rpc-primary").value, "https://api.mainnet-beta.solana.com");
  assert.equal(page.byId("sol-rpc-secondary").value, "https://solana-rpc.publicnode.com");
  assert.doesNotMatch(textOf(page.byId("sol-asset-select")), /USDT/);
  assert.match(textOf(page.byId("sol-asset-select")), /USDC/);
  // Choosing a test network (in the Advanced part) takes the mainnet endpoints back: they are not devnet endpoints
  page.byId("sol-profile-select").value = "sol-devnet";
  await page.byId("sol-profile-select").fire("change");
  assert.equal(page.byId("sol-profile-select").value, "sol-devnet");
  assert.equal(page.byId("sol-rpc-primary").value, "");
  assert.equal(page.byId("sol-rpc-secondary").value, "");
  // Renders active swap & FundNoid instructions cleanly (L-1 + v0.5.0: o1... bech32m address + plain-English labels)
  assert.equal(page.text("sol-fundnoid-root"), TEST_CONTRACT_ROOT);
  assert.equal(page.text("sol-fundnoid-amount"), "10000000");
  assert.doesNotMatch(textOf(page.byId("sol-fundnoid-card")), /contract_root|amount_micronoid/i);
  assert.match(textOf(page.byId("sol-fundnoid-card")), /Contract deposit address \(Parano1d o1\.\.\. address\)/i);
  assert.match(textOf(page.byId("sol-fundnoid-card")), /Exact NOID amount/i);
  assert.equal(page.byId("sol-create-timelock").attrs.placeholder, "Only if you were given one");
  assert.match(textOf(page.byId("sol-root")), /NOID amount \(required\)/);
  assert.match(textOf(page.byId("sol-root")), /SOL amount \(required\)/);

  // H-3: refund_close shows SEND REFUND_CLOSE and Alice claim_noid shows SEND REFUND_NOID
  page.byId("sol-action-kind").value = "refund_close";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.text("sol-expected-confirm"), "SEND REFUND_CLOSE 0.1 SOL ON DEVNET");

  page.byId("sol-action-kind").value = "claim_noid";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.text("sol-expected-confirm"), "SEND REFUND_NOID 10 NOID ON DEVNET");
  page.byId("sol-noid-rpc").value = "http://127.0.0.1:9601";
  await page.byId("sol-noid-rpc").fire("input");
  await page.byId("sol-action-dryrun-btn").click();
  await page.flush();
  assert.match(page.text("sol-notice-banner"), /Refund NOID from your own wallet \(dry-run\) succeeded for dom-devnet-1\./);

  page.byId("sol-action-kind").value = "lock";
  await page.byId("sol-action-kind").fire("change");

  // Guarded live-send gating: refuses locally without RPC, dry-run sends send=false once RPC filled, live send requires exact typed confirm
  const expected = page.text("sol-expected-confirm");
  assert.equal(expected, "SEND LOCK 0.1 SOL ON DEVNET");
  assert.equal(page.byId("sol-action-send-btn").disabled, true);

  const callsBeforeRpc = solCalls.length;
  await page.byId("sol-action-dryrun-btn").click();
  await page.flush();
  assert.equal(solCalls.length, callsBeforeRpc, "must not POST /api/sol/swaps/action when RPC URL is empty");
  assert.match(page.text("sol-notice-banner"), /Solana RPC URL is required/i);

  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");

  await page.byId("sol-action-dryrun-btn").click();
  await page.flush();
  assert.equal(solCalls[solCalls.length - 1][0], "POST /api/sol/swaps/action");
  assert.equal(solCalls[solCalls.length - 1][1].send, false);
  assert.equal(solCalls[solCalls.length - 1][1].rpc, "https://api.devnet.solana.com");

  // The review: what will be sent, in words with the exact amount, and one button. The phrase the server checks is filled in from the swap's own
  // expectedConfirms, so nothing is typed; going back sends nothing.
  assert.equal(page.byId("sol-review-send-btn"), null, "no confirm button before the review is opened");
  await page.byId("sol-review-open-btn").click();
  const reviewText = textOf(page.byId("sol-review"));
  assert.match(reviewText, /Check this, then confirm/);
  assert.match(reviewText, /0\.1 SOL/);
  assert.match(reviewText, /Solana devnet: a test network/);
  assert.match(reviewText, /Program\s*[1-9A-HJ-NP-Za-km-z]{32,44}/, "the review names the swap program it will act on");
  const callsBeforeReview = solCalls.length;
  await page.byId("sol-review-cancel-btn").click();
  assert.equal(page.byId("sol-review-send-btn"), null, "Go back closes the review");
  assert.equal(solCalls.length, callsBeforeReview, "going back sends nothing");
  await page.byId("sol-review-open-btn").click();
  await page.byId("sol-review-send-btn").click();
  await page.flush();
  assert.equal(solCalls.length, callsBeforeReview + 1);
  assert.equal(solCalls[solCalls.length - 1][0], "POST /api/sol/swaps/action");
  assert.equal(solCalls[solCalls.length - 1][1].send, true);
  assert.equal(solCalls[solCalls.length - 1][1].typedConfirm, expected, "the review sends the phrase the server checks");
  assert.equal(page.byId("sol-review-send-btn"), null, "the review closes after the send");
  assert.equal(page.byId("sol-live-confirm-text").value, "", "the filled-in phrase is cleared after the send");
  assert.equal(page.byId("sol-action-send-btn").disabled, true, "so the hand-typed Send now is not left unlocked");

  // Wrong typed confirmation keeps Live Send disabled
  page.byId("sol-live-confirm-text").value = "SEND LOCK WRONG";
  await page.byId("sol-live-confirm-text").fire("input");
  assert.equal(page.byId("sol-action-send-btn").disabled, true);

  // Exact typed confirmation unlocks Live Send
  page.byId("sol-live-confirm-text").value = expected;
  await page.byId("sol-live-confirm-text").fire("input");
  assert.equal(page.byId("sol-action-send-btn").disabled, false);

  await page.byId("sol-action-send-btn").click();
  await page.flush();
  const sendCall = solCalls[solCalls.length - 1][1];
  assert.equal(sendCall.send, true);
  assert.equal(sendCall.typedConfirm, expected);
  assert.match(page.text("sol-log"), /test_sig_123/);

  // Close panel via close button, then test Program Mode New Swap form preserves ETH v1 and hands off Solana v3
  await page.byId("sol-close-btn").click();
  assert.equal(page.byId("sol-root").hidden, true);

  await page.byId("pg-new").click();
  await page.flush();
  const invBox = page.byId("ns-inv-code");
  invBox.value = ethInvCode;
  await page.byId("ns-paste-invitation").click();
  await page.flush();
  assert.equal(page.byId("sol-root").hidden, true, "ETH v1 invitation must stay in ETH New Swap form without opening Solana panel");

  invBox.value = usdcInv.code;
  await page.byId("ns-paste-invitation").click();
  await page.flush();

  assert.equal(invBox.value, "", "Solana v3 invite input should clear after handoff");
  assert.equal(page.byId("sol-root").hidden, false, "Solana panel should open automatically on v3 invite paste");
  assert.equal(page.byId("sol-asset-select").value, "usdc");
  assert.match(page.text("sol-freeze-banner"), /Circle/i);
  assert.equal(page.byId("sol-create-bob-sender").value, TEST_BOB_SOL);

  // 0.4.0 offers SOL and USDC on Solana: there is no USDT option on any network. Mainnet auto-fills pinned program ID, keeps single-RPC disabled, and enables create/encode/check
  assert.equal(page.byId("sol-asset-select").children.find((o) => o.attrs.value === "usdt"), undefined);

  page.byId("sol-profile-select").value = "sol-mainnet";
  await page.byId("sol-profile-select").fire("change");
  assert.equal(page.byId("sol-mainnet-banner"), null, "Mainnet fail-closed banner must be hidden once pinned");
  assert.equal(page.byId("sol-program-id").value, "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW");
  assert.equal(page.byId("sol-allow-single-rpc").disabled, true);
  assert.equal(page.byId("sol-inv-encode-btn").disabled, false);
  assert.equal(page.byId("sol-create-submit").disabled, false);
  assert.equal(page.byId("sol-check-program-btn").disabled, false);

  // USDC is supported on every network, so going back to devnet keeps it
  assert.equal(page.byId("sol-asset-select").value, "usdc");
  page.byId("sol-profile-select").value = "sol-devnet";
  await page.byId("sol-profile-select").fire("change");
  assert.equal(page.byId("sol-asset-select").value, "usdc");
});

test("frontend DOM (H-2, H-4, H-5, L-1): invite non-default/rehearsal programId, Alice/Bob create UX, Mainnet selftest disabled, encode copy, stale-selection guard, selftest list sync", async (t) => {
  const altDevnetInv = solOps.buildAndEncodeSolInvitation({
    profile: "sol-devnet",
    asset: "sol",
    program: TEST_ALT_PROGRAM_ID,
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
    noid_amount: "10",
    sol_amount: "0.1",
  });
  const rehearsalInv = solOps.buildAndEncodeSolInvitation({
    profile: "sol-rehearsal",
    asset: "usdc",
    program: TEST_REHEARSAL_PROGRAM_ID,
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
    noid_amount: "5",
    sol_amount: "12.5",
  });

  const tmpDir = makeTempDir(t, "noid-sol-dom2-");
  const bobPath = path.join(tmpDir, "bob-a.sol.json");
  const bobBPath = path.join(tmpDir, "bob-b.sol.json");
  const mainPath = path.join(tmpDir, "main-blocked.sol.json");
  fs.writeFileSync(bobPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "created", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  fs.writeFileSync(bobBPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  fs.writeFileSync(mainPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-mainnet", asset: "sol", phase: "created", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  const swapA = solOps.readSolSwapPublic(bobPath);
  const swapB = solOps.readSolSwapPublic(bobBPath);
  const swapMain = solOps.readSolSwapPublic(mainPath);
  const swapAAfterSelftest = { ...swapA, clientRSelftestPassed: true };

  const createPayloads = [];
  const copiedTexts = [];
  let resolveSlowDetailA = null;

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swapA, swapB, swapMain],
    count: 3,
    programMode: false,
  };

  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/bob-a": () =>
      new Promise((resolve) => {
        resolveSlowDetailA = () => resolve({ status: 200, body: { ok: true, swap: { ...swapA, phase: "noid_funded" } } });
      }),
    "GET /api/sol/swaps/bob-b": () => ({ status: 200, body: { ok: true, swap: swapB } }),
    "GET /api/sol/swaps/main-blocked": () => ({ status: 200, body: { ok: true, swap: swapMain } }),
    "POST /api/sol/invitation/parse": (_u, body) => {
      const parsed = solOps.parseSolInvitationInput(body.code);
      return { status: parsed.ok ? 200 : 422, body: parsed };
    },
    "POST /api/sol/invitation/encode": (_u, body) => {
      const built = solOps.buildAndEncodeSolInvitation(body);
      return { status: 200, body: built };
    },
    "POST /api/sol/swaps/create": (_u, body) => {
      createPayloads.push(body);
      return { status: 200, body: { ok: true, swap: { ...swapA, id: body.id, role: body.role } } };
    },
    "POST /api/sol/swaps/selftest": () => ({
      status: 200,
      body: { ok: true, result: { passed: true }, swap: swapAAfterSelftest },
    }),
  };

  const page = await loadPage({
    hash: "#token=dom2-tok",
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
    fetch: F.router(routes),
  });

  await page.byId("sol-toggle").click();
  await page.flush();

  // H-2: Parsing a NON-default devnet program ID updates ui.config.programId
  page.byId("sol-v3-code").value = altDevnetInv.code;
  await page.byId("sol-v3-code").fire("input");
  await page.byId("sol-inv-parse-btn").click();
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().programId, TEST_ALT_PROGRAM_ID);
  assert.equal(page.byId("sol-program-id").value, TEST_ALT_PROGRAM_ID);

  // H-2: Parsing a sol-rehearsal invite updates profile + ui.config.programId
  page.byId("sol-v3-code").value = rehearsalInv.code;
  await page.byId("sol-v3-code").fire("input");
  await page.byId("sol-inv-parse-btn").click();
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().profile, "sol-rehearsal");
  assert.equal(page.window.NoidSolPanel.getState().programId, TEST_REHEARSAL_PROGRAM_ID);
  assert.equal(page.byId("sol-program-id").value, TEST_REHEARSAL_PROGRAM_ID);

  // L-1: "Build & Copy v3 Code" actually writes canonical code to clipboard
  copiedTexts.length = 0;
  await page.byId("sol-inv-encode-btn").click();
  await page.flush();
  assert.equal(copiedTexts.length, 1);
  assert.equal(copiedTexts[0], rehearsalInv.canonicalCode);

  // H-5: Alice create with generated throwaway pubkey disables #sol-create-alice-recv and omits aliceReceiver
  page.byId("sol-create-id").value = "alice-gen";
  await page.byId("sol-create-id").fire("input");
  page.byId("sol-create-noid-payout").value = ALICE_NOID;
  await page.byId("sol-create-noid-payout").fire("input");
  page.byId("sol-create-alice-noid").value = ALICE_NOID;
  await page.byId("sol-create-alice-noid").fire("input");
  assert.equal(page.byId("sol-create-alice-recv").disabled, true);
  assert.equal(page.byId("sol-create-bundle-json").disabled, true);
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 1);
  assert.equal(createPayloads[0].role, "alice");
  assert.equal(createPayloads[0].generateSolKey, true);
  assert.equal(createPayloads[0].aliceReceiver, undefined);

  // H-5: Alice create with manual pubkey (uncheck generateSolPubkey) enables #sol-create-alice-recv and sends aliceReceiver
  page.byId("sol-create-seal-signing").checked = false;
  await page.byId("sol-create-seal-signing").fire("change");
  assert.equal(page.byId("sol-create-alice-recv").disabled, false);
  page.byId("sol-create-id").value = "";
  await page.byId("sol-create-id").fire("input");
  page.byId("sol-create-alice-recv").value = TEST_ALICE_SOL;
  await page.byId("sol-create-alice-recv").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 2);
  assert.equal(createPayloads[1].generateSolKey, false);
  assert.equal(createPayloads[1].aliceReceiver, TEST_ALICE_SOL);
  assert.match(createPayloads[1].id, /^sol-\d{8}-[0-9a-f]{6}$/, "a blank swap name is made up (the date and six hex digits), not refused");

  // H-5: Switching role to Bob defaults generateSolPubkey=false, requires bundleText, and submits cleanly
  page.byId("sol-create-role").value = "bob";
  await page.byId("sol-create-role").fire("change");
  assert.equal(page.window.NoidSolPanel.getState().createForm.generateSolPubkey, false);
  assert.equal(page.byId("sol-create-bob-sender").disabled, false);
  assert.equal(page.byId("sol-create-bundle-json").disabled, false);
  assert.match(textOf(page.byId("sol-root")), /The other person's file \(paste its contents\)/);

  // Bob without bundle is refused client-side
  page.byId("sol-create-id").value = "bob-nobundle";
  await page.byId("sol-create-id").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 2, "Bob create without bundle must be blocked client-side");
  assert.match(page.text("sol-notice-banner"), /other person's file is required/i);

  // Bob with valid bundle submits with generateSolKey: false
  page.byId("sol-create-bundle-json").value = JSON.stringify({ version: 1, opening_hex: HEX64_A });
  await page.byId("sol-create-bundle-json").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 3);
  assert.equal(createPayloads[2].role, "bob");
  assert.equal(createPayloads[2].generateSolKey, false);
  assert.equal(createPayloads[2].bobSender, TEST_BOB_SOL);
  assert.deepEqual(createPayloads[2].bundle, { version: 1, opening_hex: HEX64_A });

  // Switching back to Alice when aliceReceiver is already filled keeps generateSolPubkey=false
  page.byId("sol-create-role").value = "alice";
  await page.byId("sol-create-role").fire("change");
  assert.equal(page.window.NoidSolPanel.getState().createForm.generateSolPubkey, false);

  // L-1: onSelftest updates BOTH ui.selectedSwap and the matching entry in ui.swaps
  const swapItems = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await swapItems[0].click(); // select bob-a (triggers slow detail)
  await swapItems[1].click(); // immediately switch to bob-b before bob-a resolves!
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().selectedSwapId, "bob-b");
  // Now resolve stale detail for bob-a -> MUST NOT clobber bob-b!
  assert.ok(resolveSlowDetailA, "slow detail promise for bob-a should have been initiated");
  resolveSlowDetailA();
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().selectedSwapId, "bob-b");
  assert.equal(page.window.NoidSolPanel.getState().selectedSwap.id, "bob-b", "stale loadSwapDetail must not overwrite selectedSwap");

  // Select bob-a and resolve its detail, then run Selftest -> ui.swaps entry updated!
  const swapItems2 = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await swapItems2[0].click();
  resolveSlowDetailA();
  await page.flush();
  await page.byId("sol-selftest-btn").click();
  await page.flush();
  const afterSt = page.window.NoidSolPanel.getState();
  assert.equal(afterSt.selectedSwap.clientRSelftestPassed, true);
  assert.equal(afterSt.swaps.find((s) => s.id === "bob-a").clientRSelftestPassed, true, "onSelftest must update ui.swaps entry");

  // H-4: Selecting a sol-mainnet swap when mainnet is pinned allows #sol-selftest-btn (and keeps blocked state when mainnetBlocked is forced true)
  const swapItems3 = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await swapItems3[2].click(); // main-blocked
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().selectedSwapId, "main-blocked");
  assert.equal(page.byId("sol-selftest-btn").disabled, false, "#sol-selftest-btn must be enabled for pinned Mainnet swap");
});

test("frontend DOM (live-E2E UX polish): unset timelock lock label and Alice optional #sol-tick-lock-id wired to onTick", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-ux-");
  const aliceUnsetPath = path.join(tmpDir, "alice-unset.sol.json");
  const aliceSetPath = path.join(tmpDir, "alice-set.sol.json");
  const bobUnsetPath = path.join(tmpDir, "bob-unset.sol.json");
  fs.writeFileSync(
    aliceUnsetPath,
    JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "noid_funded", timelock: null })),
    "utf8",
  );
  fs.writeFileSync(
    aliceSetPath,
    JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "noid_funded", timelock: 1800000000 })),
    "utf8",
  );
  fs.writeFileSync(
    bobUnsetPath,
    JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded", timelock: null, solKeyPubkey: TEST_BOB_SOL })),
    "utf8",
  );

  const aliceUnset = solOps.readSolSwapPublic(aliceUnsetPath);
  const aliceSet = solOps.readSolSwapPublic(aliceSetPath);
  const bobUnset = solOps.readSolSwapPublic(bobUnsetPath);
  const tickPayloads = [];
  const BOB_LOCK_ID = "bb".repeat(32);

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [aliceUnset, aliceSet, bobUnset],
    count: 3,
    programMode: false,
  };

  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/alice-unset": () => ({ status: 200, body: { ok: true, swap: aliceUnset } }),
    "GET /api/sol/swaps/alice-set": () => ({ status: 200, body: { ok: true, swap: aliceSet } }),
    "GET /api/sol/swaps/bob-unset": () => ({ status: 200, body: { ok: true, swap: bobUnset } }),
    "POST /api/sol/swaps/tick": (_u, body) => {
      tickPayloads.push(body);
      const updated = body.lockId ? { ...aliceUnset, phase: "sol_locked", observedLockId: body.lockId } : aliceUnset;
      return { status: 200, body: { ok: true, result: { phase: updated.phase }, swap: updated } };
    },
  };

  const page = await loadPage({ hash: "#token=ux-tok", fetch: F.router(routes) });
  await page.byId("sol-toggle").click();
  await page.flush();

  // Default selected swap is alice-unset (role="alice", timelock=null, observedLockId=null)
  const labelFor = (id) => {
    const lbl = page.byId("sol-inspector").all((n) => n.tag === "label" && n.attrs.for === id)[0];
    return lbl ? textOf(lbl) : null;
  };
  assert.equal(labelFor("sol-op-timelock"), "Lock Timelock (required — swap timelock unset)");

  // #sol-tick-lock-id renders with name="tick_lock_id" and passes static security scan
  const tickLockInp = page.byId("sol-tick-lock-id");
  assert.ok(tickLockInp, "#sol-tick-lock-id must render for Alice when timelock is unset and observedLockId is absent");
  assert.equal(tickLockInp.attrs.name, "tick_lock_id");
  for (const c of page.byId("sol-root").all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select")) {
    const sig = `${c.attrs.type || ""} ${c.attrs.id || ""} ${c.attrs.name || ""} ${c.attrs.placeholder || ""}`;
    assert.doesNotMatch(sig, /pass(word|phrase)?|secret|recovery|mnemonic|seed|private|invite|\bkey\b|token/i, sig);
  }

  // Configure RPCs and run Tick (read) with blank lockId -> payload omits lockId
  page.byId("sol-noid-rpc").value = "http://127.0.0.1:18443";
  await page.byId("sol-noid-rpc").fire("input");
  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");
  await page.byId("sol-tick-read-btn").click();
  await page.flush();
  assert.equal(tickPayloads.length, 1);
  assert.equal(tickPayloads[0].write, false);
  assert.equal(tickPayloads[0].lockId, undefined);

  // Enter Bob's 64-hex lockId and click Tick --write -> payload includes lockId, and once observedLockId is returned input disappears
  page.byId("sol-tick-lock-id").value = `  ${BOB_LOCK_ID}  `;
  await page.byId("sol-tick-lock-id").fire("input");
  await page.byId("sol-tick-write-btn").click();
  await page.flush();
  assert.equal(tickPayloads.length, 2);
  assert.equal(tickPayloads[1].write, true);
  assert.equal(tickPayloads[1].lockId, BOB_LOCK_ID);
  assert.equal(page.byId("sol-tick-lock-id"), null, "#sol-tick-lock-id must disappear once observedLockId is recorded");

  // Select alice-set (timelock set) -> label reverts to "Lock Timelock Override" and #sol-tick-lock-id is not rendered
  const items = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await items[1].click();
  await page.flush();
  assert.equal(labelFor("sol-op-timelock"), "Lock Timelock Override");
  assert.equal(page.byId("sol-tick-lock-id"), null);

  // Select bob-unset (role="bob", timelock=null) -> lock label shows required, but #sol-tick-lock-id is NOT shown for Bob
  const items2 = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await items2[2].click();
  await page.flush();
  assert.equal(labelFor("sol-op-timelock"), "Lock Timelock (required — swap timelock unset)");
  assert.equal(page.byId("sol-tick-lock-id"), null, "#sol-tick-lock-id must not render for Bob");
});

test("Solana atStake projection: active vs terminal phases, role in_contract accuracy, missing solDir fail-safe, and zero secret leakage", (t) => {
  const baseDir = makeTempDir(t, "noid-sol-stake-");
  const missingDir = path.join(baseDir, "does-not-exist");

  // Missing solDir returns [] and NEVER creates the folder
  assert.deepEqual(solOps.listSolAtStake(missingDir), []);
  assert.equal(fs.existsSync(missingDir), false, "listSolAtStake must not create absent solDir");

  const solDir = path.join(baseDir, "sol");
  fs.mkdirSync(solDir, { mode: 0o700 });
  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const lockTimelock = Math.floor(nowMs / 1000) + 3600;
  const SECRET_SENTINEL = "deadbeef".repeat(8);
  const SEALED_SENTINEL = "c0ffeecafe1234567890abcdef";

  const writeSwap = (name, obj, { amountMicronoid, solUnits } = {}) => {
    const cloned = JSON.parse(JSON.stringify(obj));
    if (amountMicronoid !== undefined) cloned.public.amount_micronoid = amountMicronoid;
    if (solUnits !== undefined) cloned.public.sol.amount_units = solUnits;
    const withSecrets = {
      ...cloned,
      sealed_secret: { alg: "test", ct: SEALED_SENTINEL },
      revealed_secret_hex: SECRET_SENTINEL,
    };
    fs.writeFileSync(path.join(solDir, `${name}.sol.json`), JSON.stringify(withSecrets), "utf8");
  };

  // Alice created (active, NOT in_contract, needs_you) vs Alice noid_funded (active, in_contract, waiting)
  writeSwap("a-created", makeSolSwapJson({ role: "alice", asset: "sol", phase: "created" }), { amountMicronoid: "5000000" });
  writeSwap("a-funded", makeSolSwapJson({ role: "alice", asset: "usdc", phase: "noid_funded" }), { amountMicronoid: "7500000" });
  // Bob noid_funded without intent (active, NOT in_contract) vs Bob noid_funded with lock_sol intent (active, in_contract!)
  writeSwap("b-noid-funded", makeSolSwapJson({ role: "bob", asset: "sol", phase: "noid_funded", timelock: lockTimelock, solKeyPubkey: TEST_BOB_SOL }), { solUnits: "1500000000" });
  const bobIntent = makeSolSwapJson({ role: "bob", asset: "usdc", phase: "noid_funded", timelock: 0, solKeyPubkey: TEST_BOB_SOL });
  bobIntent.pending_intent = { kind: "lock_sol", lock_id_hex: "11".repeat(32), escrow_pda: TEST_ALICE_SOL, timelock: lockTimelock, created_at: Math.floor(nowMs / 1000) };
  writeSwap("b-intent", bobIntent, { solUnits: "25000000" });
  // Bob sol_locked (active, in_contract) and sol_claimed (active, in_contract, needs_you)
  writeSwap("b-locked", makeSolSwapJson({ role: "bob", asset: "sol", phase: "sol_locked", timelock: lockTimelock, solKeyPubkey: TEST_BOB_SOL }), { solUnits: "2000000000" });
  writeSwap("b-claimed", makeSolSwapJson({ role: "bob", asset: "usdc", phase: "sol_claimed", timelock: lockTimelock, solKeyPubkey: TEST_BOB_SOL }), { solUnits: "12500000" });
  // All 4 terminal phases: settled, refunded, aborted, lost -> active: false, in_contract: false
  for (const ph of ["settled", "refunded", "aborted", "lost"]) {
    writeSwap(`t-${ph}`, makeSolSwapJson({ role: "bob", asset: "sol", phase: ph, timelock: lockTimelock, solKeyPubkey: TEST_BOB_SOL }), { solUnits: "1000000000" });
  }
  // Symlinked swap file must be ignored fail-safely
  fs.symlinkSync(path.join(solDir, "b-locked.sol.json"), path.join(solDir, "sym-link.sol.json"));
  // Corrupt JSON must be ignored fail-safely
  fs.writeFileSync(path.join(solDir, "corrupt.sol.json"), "{bad json", "utf8");

  const entries = solOps.listSolAtStake(solDir, { nowMs, noidTip: 1000 });
  const byId = Object.fromEntries(entries.map((e) => [e.swap_id, e]));

  assert.equal(byId["sol:sym-link"], undefined, "symlinked swap file must be skipped");
  assert.equal(byId["sol:corrupt"], undefined, "corrupt swap file must be skipped");
  assert.equal(entries.length, 10);

  // Alice created vs funded
  assert.equal(byId["sol:a-created"].chain, "solana");
  assert.equal(byId["sol:a-created"].asset, "SOL");
  assert.equal(byId["sol:a-created"].active, true);
  assert.equal(byId["sol:a-created"].in_contract, false);
  assert.equal(byId["sol:a-created"].needs_you, true);
  assert.deepEqual(byId["sol:a-created"].coins, { noid_micronoid: "5000000", asset: "SOL", sol_lamports: null });
  assert.ok(Number.isSafeInteger(byId["sol:a-created"].until_unix), "Alice deadline projected when noidTip given");

  assert.equal(byId["sol:a-funded"].asset, "USDC");
  assert.equal(byId["sol:a-funded"].active, true);
  assert.equal(byId["sol:a-funded"].in_contract, true);
  assert.equal(byId["sol:a-funded"].needs_you, false);
  assert.deepEqual(byId["sol:a-funded"].coins, { noid_micronoid: "7500000", asset: "USDC", token_amount: null });

  // Bob phases + pending lock_sol intent
  assert.equal(byId["sol:b-noid-funded"].active, true);
  assert.equal(byId["sol:b-noid-funded"].in_contract, false);
  assert.deepEqual(byId["sol:b-noid-funded"].coins, { noid_micronoid: null, asset: "SOL", sol_lamports: "1500000000" });
  assert.equal(byId["sol:b-noid-funded"].until_unix, lockTimelock);

  assert.equal(byId["sol:b-intent"].active, true);
  assert.equal(byId["sol:b-intent"].in_contract, true, "Bob lock_sol pending intent counts as in_contract");
  assert.equal(byId["sol:b-intent"].until_unix, lockTimelock, "Bob lock_sol pendingIntent.timelock used when sol.timelock is 0");
  assert.deepEqual(byId["sol:b-intent"].coins, { noid_micronoid: null, asset: "USDC", token_amount: "25000000" });

  // Alice until_unix anchored to noidCheckedAtMs does not drift across 3s ticks
  const anchored1 = solOps.listSolAtStake(solDir, { nowMs, noidTip: 1000, noidCheckedAtMs: nowMs }).find((e) => e.swap_id === "sol:a-created");
  const anchored2 = solOps.listSolAtStake(solDir, { nowMs: nowMs + 9000, noidTip: 1000, noidCheckedAtMs: nowMs }).find((e) => e.swap_id === "sol:a-created");
  assert.equal(anchored2.until_unix, anchored1.until_unix, "Alice until_unix stays anchored to noidCheckedAtMs across ticks");
  assert.equal(anchored2.until_text, anchored1.until_text, "Alice until_text stays anchored to noidCheckedAtMs across ticks");

  assert.equal(byId["sol:b-locked"].active, true);
  assert.equal(byId["sol:b-locked"].in_contract, true);
  assert.equal(byId["sol:b-locked"].needs_you, false);

  assert.equal(byId["sol:b-claimed"].active, true);
  assert.equal(byId["sol:b-claimed"].in_contract, true);
  assert.equal(byId["sol:b-claimed"].needs_you, true);

  for (const ph of ["settled", "refunded", "aborted", "lost"]) {
    assert.equal(byId[`sol:t-${ph}`].active, false, `terminal phase ${ph} must have active=false`);
    assert.equal(byId[`sol:t-${ph}`].in_contract, false, `terminal phase ${ph} must have in_contract=false`);
    assert.equal(byId[`sol:t-${ph}`].needs_you, false);
    assert.equal(byId[`sol:t-${ph}`].until_unix, null);
  }

  // Zero secret or path leakage
  const rawJson = JSON.stringify(entries);
  assert.equal(secrets.hasSecretField(entries), false);
  assert.equal(rawJson.includes(SECRET_SENTINEL), false);
  assert.equal(rawJson.includes(SEALED_SENTINEL), false);
  assert.equal(rawJson.includes(solDir), false);
});

test("Program Mode wires Solana swaps into SwapSet.atStake() and fires emitStake() immediately after mutating /api/sol/* routes", async (t) => {
  const { quitText } = require(path.join(REPO, "desktop", "lib", "quit.js"));
  const env = makeEnv();
  t.after(() => env.cleanup());

  let tickPhase = "sol_locked";
  const execFileFn = (bin, args, opts, cb) => {
    if (args[0] === "sol" && args[1] === "new-bob") {
      const outPath = args[args.indexOf("--out") + 1];
      const bobObj = makeSolSwapJson({ role: "bob", asset: "sol", phase: "created", timelock: 1800000000, solKeyPubkey: TEST_BOB_SOL });
      bobObj.public.sol.amount_units = "1500000000";
      fs.writeFileSync(outPath, JSON.stringify(bobObj), "utf8");
      cb(null, JSON.stringify({ ok: true }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "tick") {
      const swapPath = args[args.indexOf("--swap") + 1];
      const cur = JSON.parse(fs.readFileSync(swapPath, "utf8"));
      cur.phase = tickPhase;
      fs.writeFileSync(swapPath, JSON.stringify(cur), "utf8");
      cb(null, JSON.stringify({ phase: tickPhase, warnings: [], blockers: [] }), "");
      return;
    }
    cb(new Error(`Unexpected execFile: ${bin} ${args.join(" ")}`));
  };

  const { srv, api } = await env.start({
    timerMs: 0, // disable 3s poll to prove immediate emitStake() after mutating /api/sol/* POSTs
    sol: { execFile: execFileFn },
  });

  // Boot with absent solDir: empty atStake and solDir still not created
  assert.deepEqual(srv.swapSet.atStake(), []);
  assert.equal(fs.existsSync(path.join(env.dataDir, "sol")), false);
  assert.equal(env.stakes.length, 1);
  assert.deepEqual(env.stakes[0], []);

  // Create Bob SOL swap -> emitStake() fires immediately with active entry
  const created = await api("POST", "/api/sol/swaps/create", {
    id: "stake-bob-1",
    role: "bob",
    profile: "sol-devnet",
    asset: "sol",
    bobNoid: BOB_NOID,
    bobSender: TEST_BOB_SOL,
    noidAmount: "5",
    solAmount: "1.5",
    bundle: { version: 1, opening_hex: HEX64_A },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(env.stakes.length, 2, "atStakeChanged must fire immediately after /api/sol/swaps/create");
  const afterCreate = env.stakes[1];
  assert.equal(afterCreate.length, 1);
  assert.equal(afterCreate[0].swap_id, "sol:stake-bob-1");
  assert.equal(afterCreate[0].active, true);
  assert.equal(afterCreate[0].in_contract, false);
  assert.match(quitText(afterCreate).detail, /You sell SOL: 1\.5 SOL committed to this swap until /);

  // Tick --write to sol_locked -> emitStake() fires immediately with in_contract=true
  tickPhase = "sol_locked";
  const tickLocked = await api("POST", "/api/sol/swaps/tick", {
    id: "stake-bob-1",
    write: true,
    noidRpc: "http://127.0.0.1:9601",
    solRpc: "https://s.example",
    allowSingleRpc: true,
  });
  assert.equal(tickLocked.status, 200, JSON.stringify(tickLocked.body));
  assert.equal(env.stakes.length, 3, "atStakeChanged must fire immediately after /api/sol/swaps/tick");
  assert.equal(env.stakes[2][0].in_contract, true);
  assert.match(quitText(env.stakes[2]).detail, /You sell SOL: 1\.5 SOL in the contract until /);

  // Tick --write to settled -> emitStake() fires immediately with active=false, in_contract=false
  tickPhase = "settled";
  const tickSettled = await api("POST", "/api/sol/swaps/tick", {
    id: "stake-bob-1",
    write: true,
    noidRpc: "http://127.0.0.1:9601",
    solRpc: "https://s.example",
    allowSingleRpc: true,
  });
  assert.equal(tickSettled.status, 200, JSON.stringify(tickSettled.body));
  assert.equal(env.stakes.length, 4, "atStakeChanged must fire immediately on terminal transition");
  assert.equal(env.stakes[3][0].active, false);
  assert.equal(env.stakes[3][0].in_contract, false);
});

test("0.4.1 safety DOM: Sweep UI, backup warnings, maxPriorityFee override, Alice NOID refund guide, and Parano1d RPC prefill + mainnet 2-node label", async () => {
  const swapFileDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-safe-"));
  const swapPath = path.join(swapFileDir, "safe-usdc-1.sol.json");
  fs.writeFileSync(swapPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-mainnet", asset: "usdc", phase: "settled" })), "utf8");
  const publicSwap = solOps.readSolSwapPublic(swapPath);
  fs.rmSync(swapFileDir, { recursive: true, force: true });

  const calls = [];
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [publicSwap],
    count: 1,
    programMode: true,
  };
  assert.equal(capPayload.noidWalletConfigured, false);

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({
      status: 200,
      body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: "https://noid2.example", noid_payout: ALICE_NOID } },
    }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/safe-usdc-1": () => ({ status: 200, body: { ok: true, swap: publicSwap } }),
    "POST /api/sol/swaps/action": (u, body) => {
      calls.push(["action", body]);
      return { status: 200, body: { ok: true, swap: publicSwap } };
    },
    "POST /api/sol/swaps/sweep": (u, body) => {
      calls.push(["sweep", body]);
      return {
        status: 200,
        body: {
          ok: true,
          id: "safe-usdc-1",
          dryRun: !body.send,
          send: Boolean(body.send),
          result: {
            ok: true,
            asset: body.asset,
            symbol: String(body.asset).toUpperCase(),
            from: publicSwap.solKeyPubkey,
            to: body.to,
            amount: "25.000000",
            feeLamports: "5100",
            createsDestinationAta: false,
            closesSourceAta: true,
            reclaimedRentLamports: "2039280",
            sent: Boolean(body.send),
          },
        },
      };
    },
  };
  const page = await loadPage({ fetch: F.router(routes) });
  await page.window.NoidSolPanel.open();
  await page.flush();

  // 1. Parano1d RPCs prefilled from /api/settings + mainnet 2nd-node label is required (not optional)
  assert.equal(page.byId("sol-noid-rpc").value, "http://127.0.0.1:9601");
  assert.equal(page.byId("sol-noid-rpc-secondary").value, "https://noid2.example");
  assert.match(page.byId("sol-noid-rpc-secondary").attrs.placeholder, /required on mainnet/i);

  // 2. Backup warnings shown on Create Swap and Swap Inspector (disk paths tucked out of primary form)
  const createWarnText = textOf(page.byId("sol-create-key-warn"));
  assert.match(createWarnText, /NOT included in your backup file \(\.no1dbackup\)/);
  assert.doesNotMatch(createWarnText, /LOCALAPPDATA|Library\/Application Support|sol\/<swap>\.sol\.json/);
  assert.match(textOf(page.byId("sol-create-adv-timing")), /Library\/Application Support/);
  assert.match(textOf(page.byId("sol-inspector-key-warn")), /sol\/safe-usdc-1\.sol\.json/);
  assert.match(textOf(page.byId("sol-inspector-key-warn")), /sol-passphrase safe-usdc-1/);

  // 3. Alice NOID refund guide shown and broken buttons disabled when noidWalletConfigured === false
  page.byId("sol-action-kind").value = "claim_noid";
  await page.byId("sol-action-kind").fire("change");
  assert.ok(page.byId("sol-alice-noid-refund-guide"));
  assert.match(textOf(page.byId("sol-alice-noid-refund-guide")), /does not hold your Parano1d wallet key/i);
  assert.equal(page.byId("sol-action-dryrun-btn").disabled, true);
  assert.equal(page.byId("sol-review-open-btn").disabled, true);

  // 4. maxPriorityFee override forwarded on HTLC action
  page.byId("sol-action-kind").value = "claim";
  await page.byId("sol-action-kind").fire("change");
  page.byId("sol-op-priority-fee").value = "250000";
  await page.byId("sol-op-priority-fee").fire("input");
  page.byId("sol-op-max-priority-fee").value = "500000";
  await page.byId("sol-op-max-priority-fee").fire("input");
  await page.byId("sol-action-dryrun-btn").click();
  await page.flush();
  const actCall = calls.find((c) => c[0] === "action");
  assert.equal(actCall[1].priorityFee, "250000");
  assert.equal(actCall[1].maxPriorityFee, "500000");

  // 5. Sweep UI: dry-run preview + live confirmation + send
  assert.ok(page.byId("sol-sweep-section"));
  assert.equal(page.byId("sol-sweep-asset").value, "usdc");
  page.byId("sol-sweep-to").value = TEST_BOB_SOL;
  await page.byId("sol-sweep-to").fire("input");
  const expectedPhrase = `SWEEP USDC TO ${TEST_BOB_SOL.slice(0, 6)}...${TEST_BOB_SOL.slice(-6)} ON MAINNET`;
  assert.equal(page.text("sol-sweep-expected-confirm"), expectedPhrase);
  assert.equal(page.byId("sol-sweep-send-btn").disabled, true);
  await page.byId("sol-sweep-dryrun-btn").click();
  await page.flush();
  assert.ok(page.byId("sol-sweep-preview"));
  assert.match(textOf(page.byId("sol-sweep-preview")), /25\.000000/);
  page.byId("sol-sweep-confirm").value = expectedPhrase;
  await page.byId("sol-sweep-confirm").fire("input");
  assert.equal(page.byId("sol-sweep-send-btn").disabled, false);
  await page.byId("sol-sweep-send-btn").click();
  await page.flush();
  const liveSweep = calls.filter((c) => c[0] === "sweep").at(-1);
  assert.equal(liveSweep[1].send, true);
  assert.equal(liveSweep[1].asset, "usdc");
  assert.equal(liveSweep[1].to, TEST_BOB_SOL);
  assert.equal(liveSweep[1].typedConfirm, expectedPhrase);
});

test("0.4.1 final polish DOM: renderFundNoidBox precedence fix, live balance box, formatted SOL sweep preview, Alice bundle copy + fallback, visible #sol-checks, plain-language list, and auto-selected action", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-polish-");
  const aliceLockedPath = path.join(tmpDir, "alice-locked-1.sol.json");
  const bobClaimedPath = path.join(tmpDir, "bob-claimed-1.sol.json");
  const aliceRaw = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "usdc", phase: "sol_locked" });
  const bobRaw = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "sol_claimed", solKeyPubkey: TEST_BOB_SOL });
  bobRaw.revealed_secret_hex = "cc".repeat(32);
  fs.writeFileSync(aliceLockedPath, JSON.stringify(aliceRaw), "utf8");
  fs.writeFileSync(bobClaimedPath, JSON.stringify(bobRaw), "utf8");

  const aliceSwap = solOps.readSolSwapPublic(aliceLockedPath);
  // Strip instruction/note from Bob's fundNoid to specifically prove operator-precedence fix!
  const bobSwapBase = solOps.readSolSwapPublic(bobClaimedPath);
  const bobSwap = { ...bobSwapBase, fundNoid: { ...bobSwapBase.fundNoid, instruction: "", note: "" } };

  const bundleText = JSON.stringify({ ...aliceRaw.public, opening_hex: "dd".repeat(699) }, null, 2);
  let clipboardFail = false;
  const copied = [];
  const calls = [];

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [aliceSwap, bobSwap],
    count: 2,
    programMode: false,
  };

  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/alice-locked-1": () => ({ status: 200, body: { ok: true, swap: aliceSwap } }),
    "GET /api/sol/swaps/bob-claimed-1": () => ({ status: 200, body: { ok: true, swap: bobSwap } }),
    "GET /api/sol/swaps/alice-locked-1/bundle": () => ({
      status: 200,
      body: { ok: true, id: "alice-locked-1", filename: "alice-locked-1.bundle.json", bundleText },
    }),
    "POST /api/sol/swaps/balance": (_u, body) => {
      calls.push(["balance", body]);
      return {
        status: 200,
        body: {
          ok: true,
          id: body.id,
          address: aliceSwap.solKeyPubkey,
          asset: "usdc",
          balance: {
            address: aliceSwap.solKeyPubkey,
            solLamports: "12029130",
            sol: "0.01202913",
            token: { asset: "usdc", symbol: "USDC", exists: true, amount: "25.5", isFrozen: true },
            warnings: [],
          },
        },
      };
    },
    "POST /api/sol/swaps/sweep": (_u, body) => {
      calls.push(["sweep", body]);
      return {
        status: 200,
        body: {
          ok: true,
          id: body.id,
          dryRun: true,
          send: false,
          result: {
            ok: true,
            asset: "sol",
            from: aliceSwap.solKeyPubkey,
            to: body.to,
            sweepLamports: "12029130",
            feeLamports: "5100",
          },
        },
      };
    },
  };

  const page = await loadPage({
    hash: "#token=polish-tok",
    navigator: {
      clipboard: {
        writeText: async (text) => {
          if (clipboardFail) throw new Error("clipboard blocked");
          copied.push(text);
        },
      },
    },
    fetch: F.router(routes),
  });

  await page.byId("sol-toggle").click();
  await page.flush();

  // 1. Plain-language role labels in swap list (no raw "alice" / "bob" pills)
  const listButtons = page.byId("sol-swap-list").all((n) => n.tag === "button");
  assert.match(textOf(listButtons[0]), /You give NOID/);
  assert.match(textOf(listButtons[1]), /You give SOL/);

  // 2. Auto-selected action from nextAction.kind: Alice sol_locked -> "claim"
  assert.equal(page.byId("sol-action-kind").value, "claim");

  // 3. Visible #sol-checks action bar (div, not collapsed details) with all 5 check buttons
  const checksBar = page.byId("sol-checks");
  assert.equal(checksBar.tag, "div");
  for (const id of ["sol-selftest-btn", "sol-tick-read-btn", "sol-tick-write-btn", "sol-status-btn", "sol-balance-btn"]) {
    assert.ok(page.byId(id), `#${id} must be present in #sol-checks`);
  }

  // 4. Live balance check populates #sol-balance-box with formatted SOL, USDC, and ATA frozen status
  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");
  await page.byId("sol-balance-btn").click();
  await page.flush();
  const balBox = page.byId("sol-balance-box");
  assert.ok(balBox);
  assert.match(textOf(balBox), /0\.01202913 SOL \(12029130 lamports\)/);
  assert.match(textOf(balBox), /25\.5 USDC/);
  assert.match(textOf(balBox), /FROZEN/);

  // 5. Sweep preview formats SOL + lamports cleanly
  page.byId("sol-sweep-asset").value = "sol";
  await page.byId("sol-sweep-asset").fire("change");
  page.byId("sol-sweep-to").value = TEST_BOB_SOL;
  await page.byId("sol-sweep-to").fire("input");
  await page.byId("sol-sweep-dryrun-btn").click();
  await page.flush();
  const swPrev = textOf(page.byId("sol-sweep-preview"));
  assert.match(swPrev, /0\.01202913 SOL \(12029130 lamports\)/);
  assert.match(swPrev, /0\.0000051 SOL \(5100 lamports\)/);

  // 6. Alice .bundle.json copy button copies to clipboard & shows read-only textarea inside collapsed <details> (and handles clipboard failure)
  assert.ok(page.byId("sol-copy-bundle-btn"));
  await page.byId("sol-copy-bundle-btn").click();
  await page.flush();
  assert.equal(copied.length, 1);
  assert.equal(copied[0], bundleText);
  assert.equal(page.byId("sol-bundle-export").tag, "details");
  assert.equal(page.byId("sol-bundle-export").open, false, "raw bundle JSON must start collapsed inside <details>");
  assert.equal(page.byId("sol-bundle-export-text").value, bundleText);

  clipboardFail = true;
  await page.byId("sol-copy-bundle-btn").click();
  await page.flush();
  assert.match(page.text("sol-notice-banner"), /Clipboard unavailable/i);
  assert.equal(page.byId("sol-bundle-export-text").value, bundleText);

  // 7. Switching to Bob: auto-selects claim_noid, hides bundle copy button, and renderFundNoidBox shows Bob text (precedence fix!)
  const listButtons2 = page.byId("sol-swap-list").all((n) => n.tag === "button");
  await listButtons2[1].click();
  await page.flush();
  assert.equal(page.byId("sol-action-kind").value, "claim_noid");
  assert.equal(page.byId("sol-copy-bundle-btn"), null);
  const fnText = textOf(page.byId("sol-fundnoid-card"));
  assert.match(fnText, /The other person sends the NOID from their own Parano1d wallet/);
  assert.doesNotMatch(fnText, /Send the NOID yourself/);
});

test("v0.5.0 UX leap: sub-view navigation, openSwap(id), missing-RPC inline prompt, and collapsed Advanced timing", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-ux-nav-");
  const sw1Path = path.join(tmpDir, "alice-nav-1.sol.json");
  const sw2Path = path.join(tmpDir, "bob-nav-2.sol.json");
  fs.writeFileSync(sw1Path, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created" })), "utf8");
  fs.writeFileSync(sw2Path, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "sol_locked", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  const sw1 = solOps.readSolSwapPublic(sw1Path);
  const sw2 = solOps.readSolSwapPublic(sw2Path);

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [sw1, sw2],
    count: 2,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_payout: ALICE_NOID } } }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/offers": () => ({ status: 200, body: { ok: true, offers: [] } }),
    "GET /api/sol/swaps/alice-nav-1": () => ({ status: 200, body: { ok: true, swap: sw1 } }),
    "GET /api/sol/swaps/bob-nav-2": () => ({ status: 200, body: { ok: true, swap: sw2 } }),
  };

  const page = await loadPage({ fetch: F.router(routes) });
  assert.equal(page.window.No1dSol, page.window.NoidSolPanel, "window.No1dSol aliases window.NoidSolPanel");

  // Direct jump via window.No1dSol.openSwap() with sol: prefix selects exact swap on Active swaps tab
  await page.window.No1dSol.openSwap("sol:bob-nav-2");
  await page.flush();
  assert.equal(page.byId("sol-root").hidden, false);
  assert.equal(page.window.No1dSol.getState().activeTab, "swaps");
  assert.equal(page.window.No1dSol.getState().selectedSwapId, "bob-nav-2");
  assert.equal(page.byId("sol-view-swaps").hidden, false);
  assert.equal(page.byId("sol-view-new").hidden, true);
  assert.equal(page.byId("sol-view-settings").hidden, true);
  assert.equal(page.byId("sol-tab-swaps").attrs["aria-selected"], "true");

  // Missing RPCs trigger inline prompt with 1-click jump to Network tab
  assert.ok(page.byId("sol-rpc-prompt"));
  assert.equal(textOf(page.byId("sol-rpc-prompt-btn")), "Set up Solana connection");
  assert.equal(textOf(page.byId("sol-tab-settings")), "Network");
  await page.byId("sol-rpc-prompt-btn").click();
  await page.flush();
  assert.equal(page.window.No1dSol.getState().activeTab, "settings");
  assert.equal(page.byId("sol-view-settings").hidden, false);
  assert.equal(page.byId("sol-view-swaps").hidden, true);
  assert.equal(page.byId("sol-tab-settings").attrs["aria-selected"], "true");

  // Switch to New Solana swap -> h_create & timelock tucked in collapsed <details id="sol-create-adv-timing">
  await page.byId("sol-tab-new").click();
  await page.flush();
  assert.equal(page.window.No1dSol.getState().activeTab, "new");
  assert.equal(page.byId("sol-view-new").hidden, false);
  assert.equal(page.byId("sol-view-swaps").hidden, true);
  const advTiming = page.byId("sol-create-adv-timing");
  assert.ok(advTiming && advTiming.tag === "details");
  assert.equal(advTiming.open, false);
  assert.ok(advTiming.contains(page.byId("sol-create-hcreate")));
  assert.ok(advTiming.contains(page.byId("sol-create-timelock")));

  // 1-click switch to Solana offers opens renderOfferScreen with sub-nav intact
  await page.byId("sol-tab-offers").click();
  await page.flush();
  assert.equal(page.window.No1dSol.getState().activeTab, "offers");
  assert.ok(page.byId("sol-offer-screen"));
  assert.equal(page.byId("sol-tab-offers").attrs["aria-selected"], "true");

  // 1-click switch back to Active swaps leaves offer screen cleanly
  await page.byId("sol-tab-swaps").click();
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null);
  assert.equal(page.window.No1dSol.getState().activeTab, "swaps");
  assert.equal(page.byId("sol-view-swaps").hidden, false);
});

test("v0.5.0 UX leap: 4-step stepper state mapping, human-readable countdown, and amber --due strictly on active move", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-ux-stepper-");
  const nowSec = Math.floor(Date.now() / 1000);
  const mkSwap = (id, opts) => {
    const p = path.join(tmpDir, `${id}.sol.json`);
    const raw = makeSolSwapJson({ profile: "sol-devnet", asset: "sol", timelock: nowSec + 2520, ...opts });
    if (opts.noidFundedFinal) raw.noid_funded_final = true;
    if (opts.selftest) raw.client_r_selftest = { ok: true, auth_version: "R-v1" };
    if (opts.revealed) raw.revealed_secret_hex = "ee".repeat(32);
    fs.writeFileSync(p, JSON.stringify(raw), "utf8");
    return solOps.readSolSwapPublic(p);
  };

  const swaps = [
    mkSwap("s-created", { role: "alice", phase: "created" }),
    mkSwap("s-funded", { role: "bob", phase: "noid_funded", noidFundedFinal: true, selftest: true, solKeyPubkey: TEST_BOB_SOL }),
    mkSwap("s-locked", { role: "alice", phase: "sol_locked" }),
    mkSwap("s-claimed", { role: "bob", phase: "sol_claimed", revealed: true, solKeyPubkey: TEST_BOB_SOL }),
    mkSwap("s-settled", { role: "alice", phase: "settled" }),
    mkSwap("s-refunded", { role: "bob", phase: "refunded", solKeyPubkey: TEST_BOB_SOL }),
    mkSwap("s-aborted", { role: "alice", phase: "aborted" }),
    mkSwap("s-lost", { role: "bob", phase: "lost", solKeyPubkey: TEST_BOB_SOL }),
    mkSwap("s-waiting", { role: "bob", phase: "sol_locked", solKeyPubkey: TEST_BOB_SOL }),
  ];

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps,
    count: swaps.length,
    programMode: false,
  };

  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    ...Object.fromEntries(swaps.map((s) => [`GET /api/sol/swaps/${s.id}`, () => ({ status: 200, body: { ok: true, swap: s } })])),
  };

  const page = await loadPage({ fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("s-created");
  await page.flush();

  const stepStates = () =>
    page.byId("sol-stepper").all((n) => n.tag === "li").map((li) => li.attrs["data-state"]);
  const stepLabels = () =>
    page.byId("sol-stepper").all((n) => n.tag === "li").map((li) => textOf(li));

  assert.deepEqual(stepLabels().map((s) => s.replace(/\s+/g, " ").trim()), [
    "1. Setup & Verify",
    "2. Fund & Lock",
    "3. Finalize & Reveal",
    "4. Claim & Sweep",
  ]);

  // Phase -> expected 4-step states
  const expectedMap = [
    ["s-created", ["current", "pending", "pending", "pending"], true],
    ["s-funded", ["done", "current", "pending", "pending"], true],
    ["s-locked", ["done", "done", "current", "pending"], true],
    ["s-claimed", ["done", "done", "done", "current"], true],
    ["s-settled", ["done", "done", "done", "done"], false],
    ["s-refunded", ["done", "done", "done", "done"], false],
    ["s-aborted", ["done", "skipped", "skipped", "skipped"], false],
    ["s-lost", ["done", "done", "done", "halted"], false],
    ["s-waiting", ["done", "done", "current", "pending"], false],
  ];

  for (const [id, states, expectDue] of expectedMap) {
    await page.window.No1dSol.openSwap(id);
    await page.flush();
    assert.deepEqual(stepStates(), states, `stepper states for ${id}`);
    const dueBtns = page.byId("sol-inspector").all((n) => n.tag === "button" && n.classList.contains("sol-btn-due"));
    if (expectDue) {
      assert.equal(dueBtns.length, 1, `${id} should have exactly 1 amber --due primary button`);
    } else {
      assert.equal(dueBtns.length, 0, `${id} (not your move) must have 0 amber --due buttons`);
    }
  }

  // Human-readable countdown shown for active swap (never raw Unix timestamp on main stage)
  await page.window.No1dSol.openSwap("s-locked");
  await page.flush();
  assert.match(textOf(page.byId("sol-deadline-countdown")), /~\d+ min left/);

  // Neutral create submit button never uses amber .sol-btn-due
  assert.equal(page.byId("sol-create-submit").classList.contains("sol-btn-due"), false);
  assert.equal(page.byId("sol-create-submit").classList.contains("sol-btn-primary"), true);
});

test("v0.5.0 UX leap: collapsed Details & Advanced, CSP-safe QR rendering/fallback, structured Sweep card, and zero dev jargon on primary stage", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-ux-qr-");
  const swPath = path.join(tmpDir, "alice-usdc-qr.sol.json");
  fs.writeFileSync(swPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-mainnet", asset: "usdc", phase: "created" })), "utf8");
  const sw = solOps.readSolSwapPublic(swPath);

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [sw],
    count: 1,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: "https://noid2.example" } } }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/alice-usdc-qr": () => ({ status: 200, body: { ok: true, swap: sw } }),
    "POST /api/sol/swaps/balance": () => ({
      status: 200,
      body: {
        ok: true,
        id: sw.id,
        address: sw.solKeyPubkey,
        asset: "usdc",
        balance: {
          address: sw.solKeyPubkey,
          solLamports: "5000000",
          sol: "0.005",
          token: { asset: "usdc", symbol: "USDC", exists: true, amount: "25", isFrozen: false },
          warnings: [],
        },
      },
    }),
  };

  // 1. Without window.No1dQr -> graceful no-op (no QR boxes rendered)
  const pageNoQr = await loadPage({
    fetch: F.router(routes),
    patch: (sandbox) => {
      delete sandbox.No1dQr;
    },
  });
  await pageNoQr.window.No1dSol.openSwap(sw.id);
  await pageNoQr.flush();
  assert.equal(pageNoQr.byId("sol-qr-sol-address"), null);
  assert.equal(pageNoQr.byId("sol-qr-noid-root"), null);

  // 2. With window.No1dQr.renderSvgElement (using real ui/app/lib/qr.js when present, or mock fallback) -> renders CSP-safe SVG QR toggles
  const qrLibPath = path.join(APP, "lib", "qr.js");
  const realQr = fs.existsSync(qrLibPath) ? require(qrLibPath) : null;
  const qrRendered = [];
  const page = await loadPage({
    fetch: F.router(routes),
    patch: (sandbox) => {
      sandbox.No1dQr = {
        renderSvgElement: (val, opts) => {
          qrRendered.push(val);
          if (realQr && typeof realQr.renderSvgElement === "function") {
            return realQr.renderSvgElement(sandbox.document, val, opts);
          }
          const svg = sandbox.document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 21 21");
          svg.setAttribute("data-qr-value", val);
          return svg;
        },
      };
    },
  });
  await page.window.No1dSol.openSwap(sw.id);
  await page.flush();

  const solQr = page.byId("sol-qr-sol-address");
  const noidQr = page.byId("sol-qr-noid-root");
  assert.ok(solQr && solQr.tag === "details");
  assert.ok(noidQr && noidQr.tag === "details");
  assert.equal(solQr.open, false, "Alice receiving address QR starts collapsed");
  assert.equal(noidQr.open, true, "Active Alice NOID deposit QR expands by default");
  assert.match(textOf(noidQr), /Send exact amount: 10 NOID/);
  assert.match(textOf(noidQr), /QR encodes address only — enter exact amount in your wallet/);
  const solSvgs = solQr.all((n) => n.tag === "svg");
  const noidSvgs = noidQr.all((n) => n.tag === "svg");
  assert.equal(solSvgs.length, 1);
  assert.equal(noidSvgs.length, 1);
  assert.equal(solSvgs[0].attrs.style, undefined, "QR SVG must be strictly CSP-safe (no inline style)");
  assert.equal(noidSvgs[0].attrs.style, undefined, "QR SVG must be strictly CSP-safe (no inline style)");
  assert.ok(qrRendered.includes(sw.solKeyPubkey));
  assert.ok(qrRendered.includes(TEST_CONTRACT_ROOT));

  // 3. Details & Advanced collapsed by default and houses #sol-log & advanced knobs
  const details = page.byId("sol-details-advanced");
  assert.ok(details && details.tag === "details");
  assert.equal(details.open, false);
  assert.ok(details.contains(page.byId("sol-log")));
  assert.ok(details.contains(page.byId("sol-selftest-btn")));
  assert.ok(details.contains(page.byId("sol-tick-read-btn")));
  assert.ok(details.contains(page.byId("sol-status-btn")));
  assert.ok(details.contains(page.byId("sol-op-priority-fee")));
  assert.ok(details.contains(page.byId("sol-op-max-priority-fee")));
  assert.ok(details.contains(page.byId("sol-inspector-key-warn")));

  // 4. Consolidated single alert strip carries Mainnet + USDC freeze + key backup without raw desktop/tools/recovery.js
  const alertsText = textOf(page.byId("sol-stage-alerts"));
  assert.match(alertsText, /Mainnet active/);
  assert.match(alertsText, /Circle/);
  assert.match(alertsText, /Back up this swap's Solana key file from your app data folder/);
  assert.doesNotMatch(alertsText, /desktop\/tools\/recovery\.js/);

  // 5. Structured Sweep Review & Confirm card exists with Asset, Destination, Estimated fee/rent, and safety guard
  const sweepCard = page.byId("sol-sweep-review-card");
  assert.ok(sweepCard);
  assert.match(textOf(sweepCard), /Review and confirm/);
  assert.match(textOf(sweepCard), /Estimated fee \/ rent reclaim/);
  assert.equal(page.byId("sol-sweep-send-btn").classList.contains("sol-btn-danger"), true);

  // 6. Balance box uses plain-language "Token account status" and primary stage has ZERO dev jargon
  await page.byId("sol-balance-btn").click();
  await page.flush();
  const balText = textOf(page.byId("sol-balance-box"));
  assert.match(balText, /Token account status/);
  assert.doesNotMatch(balText, /ATA Frozen Status/i);

  // Collect all primary-stage text (every child of #sol-inspector EXCEPT collapsed #sol-details-advanced)
  const primaryText = page
    .byId("sol-inspector")
    .children.filter((c) => c.attrs && c.attrs.id !== "sol-details-advanced")
    .map(textOf)
    .join(" ");
  assert.doesNotMatch(primaryText, /ATA Frozen Status|--wallet-path|amount_micronoid|contract_root|claim_noid|desktop\/tools\/recovery\.js/i);
});

test("v0.5.0 Track 1 audit regressions (H-2, M-2, L-2): openSwap clears stale swap & skips error fallback, sweep to resets, manual CTA label matches action, offers fail closed before capabilities load, and QR folds are swap-scoped", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-audit-reg-");
  const swAPath = path.join(tmpDir, "alice-a.sol.json");
  const swBPath = path.join(tmpDir, "bob-b.sol.json");
  const swAContractRoot = noidAddress(0xa1);
  const swBContractRoot = noidAddress(0xb2);
  const rawA = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "sol_locked", solKeyPubkey: TEST_ALICE_SOL });
  rawA.public.contract_root = swAContractRoot;
  const rawB = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL });
  rawB.public.contract_root = swBContractRoot;
  fs.writeFileSync(swAPath, JSON.stringify(rawA), "utf8");
  fs.writeFileSync(swBPath, JSON.stringify(rawB), "utf8");
  const swA = solOps.readSolSwapPublic(swAPath);
  const swB = solOps.readSolSwapPublic(swBPath);

  const errorEntry = { id: "corrupt-0", error: "Corrupt swap file" };
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [errorEntry, swA, swB],
    count: 3,
    programMode: false,
  };

  let resolveUnknownDetail = null;
  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/alice-a": () => ({ status: 200, body: { ok: true, swap: swA } }),
    "GET /api/sol/swaps/bob-b": () => ({ status: 200, body: { ok: true, swap: swB } }),
    "GET /api/sol/swaps/unloaded-c": () =>
      new Promise((resolve) => {
        resolveUnknownDetail = () => resolve({ status: 404, body: { ok: false, error: "Swap not found" } });
      }),
  };

  const page = await loadPage({
    hash: "#token=reg-tok",
    fetch: F.router(routes),
    patch: (sandbox) => {
      sandbox.No1dQr = {
        renderSvgElement: (val) => {
          const svg = sandbox.document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 21 21");
          svg.setAttribute("data-qr-value", val);
          return svg;
        },
      };
    },
  });

  // Open Swap A
  await page.window.No1dSol.openSwap("alice-a");
  await page.flush();
  assert.equal(page.window.No1dSol.getState().selectedSwapId, "alice-a");
  assert.equal(page.text("sol-deposit-address"), TEST_ALICE_SOL);
  assert.equal(page.text("sol-fundnoid-root"), swAContractRoot);

  // M-2: Main-stage CTA matches selected manual action (#sol-action-kind)
  assert.equal(page.byId("sol-action-kind").value, "claim");
  assert.equal(page.text("sol-review-open-btn"), "Review & Claim 0.1 SOL");
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-due"), true);

  page.byId("sol-action-kind").value = "refund";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.text("sol-review-open-btn"), "Review & Refund SOL/SPL");
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-due"), false);
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-danger"), true);

  page.byId("sol-action-kind").value = "close";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.text("sol-review-open-btn"), "Review & Close Escrow");
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-danger"), true);

  page.byId("sol-action-kind").value = "claim";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.text("sol-review-open-btn"), "Review & Claim 0.1 SOL");
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-due"), true);

  // L-2 (QR fold swap scoping): independent per-swap toggle state alongside active-deposit default open
  const qrA = page.byId("sol-qr-sol-address");
  assert.ok(qrA);
  assert.equal(qrA.open, false, "receiving address QR starts collapsed on Swap A");
  qrA.open = true;
  await qrA.fire("toggle");

  // H-2 (sweepForm.to reset): fill sweep destination on Swap A, then switch to Swap B -> must clear!
  page.byId("sol-sweep-to").value = TEST_BOB_SOL;
  await page.byId("sol-sweep-to").fire("input");
  assert.equal(page.byId("sol-sweep-to").value, TEST_BOB_SOL);

  await page.window.No1dSol.openSwap("bob-b");
  await page.flush();
  assert.equal(page.window.No1dSol.getState().selectedSwapId, "bob-b");
  assert.equal(page.byId("sol-sweep-to").value, "", "H-2: sweep destination address must reset on swap switch");
  const qrB = page.byId("sol-qr-sol-address");
  assert.equal(qrB.open, true, "Active Bob deposit QR on Swap B expands by default");
  qrB.open = false;
  await qrB.fire("toggle");
  assert.equal(qrB.open, false);

  await page.window.No1dSol.openSwap("alice-a");
  await page.flush();
  assert.equal(page.byId("sol-qr-sol-address").open, true, "L-2: closing Swap B QR must NOT close Swap A QR (per-swap toggle remembered)");

  await page.window.No1dSol.openSwap("bob-b");
  await page.flush();
  assert.equal(page.byId("sol-qr-sol-address").open, false, "L-2: Swap B remembers user closed its QR fold");

  // H-2 (stale selectedSwap cleared immediately on openSwap(unloaded) + catch fallback skips error entry)
  const pendingOpen = page.window.No1dSol.openSwap("unloaded-c");
  assert.equal(page.window.No1dSol.getState().selectedSwap, null, "H-2: openSwap for unknown/unloaded ID must immediately clear stale selectedSwap");
  assert.equal(page.byId("sol-deposit-address"), null, "H-2: previous swap deposit address must never flash during load");
  assert.equal(page.byId("sol-fundnoid-root"), null, "H-2: previous swap contract root must never flash during load");

  assert.ok(resolveUnknownDetail, "loadSwapDetail request started for unloaded-c");
  resolveUnknownDetail();
  await pendingOpen;
  await page.flush();
  assert.equal(page.window.No1dSol.getState().selectedSwapId, "alice-a", "H-2: fallback skips ui.swaps[0] error entry and picks firstValid");
  assert.equal(page.window.No1dSol.getState().selectedSwap.id, "alice-a");

  // L-2: Offers screen fails closed while capabilities === null (before /api/sol/state finishes loading)
  let resolveCaps = null;
  const offerId = "f".repeat(32);
  const offerEntry = {
    offer: offerId,
    chain: "solana",
    network: "mainnet",
    asset: "SOL",
    noid_amount: "10",
    amount: "0.5",
    bob_sol: TEST_BOB_SOL,
    bob_noid: BOB_NOID,
    swap_name: "offer-ffffffffffff",
    key_ready: true,
    folder: `sol-offers/${offerId}`,
    refund: "Solana: about 1 hour.",
    created_at: 1800000000,
    posted: null,
  };
  const pageOfferSlow = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_payout: BOB_NOID } } }),
      "GET /api/sol/offers": () => ({ status: 200, body: { ok: true, offers: [offerEntry] } }),
      "GET /api/sol/state": () =>
        new Promise((resolve) => {
          resolveCaps = () =>
            resolve({
              status: 200,
              body: { ok: true, solDirConfigured: true, mainnetBlocked: false, passphraseStatus: { ready: true }, swaps: [] },
            });
        }),
    }),
  });

  const openOfferPromise = pageOfferSlow.window.No1dSol.openOffer("sol");
  // Flush microtasks so GET /api/sol/offers resolves while GET /api/sol/state is still pending (capabilities === null)
  await pageOfferSlow.flush();
  assert.equal(pageOfferSlow.window.No1dSol.getState().capabilities, null);
  assert.equal(pageOfferSlow.byId("sol-offer-prepare").disabled, true, "L-2: #sol-offer-prepare must fail closed while capabilities === null");
  // Trigger a re-render (coin toggle) while /api/sol/state is still pending so loaded offer cards render with capabilities === null
  await pageOfferSlow.byId("sol-offer-coin-usdc").click();
  await pageOfferSlow.flush();
  assert.equal(pageOfferSlow.window.No1dSol.getState().capabilities, null);
  assert.equal(pageOfferSlow.byId("sol-offer-prepare").disabled, true, "L-2: #sol-offer-prepare stays disabled while capabilities === null");
  assert.equal(pageOfferSlow.byId(`sol-offer-sweep-check-${offerId}`).disabled, true, "L-2: offer sweep check must fail closed while capabilities === null");
  assert.equal(pageOfferSlow.byId(`sol-offer-sweep-send-${offerId}`).disabled, true, "L-2: offer sweep send must fail closed while capabilities === null");

  // Once capabilities resolve with mainnetBlocked: false, buttons unlock
  resolveCaps();
  await openOfferPromise;
  await pageOfferSlow.flush();
  assert.equal(pageOfferSlow.byId("sol-offer-prepare").disabled, false);
  assert.equal(pageOfferSlow.byId(`sol-offer-sweep-check-${offerId}`).disabled, false);
});

test("v0.5.0 Track 2C: live Deposit & Rent Readiness calculator renders Deposit ready, shortfall, itemized breakdown, RPC error, terminal omission, and clears cleanly on swap switch", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-deposit-plan-ui-");
  const readyPath = path.join(tmpDir, "dp-ready-bob.sol.json");
  const shortPath = path.join(tmpDir, "dp-short-bob.sol.json");
  const donePath = path.join(tmpDir, "dp-settled.sol.json");
  fs.writeFileSync(readyPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  fs.writeFileSync(shortPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  fs.writeFileSync(donePath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "settled", solKeyPubkey: TEST_ALICE_SOL })), "utf8");

  const swReady = solOps.readSolSwapPublic(readyPath);
  const swShort = solOps.readSolSwapPublic(shortPath);
  const swDone = solOps.readSolSwapPublic(donePath);

  const planCalls = [];
  let failPlan = false;
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swReady, swShort, swDone],
    count: 3,
    programMode: false,
  };

  const routes = {
    "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
    "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
    "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/dp-ready-bob": () => ({ status: 200, body: { ok: true, swap: swReady } }),
    "GET /api/sol/swaps/dp-short-bob": () => ({ status: 200, body: { ok: true, swap: swShort } }),
    "GET /api/sol/swaps/dp-settled": () => ({ status: 200, body: { ok: true, swap: swDone } }),
    "POST /api/sol/swaps/deposit-plan": (_u, body) => {
      planCalls.push(body);
      if (failPlan) {
        return { status: 502, body: { ok: false, error: "Solana RPC unreachable" } };
      }
      if (body.id === "dp-ready-bob") {
        return {
          status: 200,
          body: {
            ok: true,
            plan: {
              ready: true,
              deposit_address: TEST_BOB_SOL,
              asset: "usdc",
              role: "bob",
              cluster: "devnet",
              sol_required_lamports: "5413200",
              sol_required_sol: "0.0054132",
              sol_balance_lamports: "10000000",
              sol_balance_sol: "0.01",
              sol_shortfall_lamports: "0",
              sol_shortfall_sol: "0",
              token_required_units: "25000000",
              token_required_display: "25",
              token_balance_units: "25000000",
              token_balance_display: "25",
              token_shortfall_units: "0",
              token_shortfall_display: "0",
              breakdown: [
                { label: "Escrow rent", lamports: "2477520", sol: "0.00247752" },
                { label: "Token account rent", lamports: "2039280", sol: "0.00203928" },
                { label: "Network fee", lamports: "5520", sol: "0.00000552" },
                { label: "Rent-exemption buffer", lamports: "890880", sol: "0.00089088" },
              ],
              checked_at: "2026-12-06T17:00:00Z",
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          plan: {
            ready: false,
            deposit_address: TEST_BOB_SOL,
            asset: "usdc",
            role: "bob",
            cluster: "devnet",
            sol_required_lamports: "5413200",
            sol_required_sol: "0.0054132",
            sol_balance_lamports: "913200",
            sol_balance_sol: "0.0009132",
            sol_shortfall_lamports: "4500000",
            sol_shortfall_sol: "0.0045",
            token_required_units: "25000000",
            token_required_display: "25",
            token_balance_units: "0",
            token_balance_display: "0",
            token_shortfall_units: "25000000",
            token_shortfall_display: "25",
            breakdown: [
              { label: "Escrow rent", lamports: "2477520", sol: "0.00247752" },
              { label: "Token account rent", lamports: "2039280", sol: "0.00203928" },
              { label: "Network fee", lamports: "5520", sol: "0.00000552" },
              { label: "Rent-exemption buffer", lamports: "890880", sol: "0.00089088" },
            ],
            checked_at: "2026-12-06T17:01:00Z",
          },
        },
      };
    },
  };

  const page = await loadPage({ hash: "#token=dp-tok", fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("dp-ready-bob");
  await page.flush();

  assert.ok(page.byId("sol-deposit-plan-card"), "#sol-deposit-plan-card renders on active swap");
  assert.match(textOf(page.byId("sol-deposit-plan-card")), /Solana deposit check/);
  assert.ok(page.byId("sol-deposit-plan-btn"), "#sol-deposit-plan-btn renders on active swap");
  assert.equal(textOf(page.byId("sol-deposit-plan-btn")), "Check balance & fees");
  assert.equal(page.byId("sol-deposit-plan-btn").classList.contains("sol-btn-due"), false, "never steals amber --due");

  // Missing RPC shows inline error cleanly without firing POST
  page.byId("sol-profile-select").value = "sol-devnet";
  await page.byId("sol-profile-select").fire("change");
  page.byId("sol-rpc-primary").value = "";
  await page.byId("sol-rpc-primary").fire("input");
  await page.byId("sol-deposit-plan-btn").click();
  await page.flush();
  assert.equal(planCalls.length, 0);
  assert.match(textOf(page.byId("sol-deposit-plan-error")), /Solana RPC URL is required/i);

  // Configure RPC + single-RPC (devnet) + priority fees and run deposit plan check -> Deposit ready + itemized breakdown
  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");
  page.byId("sol-allow-single-rpc").checked = true;
  await page.byId("sol-allow-single-rpc").fire("change");
  page.byId("sol-op-priority-fee").value = "10000";
  await page.byId("sol-op-priority-fee").fire("input");
  page.byId("sol-op-max-priority-fee").value = "50000";
  await page.byId("sol-op-max-priority-fee").fire("input");

  await page.byId("sol-deposit-plan-btn").click();
  await page.flush();
  assert.equal(planCalls.length, 1);
  assert.equal(planCalls[0].id, "dp-ready-bob");
  assert.equal(planCalls[0].sol_rpc, "https://api.devnet.solana.com");
  assert.equal("sol_rpc_2" in planCalls[0], false, "blank optional sol_rpc_2 must be omitted");
  assert.equal(planCalls[0].allow_single_rpc, true);
  assert.equal(planCalls[0].priority_fee, "10000");
  assert.equal(planCalls[0].max_priority_fee, "50000");

  assert.equal(textOf(page.byId("sol-deposit-plan-status")), "Deposit ready ✓");
  assert.equal(page.byId("sol-deposit-plan-status").classList.contains("ok"), true);
  assert.equal(page.byId("sol-deposit-plan-shortfall"), null);
  const breakdownText = textOf(page.byId("sol-deposit-plan-breakdown"));
  assert.match(breakdownText, /Escrow rent/);
  assert.match(breakdownText, /0\.00247752 SOL/);
  assert.match(breakdownText, /Token account rent/);
  assert.match(breakdownText, /0\.00203928 SOL/);
  assert.match(breakdownText, /Network fee/);
  assert.match(breakdownText, /Rent-exemption buffer/);

  // Switching to Swap B immediately clears Swap A's deposit plan!
  await page.window.No1dSol.openSwap("dp-short-bob");
  await page.flush();
  assert.equal(page.byId("sol-deposit-plan-status"), null, "Swap A plan must not flash on Swap B");
  assert.equal(page.byId("sol-deposit-plan-breakdown"), null, "Swap A breakdown must clear on switch");

  // Check deposit plan on Swap B -> renders Shortfall with exact missing SOL & USDC
  await page.byId("sol-deposit-plan-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-deposit-plan-status")), "Shortfall");
  assert.equal(page.byId("sol-deposit-plan-status").classList.contains("warn"), true);
  const shortText = textOf(page.byId("sol-deposit-plan-shortfall"));
  assert.match(shortText, /0\.0045 SOL/);
  assert.match(shortText, /25 USDC/);
  assert.ok(page.byId("sol-deposit-plan-breakdown"));

  // RPC failure renders clean inline error
  failPlan = true;
  await page.byId("sol-deposit-plan-btn").click();
  await page.flush();
  assert.match(textOf(page.byId("sol-deposit-plan-error")), /Solana RPC unreachable/);

  // Terminal swap hides Deposit & Rent Readiness card cleanly
  await page.window.No1dSol.openSwap("dp-settled");
  await page.flush();
  assert.equal(page.byId("sol-deposit-plan-card"), null);
});

test("v0.5.0 Track 2C: Solana Autopilot arm/disarm/needs_you/clear flow, optional auto_sweep, swap-switch reset, and mainnetBlocked guard", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-ap-ui-");
  const bobPath = path.join(tmpDir, "ap-bob-usdc.sol.json");
  const alicePath = path.join(tmpDir, "ap-alice-sol.sol.json");
  const mainPath = path.join(tmpDir, "ap-main-blocked.sol.json");
  fs.writeFileSync(bobPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  fs.writeFileSync(alicePath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created", solKeyPubkey: TEST_ALICE_SOL })), "utf8");
  fs.writeFileSync(mainPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-mainnet", asset: "sol", phase: "noid_funded", solKeyPubkey: TEST_BOB_SOL })), "utf8");

  const swBob = solOps.readSolSwapPublic(bobPath);
  const swAlice = solOps.readSolSwapPublic(alicePath);
  const swMain = solOps.readSolSwapPublic(mainPath);

  const bobStmts = [
    { id: "stay_on", text: "This computer stays on and awake until the swap is over." },
    { id: "no_manual_steps", text: "No step of this swap is sent by hand outside No1d Swap while Solana autopilot is on." },
    { id: "spl_freeze_risk", text: "I understand that while the Solana escrow program has no admin key, the token issuer holds freeze authority on USDC and can freeze token accounts mid-swap." },
  ];
  const aliceStmts = [
    { id: "stay_on", text: "This computer stays on and awake until the swap is over." },
    { id: "no_manual_steps", text: "No step of this swap is sent by hand outside No1d Swap while Solana autopilot is on." },
  ];

  const apState = {
    "ap-bob-usdc": {
      armed: false,
      valid: false,
      invalid_reason: null,
      needs_you: false,
      needs_you_reason: null,
      auto_sweep: false,
      sweep_to: null,
      last_tick_at: null,
      last_step: null,
      last_error: null,
      statements_required: bobStmts,
      expected_typed: "25 USDC",
    },
    "ap-alice-sol": {
      armed: true,
      valid: true,
      invalid_reason: null,
      needs_you: true,
      needs_you_reason: "Broadcast timed out — verify on-chain before continuing.",
      auto_sweep: false,
      sweep_to: null,
      last_tick_at: 1735000100,
      last_step: "claim_noid",
      last_error: "HTTP 504 timeout",
      statements_required: aliceStmts,
      expected_typed: "10 NOID",
    },
    "ap-main-blocked": {
      armed: false,
      valid: false,
      invalid_reason: "Swap terms changed since approval — autopilot invalidated",
      needs_you: false,
      needs_you_reason: null,
      auto_sweep: false,
      sweep_to: null,
      last_tick_at: null,
      last_step: null,
      last_error: null,
      statements_required: aliceStmts,
      expected_typed: "0.1 SOL",
    },
  };

  const apCalls = [];
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swBob, swAlice],
    count: 2,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_payout: ALICE_NOID } } }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/ap-bob-usdc": () => ({ status: 200, body: { ok: true, swap: swBob } }),
    "GET /api/sol/swaps/ap-alice-sol": () => ({ status: 200, body: { ok: true, swap: swAlice } }),
    "GET /api/sol/swaps/ap-bob-usdc/autopilot": () => ({ status: 200, body: { ok: true, autopilot: apState["ap-bob-usdc"] } }),
    "GET /api/sol/swaps/ap-alice-sol/autopilot": () => ({ status: 200, body: { ok: true, autopilot: apState["ap-alice-sol"] } }),
    "POST /api/sol/swaps/autopilot/arm": (_u, body) => {
      apCalls.push(["arm", body]);
      apState[body.id] = {
        ...apState[body.id],
        armed: true,
        valid: true,
        invalid_reason: null,
        needs_you: false,
        needs_you_reason: null,
        auto_sweep: Boolean(body.auto_sweep),
        sweep_to: body.auto_sweep ? body.sweep_to : null,
        last_step: "armed",
      };
      return { status: 200, body: { ok: true, autopilot: apState[body.id] } };
    },
    "POST /api/sol/swaps/autopilot/disarm": (_u, body) => {
      apCalls.push(["disarm", body]);
      apState[body.id] = { ...apState[body.id], armed: false, valid: false, last_step: "disarmed" };
      return { status: 200, body: { ok: true, autopilot: apState[body.id] } };
    },
    "POST /api/sol/swaps/autopilot/clear-needs-you": (_u, body) => {
      apCalls.push(["clear", body]);
      apState[body.id] = { ...apState[body.id], needs_you: false, needs_you_reason: null, last_error: null };
      return { status: 200, body: { ok: true, autopilot: apState[body.id] } };
    },
  };

  const page = await loadPage({ hash: "#token=ap-tok", fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("ap-bob-usdc");
  await page.flush();

  // 1. Unarmed swap renders Manual mode + setup form + all inputs pass security scan
  assert.ok(page.byId("sol-autopilot-card"));
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Manual mode");
  assert.ok(page.byId("sol-autopilot-setup"));
  assert.match(textOf(page.byId("sol-ap-expected")), /25 USDC/);
  assert.equal(page.byId("sol-autopilot-arm-btn").disabled, true);
  assert.equal(page.byId("sol-ap-sweep-to").disabled, true);
  for (const c of page.byId("sol-root").all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select")) {
    const sig = `${c.attrs.type || ""} ${c.attrs.id || ""} ${c.attrs.name || ""} ${c.attrs.placeholder || ""}`;
    assert.doesNotMatch(sig, /pass(word|phrase)?|secret|recovery|mnemonic|seed|private|invite|\bkey\b|token/i, sig);
  }
  for (const lbl of page.byId("sol-root").all((n) => n.tag === "label")) {
    assert.doesNotMatch(textOf(lbl), /passphrase|recovery code|private key|invite secret|master secret/i, textOf(lbl));
  }

  // Fill statements + typed amount + auto_sweep, then test swap-switch reset before arming
  for (const st of bobStmts) {
    const cb = page.byId(`sol-ap-stmt-${st.id}`);
    cb.checked = true;
    await cb.fire("change");
  }
  assert.equal(page.byId("sol-autopilot-arm-btn").disabled, true, "arm stays disabled while typed amount is empty");
  page.byId("sol-ap-typed").value = "25 USDC";
  await page.byId("sol-ap-typed").fire("input");
  assert.equal(page.byId("sol-autopilot-arm-btn").disabled, false);

  page.byId("sol-ap-autosweep").checked = true;
  await page.byId("sol-ap-autosweep").fire("change");
  assert.equal(page.byId("sol-ap-sweep-to").disabled, false, "checking auto_sweep enables #sol-ap-sweep-to");
  assert.equal(page.byId("sol-autopilot-arm-btn").disabled, true, "arm disabled until sweep_to destination is entered");
  page.byId("sol-ap-sweep-to").value = TEST_ALICE_SOL;
  await page.byId("sol-ap-sweep-to").fire("input");
  assert.equal(page.byId("sol-autopilot-arm-btn").disabled, false);

  // Switch to ap-alice-sol: shows Needs attention + clear button, maps claim_noid cleanly (zero dev jargon!)
  await page.window.No1dSol.openSwap("ap-alice-sol");
  await page.flush();
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Needs attention");
  assert.match(textOf(page.byId("sol-autopilot-needs-you")), /Broadcast timed out/);
  assert.match(textOf(page.byId("sol-autopilot-card")), /Claimed NOID/);
  assert.doesNotMatch(textOf(page.byId("sol-autopilot-card")), /claim_noid/, "raw step key must not leak to primary stage");

  // Clear needs_you -> POST /api/sol/swaps/autopilot/clear-needs-you -> switches to Autopilot ON
  await page.byId("sol-autopilot-clear-btn").click();
  await page.flush();
  assert.deepEqual(apCalls.at(-1), ["clear", { id: "ap-alice-sol" }]);
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Autopilot ON");
  assert.equal(page.byId("sol-autopilot-needs-you"), null);

  // Disarm -> POST /api/sol/swaps/autopilot/disarm -> back to Manual mode
  await page.byId("sol-autopilot-disarm-btn").click();
  await page.flush();
  assert.deepEqual(apCalls.at(-1), ["disarm", { id: "ap-alice-sol" }]);
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Manual mode");

  // Switch back to ap-bob-usdc -> previous form inputs were cleanly reset!
  await page.window.No1dSol.openSwap("ap-bob-usdc");
  await page.flush();
  assert.equal(page.byId("sol-ap-typed").value, "", "typed amount must reset on swap switch");
  assert.equal(page.byId("sol-ap-autosweep").checked, false, "auto_sweep must reset on swap switch");
  assert.equal(page.byId("sol-ap-sweep-to").value, "", "sweep_to must reset on swap switch");
  assert.equal(page.byId("sol-ap-sweep-to").disabled, true);

  // Configure devnet RPC and arm with auto_sweep -> POST /api/sol/swaps/autopilot/arm
  page.byId("sol-profile-select").value = "sol-devnet";
  await page.byId("sol-profile-select").fire("change");
  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");
  for (const st of bobStmts) {
    const cb = page.byId(`sol-ap-stmt-${st.id}`);
    cb.checked = true;
    await cb.fire("change");
  }
  page.byId("sol-ap-typed").value = "25 USDC";
  await page.byId("sol-ap-typed").fire("input");
  page.byId("sol-ap-autosweep").checked = true;
  await page.byId("sol-ap-autosweep").fire("change");
  page.byId("sol-ap-sweep-to").value = TEST_ALICE_SOL;
  await page.byId("sol-ap-sweep-to").fire("input");

  await page.byId("sol-autopilot-arm-btn").click();
  await page.flush();
  const [armTag, armBody] = apCalls.at(-1);
  assert.equal(armTag, "arm");
  assert.equal(armBody.id, "ap-bob-usdc");
  assert.deepEqual(armBody.statements, { stay_on: true, no_manual_steps: true, spl_freeze_risk: true });
  assert.equal(armBody.typed_amount, "25 USDC");
  assert.equal(armBody.auto_sweep, true);
  assert.equal(armBody.sweep_to, TEST_ALICE_SOL);
  assert.equal(armBody.sol_rpc, "https://api.devnet.solana.com");
  assert.equal(armBody.noid_rpc, "http://127.0.0.1:9601");
  assert.equal("sol_rpc_2" in armBody, false, "blank optional sol_rpc_2 must be omitted");
  assert.equal("noid_rpc_2" in armBody, false, "blank optional noid_rpc_2 must be omitted");
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Autopilot ON");
  assert.match(textOf(page.byId("sol-autopilot-card")), new RegExp(TEST_ALICE_SOL));
  assert.ok(page.byId("sol-autopilot-disarm-btn"));

  // Mainnet fail-closed guard + Autopilot stopped (invalid_reason) display
  const blockedPage = await loadPage({
    hash: "#token=ap-blocked",
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1 } } }),
      "GET /api/sol/state": () => ({
        status: 200,
        body: {
          ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
          mainnetBlocked: true,
          solDirConfigured: true,
          swaps: [swMain],
          count: 1,
        },
      }),
      "GET /api/sol/swaps/ap-main-blocked": () => ({ status: 200, body: { ok: true, swap: swMain } }),
      "GET /api/sol/swaps/ap-main-blocked/autopilot": () => ({ status: 200, body: { ok: true, autopilot: apState["ap-main-blocked"] } }),
    }),
  });
  await blockedPage.window.No1dSol.openSwap("ap-main-blocked");
  await blockedPage.flush();
  assert.equal(textOf(blockedPage.byId("sol-autopilot-status")), "Autopilot stopped");
  assert.match(textOf(blockedPage.byId("sol-autopilot-invalid")), /Swap terms changed/);
  for (const st of aliceStmts) {
    const cb = blockedPage.byId(`sol-ap-stmt-${st.id}`);
    cb.checked = true;
    await cb.fire("change");
  }
  blockedPage.byId("sol-ap-typed").value = "0.1 SOL";
  await blockedPage.byId("sol-ap-typed").fire("input");
  assert.equal(blockedPage.byId("sol-autopilot-arm-btn").disabled, true, "mainnetBlocked must strictly disable Autopilot arm");
  assert.equal(blockedPage.byId("sol-deposit-plan-btn").disabled, true, "mainnetBlocked must strictly disable Deposit & Rent check");
  assert.equal(blockedPage.byId("sol-backup-btn").disabled, true, "mainnetBlocked must strictly disable swap backup button");
});

test("v0.5.0 Track 2C: one-click encrypted swap backup (#sol-backup-btn), swap-switch reset, zero 'sol-offers' strings, and strict CSP compliance", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-backup-ui-");
  const swAPath = path.join(tmpDir, "bk-swap-a.sol.json");
  const swBPath = path.join(tmpDir, "bk-swap-b.sol.json");
  fs.writeFileSync(swAPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created" })), "utf8");
  fs.writeFileSync(swBPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "settled", solKeyPubkey: TEST_BOB_SOL })), "utf8");
  const swA = solOps.readSolSwapPublic(swAPath);
  const swB = solOps.readSolSwapPublic(swBPath);

  let nextStatus = "saved";
  const backupCalls = [];
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swA, swB],
    count: 2,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog() }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1 } } }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/bk-swap-a": () => ({ status: 200, body: { ok: true, swap: swA } }),
    "GET /api/sol/swaps/bk-swap-b": () => ({ status: 200, body: { ok: true, swap: swB } }),
    "POST /api/sol/swaps/backup": (_u, body) => {
      backupCalls.push(body);
      if (nextStatus === "error") {
        return { status: 500, body: { ok: false, error: "Disk full" } };
      }
      return { status: 200, body: { ok: true, status: nextStatus } };
    },
  };

  const page = await loadPage({ hash: "#token=bk-tok", fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("bk-swap-a");
  await page.flush();

  const btn = page.byId("sol-backup-btn");
  assert.ok(btn, "#sol-backup-btn rendered in swap action bar");
  assert.equal(textOf(btn), "Save encrypted backup (.no1dbackup)");

  // Saved
  await btn.click();
  await page.flush();
  assert.deepEqual(backupCalls, [{ id: "bk-swap-a" }]);
  assert.equal(textOf(page.byId("sol-backup-status")), "Encrypted backup saved.");
  assert.equal(page.byId("sol-backup-status").classList.contains("ok"), true);

  // Cancelled
  nextStatus = "cancelled";
  await page.byId("sol-backup-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-backup-status")), "Backup cancelled.");
  assert.equal(page.byId("sol-backup-status").classList.contains("warn"), true);

  // Error
  nextStatus = "error";
  await page.byId("sol-backup-btn").click();
  await page.flush();
  assert.match(textOf(page.byId("sol-backup-status")), /Disk full/);
  assert.equal(page.byId("sol-backup-status").classList.contains("danger"), true);

  // Switching swaps clears backup status cleanly (and terminal swaps still allow backup export)
  nextStatus = "saved";
  await page.window.No1dSol.openSwap("bk-swap-b");
  await page.flush();
  assert.equal(page.byId("sol-backup-status"), null, "Swap A backup status must clear on switch");
  assert.equal(page.byId("sol-backup-btn").disabled, false);
  await page.byId("sol-backup-btn").click();
  await page.flush();
  assert.deepEqual(backupCalls.at(-1), { id: "bk-swap-b" });
  assert.equal(textOf(page.byId("sol-backup-status")), "Encrypted backup saved.");

  // Static repo guards: ZERO "sol-offers" strings & ZERO CSP violations in sol-panel.js & sol.css
  const solPanelRaw = fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8");
  const solCssRaw = fs.readFileSync(path.join(APP, "sol.css"), "utf8");
  assert.equal(solPanelRaw.includes("sol-offers"), false, 'sol-panel.js must NEVER contain "sol-offers"');
  assert.equal(solCssRaw.includes("sol-offers"), false, 'sol.css must NEVER contain "sol-offers"');
  const solPanelNoComments = solPanelRaw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  assert.doesNotMatch(
    solPanelNoComments,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i
  );
  assert.doesNotMatch(solCssRaw, /url\(\s*["']?https?:/i);
});

test("audit H-1 & L-2 DOM: armed autopilot disables manual send/sweep with #sol-autopilot-manual-guard, monotonic autopilotReqSeq ignores stale GET after arm/disarm, and restoreForm routes sol: swap to No1dSol.openSwap", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-h1l2-ui-");
  const bobPath = path.join(tmpDir, "guard-bob.sol.json");
  const bobRaw = makeSolSwapJson({
    role: "bob",
    profile: "sol-devnet",
    asset: "sol",
    phase: "noid_funded",
    solKeyPubkey: TEST_BOB_SOL,
  });
  bobRaw.noid_funded_final = true;
  bobRaw.client_r_selftest_passed = true;
  fs.writeFileSync(bobPath, JSON.stringify(bobRaw), "utf8");
  const swBob = solOps.readSolSwapPublic(bobPath);

  const stmts = [
    { id: "stay_on", text: "This computer stays on and awake until the swap is over." },
    { id: "no_manual_steps", text: "No step of this swap is sent by hand outside No1d Swap while Solana autopilot is on." },
  ];
  let apCurrent = {
    armed: false,
    valid: false,
    invalid_reason: null,
    needs_you: false,
    needs_you_reason: null,
    auto_sweep: false,
    sweep_to: null,
    last_tick_at: null,
    last_step: null,
    last_error: null,
    statements_required: stmts,
    expected_typed: "0.1 SOL",
  };

  let heldGetResolvers = [];
  let holdNextGet = false;
  const actionOrSweepSends = [];

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swBob],
    count: 1,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601" } } }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/guard-bob": () => ({ status: 200, body: { ok: true, swap: swBob } }),
    "GET /api/sol/swaps/guard-bob/autopilot": async () => {
      if (holdNextGet) {
        holdNextGet = false;
        const snapshot = { ...apCurrent };
        return await new Promise((resolve) => {
          heldGetResolvers.push(() => resolve({ status: 200, body: { ok: true, autopilot: snapshot } }));
        });
      }
      return { status: 200, body: { ok: true, autopilot: { ...apCurrent } } };
    },
    "POST /api/sol/swaps/autopilot/arm": () => {
      apCurrent = { ...apCurrent, armed: true, valid: true, last_step: "armed" };
      return { status: 200, body: { ok: true, autopilot: { ...apCurrent } } };
    },
    "POST /api/sol/swaps/autopilot/disarm": () => {
      apCurrent = { ...apCurrent, armed: false, valid: false, last_step: "disarmed" };
      return { status: 200, body: { ok: true, autopilot: { ...apCurrent } } };
    },
    "POST /api/sol/swaps/action": (_u, body) => {
      if (body.send) actionOrSweepSends.push(["action", body]);
      return { status: 200, body: { ok: true, swap: swBob } };
    },
    "POST /api/sol/swaps/sweep": (_u, body) => {
      if (body.send) actionOrSweepSends.push(["sweep", body]);
      return { status: 200, body: { ok: true, result: { ok: true } } };
    },
    "POST /api/backup/restore": () => ({
      status: 200,
      body: {
        ok: true,
        swap: "sol:guard-bob",
        kind: "no1d-sol-swap-backup",
        swap_name: "guard-bob",
        offer_id: null,
        restored: true,
      },
    }),
  };

  const page = await loadPage({ hash: "#token=h1l2-tok", fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("guard-bob");
  await page.flush();

  // Configure devnet RPC and sweep inputs while unarmed
  page.byId("sol-profile-select").value = "sol-devnet";
  await page.byId("sol-profile-select").fire("change");
  page.byId("sol-rpc-primary").value = "https://api.devnet.solana.com";
  await page.byId("sol-rpc-primary").fire("input");

  // Unarmed: no guard notice; review send & sweep send unlock normally
  assert.equal(page.byId("sol-autopilot-manual-guard"), null);
  await page.byId("sol-review-open-btn").click();
  await page.flush();
  assert.equal(page.byId("sol-review-send-btn").disabled, false, "review send enabled while unarmed");

  page.byId("sol-sweep-to").value = TEST_ALICE_SOL;
  await page.byId("sol-sweep-to").fire("input");
  const sweepPhrase = `SWEEP SOL TO ${TEST_ALICE_SOL.slice(0, 6)}...${TEST_ALICE_SOL.slice(-6)} ON DEVNET`;
  page.byId("sol-sweep-confirm").value = sweepPhrase;
  await page.byId("sol-sweep-confirm").fire("input");
  assert.equal(page.byId("sol-sweep-send-btn").disabled, false, "sweep send enabled while unarmed");

  // L-2 race test #1: start a slow GET /autopilot (captures stale armed:false), then ARM before slow GET completes!
  holdNextGet = true;
  const refreshPromise1 = page.window.No1dSol.refresh();
  await page.flush();
  assert.equal(heldGetResolvers.length, 1, "slow GET /autopilot is in flight");

  // Fill autopilot form & click Arm while slow GET is still pending
  for (const st of stmts) {
    const cb = page.byId(`sol-ap-stmt-${st.id}`);
    cb.checked = true;
    await cb.fire("change");
  }
  page.byId("sol-ap-typed").value = "0.1 SOL";
  await page.byId("sol-ap-typed").fire("input");
  await page.byId("sol-autopilot-arm-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Autopilot ON");

  // Now resolve the stale slow GET (armed:false) -> MUST be ignored by monotonic autopilotReqSeq!
  heldGetResolvers.shift()();
  await refreshPromise1;
  await page.flush();
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Autopilot ON", "stale GET /autopilot must never overwrite fresher arm result");

  // H-1: Armed guard notice rendered, manual send & sweep triggers disabled (even after re-typing confirm phrases), safe controls stay enabled!
  const guardEl = page.byId("sol-autopilot-manual-guard");
  assert.ok(guardEl, "#sol-autopilot-manual-guard must render while autopilot is armed");
  assert.match(textOf(guardEl), /Autopilot is ON — turn off Autopilot before sending manual transactions or sweeps\./);

  // Open review panel and verify #sol-review-send-btn is disabled
  if (!page.byId("sol-review-send-btn")) {
    await page.byId("sol-review-open-btn").click();
    await page.flush();
  }
  assert.equal(page.byId("sol-review-send-btn").disabled, true, "#sol-review-send-btn must be disabled while armed");

  // Re-type manual typed confirm & sweep confirm -> oninput MUST NOT re-enable send buttons while armed!
  page.byId("sol-live-confirm-text").value = swBob.expectedConfirms.lock;
  await page.byId("sol-live-confirm-text").fire("input");
  assert.equal(page.byId("sol-action-send-btn").disabled, true, "#sol-action-send-btn must stay disabled while armed");

  page.byId("sol-sweep-confirm").value = sweepPhrase;
  await page.byId("sol-sweep-confirm").fire("input");
  assert.equal(page.byId("sol-sweep-send-btn").disabled, true, "#sol-sweep-send-btn must stay disabled while armed");
  assert.equal(actionOrSweepSends.length, 0);

  // Safe controls MUST remain enabled while armed!
  assert.equal(page.byId("sol-autopilot-disarm-btn").disabled, false, "Turn off Autopilot stays enabled");
  assert.equal(page.byId("sol-tick-write-btn").disabled, false, "Refresh progress stays enabled");
  assert.equal(page.byId("sol-balance-btn").disabled, false, "Check balance stays enabled");
  assert.equal(page.byId("sol-deposit-plan-btn").disabled, false, "Check deposit & rent stays enabled");
  assert.equal(page.byId("sol-backup-btn").disabled, false, "Save encrypted backup stays enabled");

  // L-2 race test #2: start a slow GET /autopilot (captures stale armed:true), then DISARM before slow GET completes!
  holdNextGet = true;
  const refreshPromise2 = page.window.No1dSol.refresh();
  await page.flush();
  assert.equal(heldGetResolvers.length, 1, "second slow GET /autopilot is in flight");

  await page.byId("sol-autopilot-disarm-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Manual mode");

  // Resolve stale GET (armed:true) -> MUST be ignored!
  heldGetResolvers.shift()();
  await refreshPromise2;
  await page.flush();
  assert.equal(textOf(page.byId("sol-autopilot-status")), "Manual mode", "stale GET /autopilot must never overwrite fresher disarm result");
  assert.equal(page.byId("sol-autopilot-manual-guard"), null, "manual guard clears once disarmed");
  assert.equal(page.byId("sol-sweep-send-btn").disabled, false, "sweep send re-enables once disarmed");

  // L-2: program.js restoreForm "Open this swap" routes sol:<name> to No1dSol.openSwap (not ETH h.restored)
  const openedSolIds = [];
  const ethRestoredIds = [];
  let cancelCount = 0;
  const origOpenSwap = page.window.No1dSol.openSwap;
  page.window.No1dSol.openSwap = async (id) => {
    openedSolIds.push(id);
    return origOpenSwap(id);
  };
  const rf = page.window.NoidProgram.restoreForm(F.prog(), {
    restored: (id) => ethRestoredIds.push(id),
    cancel: () => {
      cancelCount++;
    },
  });
  page.byId("pg-root").appendChild(rf.node);
  await rf.runRestore();
  await page.flush();
  const openBtn = page.byId("pg-restore-open");
  assert.ok(openBtn, "#pg-restore-open button rendered after Solana swap restore");
  await openBtn.click();
  await page.flush();
  assert.deepEqual(openedSolIds, ["sol:guard-bob"], "Restore Open button must open sol:<name> via No1dSol.openSwap");
  assert.equal(cancelCount, 1, "Restore Open button leaves restore form cleanly before opening Solana panel");
  assert.deepEqual(ethRestoredIds, [], "Restore Open button must NOT pass sol: id to ETH h.restored");
});

test("v0.5.0 Track 4C: Alice managed Parano1d swap-wallet opt-in checkbox, noid_payout prefill, create payload, and external-wallet toggle", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-4c-create-");
  const swPath = path.join(tmpDir, "alice-managed.sol.json");
  fs.writeFileSync(swPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created" })), "utf8");
  const baseSwap = solOps.readSolSwapPublic(swPath);
  const MANAGED_WALLET_ADDR = noidAddress(0xc1);
  const PAYOUT_ADDR = noidAddress(0xc2);

  const createPayloads = [];
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [],
    count: 0,
    programMode: true,
  };

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({
      status: 200,
      body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_payout: PAYOUT_ADDR } },
    }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "POST /api/sol/swaps/create": (_u, body) => {
      createPayloads.push(body);
      const created = {
        ...baseSwap,
        id: body.id,
        role: body.role,
        hasNoidWallet: Boolean(body.generate_noid_wallet),
        noidWalletAddress: body.generate_noid_wallet ? MANAGED_WALLET_ADDR : null,
        noidPayout: body.noid_payout || null,
      };
      return { status: 200, body: { ok: true, swap: created } };
    },
  };

  const page = await loadPage({ hash: "#token=t4c-create", fetch: F.router(routes) });
  await page.window.No1dSol.open();
  await page.flush();
  await page.byId("sol-tab-new").click();
  await page.flush();

  // 1. Default Alice state: #sol-create-noid-wallet checked, #sol-create-noid-payout prefilled from /api/settings, manual #sol-create-alice-noid disabled
  const chk = page.byId("sol-create-noid-wallet");
  assert.ok(chk && chk.attrs.type === "checkbox");
  assert.equal(chk.checked, true, "built-in Parano1d swap wallet should default checked for Alice");
  const payoutInp = page.byId("sol-create-noid-payout");
  assert.ok(payoutInp);
  assert.equal(payoutInp.value, PAYOUT_ADDR, "noid_payout should prefill from /api/settings");
  assert.equal(page.byId("sol-create-alice-noid").disabled, true, "manual Alice NOID input must be disabled when built-in wallet is checked");
  assert.match(page.byId("sol-create-alice-noid").attrs.placeholder, /Fresh swap wallet address will be generated automatically/i);

  // Fill required Alice fields (leaving manual aliceNoid blank) and submit -> sends generate_noid_wallet: true & noid_payout, omits aliceNoid
  page.byId("sol-create-id").value = "alice-4c-managed";
  await page.byId("sol-create-id").fire("input");
  page.byId("sol-create-noid-amt").value = "10";
  await page.byId("sol-create-noid-amt").fire("input");
  page.byId("sol-create-asset-amt").value = "0.1";
  await page.byId("sol-create-asset-amt").fire("input");
  page.byId("sol-create-bob-noid").value = BOB_NOID;
  await page.byId("sol-create-bob-noid").fire("input");
  page.byId("sol-create-bob-sender").value = TEST_BOB_SOL;
  await page.byId("sol-create-bob-sender").fire("input");

  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 1);
  assert.equal(createPayloads[0].role, "alice");
  assert.equal(createPayloads[0].generate_noid_wallet, true);
  assert.equal(createPayloads[0].noid_payout, PAYOUT_ADDR);
  assert.equal("aliceNoid" in createPayloads[0], false, "aliceNoid must be omitted when generate_noid_wallet is true");

  // 2. Uncheck #sol-create-noid-wallet -> reverts to external-wallet Alice flow (manual aliceNoid enabled & required)
  await page.byId("sol-tab-new").click();
  await page.flush();
  page.byId("sol-create-noid-wallet").checked = false;
  await page.byId("sol-create-noid-wallet").fire("change");
  assert.equal(page.byId("sol-create-noid-payout"), null, "noid_payout input hides when built-in wallet is unchecked");
  assert.equal(page.byId("sol-create-alice-noid").disabled, false, "manual Alice NOID input re-enables when unchecked");

  // Blank manual aliceNoid refused client-side
  page.byId("sol-create-id").value = "alice-4c-ext";
  await page.byId("sol-create-id").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 1, "external-wallet Alice without manual aliceNoid must be refused client-side");
  assert.match(page.text("sol-notice-banner"), /Your NOID address is required/i);

  // Fill manual aliceNoid -> submits legacy external-wallet payload without generate_noid_wallet / noid_payout
  page.byId("sol-create-alice-noid").value = ALICE_NOID;
  await page.byId("sol-create-alice-noid").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 2);
  assert.equal(createPayloads[1].aliceNoid, ALICE_NOID);
  assert.equal("generate_noid_wallet" in createPayloads[1], false);
  assert.equal("noid_payout" in createPayloads[1], false);

  // 3. Switch role to Bob -> managed NOID wallet opt-in is hidden and omitted from Bob submit
  await page.byId("sol-tab-new").click();
  await page.flush();
  page.byId("sol-create-role").value = "bob";
  await page.byId("sol-create-role").fire("change");
  assert.equal(page.byId("sol-create-noid-wallet"), null);
  assert.equal(page.byId("sol-create-noid-payout"), null);
  page.byId("sol-create-id").value = "bob-4c";
  await page.byId("sol-create-id").fire("input");
  page.byId("sol-create-bundle-json").value = JSON.stringify({ version: 1, opening_hex: HEX64_A });
  await page.byId("sol-create-bundle-json").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 3);
  assert.equal(createPayloads[2].role, "bob");
  assert.equal("generate_noid_wallet" in createPayloads[2], false);
  assert.equal("noid_payout" in createPayloads[2], false);
});

test("v0.5.0 Track 4C: managed Parano1d deposit box, QR, live NOID balance check (ready/confirming/shortfall/swap-switch/mainnet), and 1-click fund_noid/refund_noid/sweep_noid", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-4c-active-");
  const swAPath = path.join(tmpDir, "alice-w-dev.sol.json");
  const swBPath = path.join(tmpDir, "alice-w-main.sol.json");
  fs.writeFileSync(swAPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "created" })), "utf8");
  fs.writeFileSync(swBPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-mainnet", asset: "usdc", phase: "noid_funded" })), "utf8");

  const WALLET_A = noidAddress(0xe1);
  const PAYOUT_A = noidAddress(0xe2);
  const WALLET_B = noidAddress(0xe3);
  const PAYOUT_B = noidAddress(0xe4);

  const swA = {
    ...solOps.readSolSwapPublic(swAPath),
    hasNoidWallet: true,
    noidWalletAddress: WALLET_A,
    noidPayout: PAYOUT_A,
    expectedConfirms: {
      ...solOps.readSolSwapPublic(swAPath).expectedConfirms,
      fund_noid: "SEND FUND_NOID 10 NOID ON DEVNET",
      refund_noid: "SEND REFUND_NOID 10 NOID ON DEVNET",
      sweep_noid: `SWEEP NOID TO ${PAYOUT_A.slice(0, 6)}...${PAYOUT_A.slice(-6)} ON DEVNET`,
    },
  };
  const swB = {
    ...solOps.readSolSwapPublic(swBPath),
    hasNoidWallet: true,
    noidWalletAddress: WALLET_B,
    noidPayout: PAYOUT_B,
    expectedConfirms: {
      ...solOps.readSolSwapPublic(swBPath).expectedConfirms,
      fund_noid: "SEND FUND_NOID 10 NOID ON MAINNET",
      refund_noid: "SEND REFUND_NOID 10 NOID ON MAINNET",
      sweep_noid: `SWEEP NOID TO ${PAYOUT_B.slice(0, 6)}...${PAYOUT_B.slice(-6)} ON MAINNET`,
    },
  };

  let balMode = "shortfall";
  const balCalls = [];
  const actionCalls = [];
  const copied = [];
  const qrValues = [];

  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [swA, swB],
    count: 2,
    programMode: true,
  };
  assert.equal(capPayload.noidWalletConfigured, false, "confirm external CLI wallet is absent while managed wallet works");

  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({
      status: 200,
      body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_payout: PAYOUT_A } },
    }),
    "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    "GET /api/sol/swaps/alice-w-dev": () => ({ status: 200, body: { ok: true, swap: swA } }),
    "GET /api/sol/swaps/alice-w-main": () => ({ status: 200, body: { ok: true, swap: swB } }),
    "POST /api/sol/swaps/noid-balance": (_u, body) => {
      balCalls.push(body);
      if (balMode === "shortfall") {
        return {
          status: 200,
          body: {
            ok: true,
            balance: {
              address: body.id === "alice-w-dev" ? WALLET_A : WALLET_B,
              payout: body.id === "alice-w-dev" ? PAYOUT_A : PAYOUT_B,
              contract_root: TEST_CONTRACT_ROOT,
              plain_micronoid: "6500000",
              plain_noid: "6.5",
              needed_micronoid: "10010000",
              needed_noid: "10.01",
              shortfall_micronoid: "3510000",
              shortfall_noid: "3.51",
              deposit_covers: false,
              deposit_confirmations_required: 2,
              deposit_confirmations: 0,
              deposit_confirmed: false,
              contract_funded: false,
              has_pending_record: false,
              warnings: [],
            },
          },
        };
      }
      if (balMode === "detected") {
        return {
          status: 200,
          body: {
            ok: true,
            balance: {
              address: WALLET_A,
              payout: PAYOUT_A,
              contract_root: TEST_CONTRACT_ROOT,
              plain_micronoid: "10050000",
              plain_noid: "10.05",
              needed_micronoid: "10010000",
              needed_noid: "10.01",
              shortfall_micronoid: "0",
              shortfall_noid: "0",
              deposit_covers: true,
              deposit_first_seen_tip: null,
              deposit_confirmations_required: 2,
              deposit_confirmations: 0,
              deposit_confirmed: false,
              contract_funded: false,
              has_pending_record: false,
              warnings: [],
            },
          },
        };
      }
      if (balMode === "confirming") {
        return {
          status: 200,
          body: {
            ok: true,
            balance: {
              address: WALLET_A,
              payout: PAYOUT_A,
              contract_root: TEST_CONTRACT_ROOT,
              plain_micronoid: "10050000",
              plain_noid: "10.05",
              needed_micronoid: "10010000",
              needed_noid: "10.01",
              shortfall_micronoid: "0",
              shortfall_noid: "0",
              deposit_covers: true,
              deposit_first_seen_tip: 300000,
              deposit_confirmations_required: 2,
              deposit_confirmations: 1,
              deposit_confirmed: false,
              contract_funded: false,
              has_pending_record: false,
              warnings: [],
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          balance: {
            address: WALLET_A,
            payout: PAYOUT_A,
            contract_root: TEST_CONTRACT_ROOT,
            plain_micronoid: "10050000",
            plain_noid: "10.05",
            needed_micronoid: "10010000",
            needed_noid: "10.01",
            shortfall_micronoid: "0",
            shortfall_noid: "0",
            deposit_covers: true,
            deposit_confirmations_required: 2,
            deposit_confirmations: 3,
            deposit_confirmed: true,
            contract_funded: false,
            has_pending_record: false,
            warnings: [],
          },
        },
      };
    },
    "POST /api/sol/swaps/action": (_u, body) => {
      actionCalls.push(body);
      return { status: 200, body: { ok: true, action: body.action, sent: Boolean(body.send), swap: swA } };
    },
  };

  const page = await loadPage({
    hash: "#token=t4c-active",
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copied.push(text);
        },
      },
    },
    fetch: F.router(routes),
    patch: (sandbox) => {
      sandbox.No1dQr = {
        renderSvgElement: (val, opts) => {
          qrValues.push({ val, ariaLabel: opts && opts.ariaLabel });
          const svg = sandbox.document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 21 21");
          svg.setAttribute("data-qr-value", val);
          return svg;
        },
      };
    },
  });

  await page.window.No1dSol.openSwap("alice-w-dev");
  await page.flush();

  // 1. Displays managed Parano1d swap wallet deposit address, Copy button, CSP-safe inline SVG QR, and pinned payout address
  assert.equal(page.text("sol-noid-wallet-address"), WALLET_A);
  assert.equal(page.text("sol-noid-payout-address"), PAYOUT_A);
  await page.byId("sol-copy-noid-wallet-address").click();
  await page.flush();
  assert.equal(copied.at(-1), WALLET_A);

  const walletQr = page.byId("sol-qr-noid-wallet");
  assert.ok(walletQr && walletQr.tag === "details");
  assert.equal(walletQr.open, true, "active built-in NOID swap wallet deposit QR expands by default");
  assert.match(textOf(walletQr), /Send at least 10 NOID/);
  assert.match(textOf(walletQr), /QR encodes address only — enter exact amount in your wallet/);
  const qrSvgs = walletQr.all((n) => n.tag === "svg");
  assert.equal(qrSvgs.length, 1);
  assert.equal(qrSvgs[0].attrs.style, undefined, "managed wallet QR SVG must be CSP-safe (no inline style)");
  assert.ok(qrValues.some((q) => q.val === WALLET_A && q.ariaLabel === "Parano1d swap wallet QR"));

  // 2. Live NOID balance check: Shortfall -> Confirming (1 / 2 blocks) -> NOID deposit ready ✓
  await page.byId("sol-noid-balance-btn").click();
  await page.flush();
  assert.equal(balCalls.length, 1);
  assert.equal(balCalls[0].id, "alice-w-dev");
  assert.equal(balCalls[0].noid_rpc, "http://127.0.0.1:9601");
  assert.equal("noid_rpc_2" in balCalls[0], false, "blank optional noid_rpc_2 must be omitted");
  assert.equal(textOf(page.byId("sol-noid-balance-status")), "Shortfall: 3.51 NOID");
  assert.equal(page.byId("sol-noid-balance-status").classList.contains("warn"), true);
  assert.match(textOf(page.byId("sol-noid-balance-box")), /6\.5 NOID/);
  assert.match(textOf(page.byId("sol-noid-balance-box")), /10\.01 NOID/);

  balMode = "detected";
  await page.byId("sol-noid-balance-btn").click();
  await page.flush();
  assert.equal(
    textOf(page.byId("sol-noid-balance-status")),
    "Deposit detected — waiting to start 2-block confirmation"
  );
  assert.equal(page.byId("sol-noid-balance-status").classList.contains("warn"), true);

  balMode = "confirming";
  await page.byId("sol-noid-balance-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-noid-balance-status")), "Confirming (1 / 2 blocks)");
  assert.equal(page.byId("sol-noid-balance-status").classList.contains("warn"), true);

  balMode = "ready";
  await page.byId("sol-noid-balance-btn").click();
  await page.flush();
  assert.equal(textOf(page.byId("sol-noid-balance-status")), "NOID deposit ready ✓");
  assert.equal(page.byId("sol-noid-balance-status").classList.contains("ok"), true);
  assert.match(textOf(page.byId("sol-noid-balance-box")), /10\.05 NOID/);

  // 3. 1-click fund_noid (auto-selected on created Alice managed wallet!), refund_noid, and sweep_noid via Review & Confirm modal
  assert.equal(page.byId("sol-action-kind").value, "fund_noid");
  assert.equal(page.byId("sol-alice-noid-refund-guide"), null, "terminal CLI refund warning must never show when hasNoidWallet is true");
  assert.equal(page.byId("sol-review-open-btn").classList.contains("sol-btn-due"), true);

  await page.byId("sol-review-open-btn").click();
  await page.flush();
  assert.match(textOf(page.byId("sol-review")), /Fund NOID contract/);
  assert.match(textOf(page.byId("sol-review")), new RegExp(WALLET_A));
  await page.byId("sol-review-send-btn").click();
  await page.flush();
  assert.equal(actionCalls.at(-1).action, "fund_noid");
  assert.equal(actionCalls.at(-1).send, true);
  assert.equal(actionCalls.at(-1).typedConfirm, "SEND FUND_NOID 10 NOID ON DEVNET");
  assert.equal(actionCalls.at(-1).noidRpc, "http://127.0.0.1:9601");
  assert.equal("rpc" in actionCalls.at(-1), false, "NOID actions must not send Solana rpc");

  // refund_noid (even with noidWalletConfigured === false -> NO terminal CLI warning!)
  page.byId("sol-action-kind").value = "refund_noid";
  await page.byId("sol-action-kind").fire("change");
  assert.equal(page.byId("sol-alice-noid-refund-guide"), null, "refund_noid on managed wallet must remove terminal CLI warning");
  assert.equal(page.text("sol-expected-confirm"), "SEND REFUND_NOID 10 NOID ON DEVNET");
  await page.byId("sol-action-dryrun-btn").click();
  await page.flush();
  assert.equal(actionCalls.at(-1).action, "refund_noid");
  assert.equal(actionCalls.at(-1).send, false);

  await page.byId("sol-review-open-btn").click();
  await page.flush();
  assert.match(textOf(page.byId("sol-review")), /Refund NOID/);
  await page.byId("sol-review-send-btn").click();
  await page.flush();
  assert.equal(actionCalls.at(-1).action, "refund_noid");
  assert.equal(actionCalls.at(-1).send, true);
  assert.equal(actionCalls.at(-1).typedConfirm, "SEND REFUND_NOID 10 NOID ON DEVNET");

  // sweep_noid (SWEEP NOID TO <FIRST6>...<LAST6> ON DEVNET)
  page.byId("sol-action-kind").value = "sweep_noid";
  await page.byId("sol-action-kind").fire("change");
  const expectedSweep = `SWEEP NOID TO ${PAYOUT_A.slice(0, 6)}...${PAYOUT_A.slice(-6)} ON DEVNET`;
  assert.equal(page.text("sol-expected-confirm"), expectedSweep);
  await page.byId("sol-review-open-btn").click();
  await page.flush();
  const sweepReviewText = textOf(page.byId("sol-review"));
  assert.match(sweepReviewText, /Sweep leftover NOID to payout/);
  assert.match(sweepReviewText, /All leftover NOID/);
  assert.match(sweepReviewText, new RegExp(PAYOUT_A));
  await page.byId("sol-review-send-btn").click();
  await page.flush();
  assert.equal(actionCalls.at(-1).action, "sweep_noid");
  assert.equal(actionCalls.at(-1).send, true);
  assert.equal(actionCalls.at(-1).typedConfirm, expectedSweep);

  // 4. Switching to Swap B (sol-mainnet) clears #sol-noid-balance-box, and checking balance on sol-mainnet omits allow_single_rpc / allow_plain_http!
  await page.window.No1dSol.openSwap("alice-w-main");
  await page.flush();
  assert.equal(page.byId("sol-noid-balance-box"), null, "NOID balance result must clear on swap switch");
  assert.equal(page.text("sol-noid-wallet-address"), WALLET_B);

  await page.byId("sol-noid-balance-btn").click();
  await page.flush();
  const mainBalBody = balCalls.at(-1);
  assert.equal(mainBalBody.id, "alice-w-main");
  assert.equal("allow_single_rpc" in mainBalBody, false, "sol-mainnet must never send allow_single_rpc");
  assert.equal("allow_plain_http" in mainBalBody, false, "sol-mainnet must never send allow_plain_http");
  assert.equal("noid_rpc_2" in mainBalBody, false, "blank optional noid_rpc_2 must be omitted");
});

test("v0.5.0 Track 4C security: isSwapAutopilotArmed & isSwapMainnetBlocked guards on fund_noid/refund_noid/sweep_noid + CSP, zero sol-offers, zero Export key, zero secret-field audit", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-4c-sec-");
  const devPath = path.join(tmpDir, "sec-4c-dev.sol.json");
  const mainPath = path.join(tmpDir, "sec-4c-main.sol.json");
  fs.writeFileSync(devPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })), "utf8");
  fs.writeFileSync(mainPath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-mainnet", asset: "sol", phase: "created" })), "utf8");

  const WALLET_SEC = noidAddress(0xf1);
  const PAYOUT_SEC = noidAddress(0xf2);
  const swDev = {
    ...solOps.readSolSwapPublic(devPath),
    hasNoidWallet: true,
    noidWalletAddress: WALLET_SEC,
    noidPayout: PAYOUT_SEC,
    expectedConfirms: {
      ...solOps.readSolSwapPublic(devPath).expectedConfirms,
      fund_noid: "SEND FUND_NOID 10 NOID ON DEVNET",
      refund_noid: "SEND REFUND_NOID 10 NOID ON DEVNET",
      sweep_noid: `SWEEP NOID TO ${PAYOUT_SEC.slice(0, 6)}...${PAYOUT_SEC.slice(-6)} ON DEVNET`,
    },
  };
  const swMain = {
    ...solOps.readSolSwapPublic(mainPath),
    hasNoidWallet: true,
    noidWalletAddress: WALLET_SEC,
    noidPayout: PAYOUT_SEC,
    expectedConfirms: {
      ...solOps.readSolSwapPublic(mainPath).expectedConfirms,
      fund_noid: "SEND FUND_NOID 10 NOID ON MAINNET",
      refund_noid: "SEND REFUND_NOID 10 NOID ON MAINNET",
      sweep_noid: `SWEEP NOID TO ${PAYOUT_SEC.slice(0, 6)}...${PAYOUT_SEC.slice(-6)} ON MAINNET`,
    },
  };

  let apArmed = true;
  const sentActions = [];
  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog() }),
    "GET /api/settings": () => ({
      status: 200,
      body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_payout: PAYOUT_SEC } },
    }),
    "GET /api/sol/state": () => ({
      status: 200,
      body: {
        ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
        solDirConfigured: true,
        solDirExists: true,
        swaps: [swDev],
        count: 1,
        programMode: true,
      },
    }),
    "GET /api/sol/swaps/sec-4c-dev": () => ({ status: 200, body: { ok: true, swap: swDev } }),
    "GET /api/sol/swaps/sec-4c-dev/autopilot": () => ({
      status: 200,
      body: {
        ok: true,
        autopilot: {
          armed: apArmed,
          valid: apArmed,
          needs_you: false,
          auto_sweep: false,
          sweep_to: null,
          last_step: apArmed ? "armed" : "disarmed",
          statements_required: [],
          expected_typed: "10 NOID",
        },
      },
    }),
    "POST /api/sol/swaps/autopilot/disarm": () => {
      apArmed = false;
      return { status: 200, body: { ok: true, autopilot: { armed: false, valid: false, last_step: "disarmed", statements_required: [], expected_typed: "10 NOID" } } };
    },
    "POST /api/sol/swaps/action": (_u, body) => {
      if (body.send) sentActions.push(body);
      return { status: 200, body: { ok: true, swap: swDev } };
    },
  };

  // 1. Autopilot armed blocks ALL fund_noid / refund_noid / sweep_noid sends!
  const page = await loadPage({ hash: "#token=t4c-sec", fetch: F.router(routes) });
  await page.window.No1dSol.openSwap("sec-4c-dev");
  await page.flush();

  assert.ok(page.byId("sol-autopilot-manual-guard"));
  assert.equal(page.byId("sol-noid-balance-btn").disabled, false, "read-only Check NOID balance stays enabled while armed");
  assert.equal(page.byId("sol-noid-quick-refund-btn").disabled, true, "quick refund disabled while autopilot armed");
  assert.equal(page.byId("sol-noid-quick-sweep-btn").disabled, true, "quick sweep disabled while autopilot armed");

  for (const [act, phrase] of [
    ["fund_noid", swDev.expectedConfirms.fund_noid],
    ["refund_noid", swDev.expectedConfirms.refund_noid],
    ["sweep_noid", swDev.expectedConfirms.sweep_noid],
  ]) {
    page.byId("sol-action-kind").value = act;
    await page.byId("sol-action-kind").fire("change");
    await page.byId("sol-review-open-btn").click();
    await page.flush();
    assert.equal(page.byId("sol-review-send-btn").disabled, true, `${act} review send must be disabled while autopilot armed`);
    page.byId("sol-live-confirm-text").value = phrase;
    await page.byId("sol-live-confirm-text").fire("input");
    assert.equal(page.byId("sol-action-send-btn").disabled, true, `${act} manual send must stay disabled while autopilot armed`);
  }
  assert.equal(sentActions.length, 0);

  // Disarm -> sends unlock cleanly
  await page.byId("sol-autopilot-disarm-btn").click();
  await page.flush();
  assert.equal(page.byId("sol-noid-quick-refund-btn").disabled, false);
  assert.equal(page.byId("sol-noid-quick-sweep-btn").disabled, false);

  // Scan ALL controls & labels across both Active Swaps and New Swap tabs (zero secret fields, zero Export key buttons!)
  for (const tabId of ["sol-tab-swaps", "sol-tab-new"]) {
    await page.byId(tabId).click();
    await page.flush();
    const solRoot = page.byId("sol-root");
    for (const c of solRoot.all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select")) {
      const sig = `${c.attrs.type || ""} ${c.attrs.id || ""} ${c.attrs.name || ""} ${c.attrs.placeholder || ""}`;
      assert.doesNotMatch(sig, /pass(word|phrase)?|secret|recovery|mnemonic|seed|private|invite|\bkey\b|token/i, sig);
      assert.notEqual(c.attrs.type, "password");
    }
    for (const btn of solRoot.all((n) => n.tag === "button")) {
      assert.doesNotMatch(textOf(btn), /export\s+key|export\s+private|export\s+secret|export\s+seed/i, textOf(btn));
    }
  }

  // 2. Mainnet fail-closed (mainnetBlocked: true) disables NOID balance check and ALL fund_noid / refund_noid / sweep_noid triggers!
  const blockedPage = await loadPage({
    hash: "#token=t4c-blocked",
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601" } } }),
      "GET /api/sol/state": () => ({
        status: 200,
        body: {
          ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
          mainnetBlocked: true,
          solDirConfigured: true,
          swaps: [swMain],
          count: 1,
        },
      }),
      "GET /api/sol/swaps/sec-4c-main": () => ({ status: 200, body: { ok: true, swap: swMain } }),
    }),
  });
  await blockedPage.window.No1dSol.openSwap("sec-4c-main");
  await blockedPage.flush();

  assert.equal(blockedPage.byId("sol-noid-balance-btn").disabled, true, "mainnetBlocked must disable Check NOID balance");
  assert.equal(blockedPage.byId("sol-noid-quick-sweep-btn").disabled, true, "mainnetBlocked must disable quick NOID sweep");
  for (const act of ["fund_noid", "refund_noid", "sweep_noid"]) {
    blockedPage.byId("sol-action-kind").value = act;
    await blockedPage.byId("sol-action-kind").fire("change");
    assert.equal(blockedPage.byId("sol-review-open-btn").disabled, true, `mainnetBlocked must disable ${act} review`);
    assert.equal(blockedPage.byId("sol-action-dryrun-btn").disabled, true, `mainnetBlocked must disable ${act} dry-run`);
    assert.equal(blockedPage.byId("sol-action-send-btn").disabled, true, `mainnetBlocked must disable ${act} send`);
  }

  // 3. Static audit: strict CSP, zero "sol-offers", zero "Export key" in sol-panel.js & sol.css
  const solPanelRaw = fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8");
  const solCssRaw = fs.readFileSync(path.join(APP, "sol.css"), "utf8");
  assert.equal(solPanelRaw.includes("sol-offers"), false, 'sol-panel.js must NEVER contain "sol-offers"');
  assert.equal(solCssRaw.includes("sol-offers"), false, 'sol.css must NEVER contain "sol-offers"');
  assert.doesNotMatch(solPanelRaw, /export\s+(?:private\s+)?key|export\s+seed|export\s+secret/i, "sol-panel.js must never offer Export key UI");
  const solPanelNoComments = solPanelRaw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  assert.doesNotMatch(
    solPanelNoComments,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i
  );
  assert.doesNotMatch(solCssRaw, /url\(\s*["']?https?:/i);
});

test("v0.5.0 Track 4 audit regressions (HIGH-1, MEDIUM-1, LOW-1): blank noid_payout guard, NOID auto-sweep disclosure & armed status, refund_noid destination & step copy", async (t) => {
  const tmpDir = makeTempDir(t, "noid-sol-4-audit-");
  const swManagedPath = path.join(tmpDir, "alice-audit.sol.json");
  const swPlainPath = path.join(tmpDir, "alice-plain.sol.json");
  fs.writeFileSync(
    swManagedPath,
    JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })),
    "utf8"
  );
  fs.writeFileSync(
    swPlainPath,
    JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })),
    "utf8"
  );

  const WALLET_ADDR = noidAddress(0xd1);
  const PAYOUT_ADDR = noidAddress(0xd2);
  const swManaged = {
    ...solOps.readSolSwapPublic(swManagedPath),
    hasNoidWallet: true,
    noidWalletAddress: WALLET_ADDR,
    noidPayout: PAYOUT_ADDR,
    expectedConfirms: {
      ...solOps.readSolSwapPublic(swManagedPath).expectedConfirms,
      fund_noid: "SEND FUND_NOID 10 NOID ON DEVNET",
      refund_noid: "SEND REFUND_NOID 10 NOID ON DEVNET",
      sweep_noid: `SWEEP NOID TO ${PAYOUT_ADDR.slice(0, 6)}...${PAYOUT_ADDR.slice(-6)} ON DEVNET`,
    },
  };
  const swPlain = {
    ...solOps.readSolSwapPublic(swPlainPath),
    hasNoidWallet: false,
    noidWalletAddress: null,
    noidPayout: null,
  };

  let apState = {
    armed: false,
    valid: false,
    needs_you: false,
    auto_sweep: false,
    sweep_to: null,
    last_step: null,
    statements_required: [
      { id: "stay_on", text: "Stay on" },
      { id: "no_manual_steps", text: "No manual steps" },
    ],
    expected_typed: "10 NOID",
  };
  const createPayloads = [];
  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog() }),
    "GET /api/settings": () => ({
      status: 200,
      body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601" } },
    }),
    "GET /api/sol/state": () => ({
      status: 200,
      body: {
        ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
        solDirConfigured: true,
        solDirExists: true,
        swaps: [swManaged, swPlain],
        count: 2,
        programMode: true,
      },
    }),
    "GET /api/sol/swaps/alice-audit": () => ({ status: 200, body: { ok: true, swap: swManaged } }),
    "GET /api/sol/swaps/alice-plain": () => ({ status: 200, body: { ok: true, swap: swPlain } }),
    "GET /api/sol/swaps/alice-audit/autopilot": () => ({ status: 200, body: { ok: true, autopilot: apState } }),
    "GET /api/sol/swaps/alice-plain/autopilot": () => ({ status: 200, body: { ok: true, autopilot: apState } }),
    "POST /api/sol/swaps/create": (_u, body) => {
      createPayloads.push(body);
      return { status: 200, body: { ok: true, swap: swManaged } };
    },
  };

  const page = await loadPage({ hash: "#token=t4-audit", fetch: F.router(routes) });
  await page.window.No1dSol.open();
  await page.flush();

  // MEDIUM-1: Blank noid_payout with built-in Parano1d swap wallet checked MUST be refused client-side before POST!
  await page.byId("sol-tab-new").click();
  await page.flush();
  assert.equal(page.byId("sol-create-noid-wallet").checked, true);
  assert.equal(page.byId("sol-create-noid-payout").value, "");
  page.byId("sol-create-id").value = "alice-blank-payout";
  await page.byId("sol-create-id").fire("input");
  page.byId("sol-create-noid-amt").value = "10";
  await page.byId("sol-create-noid-amt").fire("input");
  page.byId("sol-create-asset-amt").value = "0.1";
  await page.byId("sol-create-asset-amt").fire("input");
  page.byId("sol-create-bob-noid").value = BOB_NOID;
  await page.byId("sol-create-bob-noid").fire("input");
  page.byId("sol-create-bob-sender").value = TEST_BOB_SOL;
  await page.byId("sol-create-bob-sender").fire("input");
  await page.byId("sol-create-submit").click();
  await page.flush();
  assert.equal(createPayloads.length, 0, "blank noid_payout must block POST /api/sol/swaps/create client-side");
  assert.equal(
    page.text("sol-notice-banner"),
    "Enter your personal Parano1d payout address (o1...), or untick the built-in swap wallet box."
  );

  // HIGH-1 (disarmed setup card): Managed swap discloses automatic NOID sweep to pinned payout!
  await page.window.No1dSol.openSwap("alice-audit");
  await page.flush();
  const setupNote = page.byId("sol-ap-noid-sweep-note");
  assert.ok(setupNote, "#sol-ap-noid-sweep-note must render inside #sol-autopilot-setup for managed NOID wallet");
  assert.equal(
    textOf(setupNote),
    `Built-in Parano1d swap wallet will also automatically sweep remaining/refunded NOID back to your pinned payout address (${PAYOUT_ADDR}) when the swap ends.`
  );

  // LOW-1 (review box for refund_noid): shows swap wallet address + then sweep to payout!
  page.byId("sol-action-kind").value = "refund_noid";
  await page.byId("sol-action-kind").fire("change");
  await page.byId("sol-review-open-btn").click();
  await page.flush();
  const reviewText = textOf(page.byId("sol-review"));
  assert.match(
    reviewText,
    new RegExp(`Refund goes to.*${WALLET_ADDR} \\(then sweep to ${PAYOUT_ADDR}\\)`),
    "refund_noid review must state refund goes to swap wallet then sweep to payout"
  );

  // HIGH-1 (armed status block) & LOW-1 (refund_noid step copy):
  // Armed with Solana auto_sweep: false -> shows "Solana auto-sweep" Off AND separate "NOID auto-sweep" with PAYOUT_ADDR, plus "Refunded NOID to swap wallet"!
  apState = {
    ...apState,
    armed: true,
    valid: true,
    auto_sweep: false,
    sweep_to: null,
    last_step: "refund_noid",
  };
  await page.window.No1dSol.openSwap("alice-audit");
  await page.flush();
  const apCardText = textOf(page.byId("sol-autopilot-card"));
  assert.match(apCardText, /Solana auto-sweep.*Off \(manual sweep after completion\)/);
  assert.match(apCardText, new RegExp(`NOID auto-sweep.*${PAYOUT_ADDR}`));
  assert.match(apCardText, /Refunded NOID to swap wallet/);
  assert.doesNotMatch(apCardText, /Refunded NOID to payout/);

  // Non-managed swap omits NOID auto-sweep row and setup disclosure
  apState = { ...apState, armed: false, valid: false, last_step: null };
  await page.window.No1dSol.openSwap("alice-plain");
  await page.flush();
  assert.equal(page.byId("sol-ap-noid-sweep-note"), null);
});

test("Wave D Solana polish: readOnly mainnet program ID with Pinned on mainnet hint, session RPC note, EVM backup wording, and chainGlyph in header", async () => {
  const capPayload = {
    ...solOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    solDirConfigured: true,
    solDirExists: true,
    swaps: [],
    count: 0,
    programMode: true,
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/sol/state": () => ({ status: 200, body: capPayload }),
    }),
  });
  await page.byId("pg-sol-toggle").click();
  await page.flush();

  // Header renders Solana chain SVG mark when chainGlyph is available
  const titleEl = page.byId("sol-root").querySelector(".sol-title");
  assert.ok(titleEl && titleEl.querySelector("svg.chain-glyph.chain-sol"), "Solana panel header renders chainGlyph('sol', 'sm')");

  // Switch to Settings tab: mainnet program ID is readOnly with "Pinned on mainnet" hint + session RPC note
  await page.window.No1dSol.setTab("settings");
  await page.flush();
  const profSel = page.byId("sol-profile-select");
  profSel.value = "sol-mainnet";
  await profSel.fire("change");
  await page.flush();

  const progInp = page.byId("sol-program-id");
  assert.equal(progInp.readOnly, true, "#sol-program-id must be readOnly on sol-mainnet");
  assert.equal(progInp.getAttribute("readonly"), "", "#sol-program-id must set readonly attribute on sol-mainnet");
  const pinnedBefore = progInp.value;
  progInp.value = "FakeProgramId1111111111111111111111111111111";
  await progInp.fire("input");
  assert.equal(page.window.No1dSol.getState().programId, pinnedBefore, "mainnet oninput must not mutate pinned programId");
  assert.equal(textOf(page.byId("sol-program-id-hint")).trim(), "Pinned on mainnet");
  assert.match(textOf(page.byId("sol-session-note")), /current session/i);

  // Backup wording uses "for EVM swaps" (no hardcoded "for Ethereum swaps")
  const src = fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8");
  assert.ok(src.includes("for EVM swaps"), "sol-panel.js backup copy says 'for EVM swaps'");
  assert.equal(src.includes("for Ethereum swaps"), false, "sol-panel.js drops 'for Ethereum swaps'");
});
