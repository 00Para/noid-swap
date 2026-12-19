"use strict";

/**
 * Comprehensive offline tests for Step 3B (Bitcoin Frontend, Server Wiring & Program Mode):
 *  - Static CSP / XSS / no-secret-input-name / no-password-type scan of `btc-panel.js`, `btc.css`, `index.html`, and all rendered DOM controls
 *  - Standalone `server.js` integration: static files (`/btc-panel.js`, `/btc.css`), Host/Origin/Sec-Fetch-Site/`x-swap-token`,
 *    prototype pollution, `--demo`/`--mock` isolation, read-only `403` guard without `--allow-actions`, full `--btc-dir --allow-actions`
 *    lifecycle (keygen, encode/parse v4, create, intent, verify-equiv, tick, status, dry-run & typed-confirmed live send, zero `claim.hex`/secret leakage)
 *  - Program Mode `startProgramServer` / `programRequestHandler` integration: `newSwapAllowed` & `newSwapNotice` blocking BOTH `encode` and `create`,
 *    `folderGuard`, `makeOwnerOnlyDir`, `vault-check.json`, `program.tools` wiring, `/api/invitation/parse` routing ETH v1 + ERC-20 v2 + BTC v4 + BTC Mainnet `409`,
 *    `srv.maxBody === 16384`, and unmodified `swapSet.summary()` keys
 *  - Offline DOM integration (`btc-panel.js` + `operator.js` + `program.js`): lazy boot invariant, `#btc-toggle` & `#pg-btc-toggle`,
 *    Mainnet fail-closed banner + disabled buttons, v4 invite paste handoff from `program.js` vs ETH v1 staying in ETH form,
 *    Signet tip & WIF keygen auto-fill (never displaying WIF), Bob required bundle vs Alice disabled bundle, Alice `FundNoid` display,
 *    `equivStatus` badge & `Verify Equiv Receipt`, Alice `refund_noid` label & confirmation, dry-run vs typed-confirm unlock, RBF `--replace`, stale-selection guard.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const { createServer, parseArgs } = require("../server");
const btcOps = require("../lib/btc-ops");
const btcInv = require("../lib/btc-invitation");
const inv = require("../lib/invitation");
const secrets = require("../lib/secrets");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { makeEnv } = require("./program-harness");
const { makeSettings, BOB_ETH, BOB_NOID, ALICE_NOID, noidAddress } = require("./steps-fixtures/settings");

const APP = path.join(__dirname, "..");
const REPO = path.resolve(APP, "..", "..");
const vaultMod = require(path.join(REPO, "desktop", "lib", "vault.js"));

// Valid secp256k1 compressed pubkeys (G and 2G) and valid Signet P2WPKH/P2WSH addresses
const PUB_ALICE = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PUB_BOB = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const SIGNET_P2WPKH = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const SIGNET_P2WSH = "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7";
const TEST_CONTRACT_ROOT = noidAddress(0xd5);
const PASSPHRASE = "btc-ui-server-passphrase-00";
const HEX64_A = "aa".repeat(32);
const PREIMAGE_CANARY = "de".repeat(32);
const CLAIM_HEX_CANARY = `02000000000101${"11".repeat(32)}0000000000ffffffff01${PREIMAGE_CANARY}00000000`;
const WIF_CANARY = "cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87JcbXMTcA";

function makeTempDir(t, prefix = "noid-btc-ui-") {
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
  child.stdin.on("data", () => {});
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

function makeBtcSwapJson({
  role = "alice",
  profile = "btc-signet",
  phase = "created",
  sats = "100000",
  amountMicronoid = "10000000",
  locktime = 330100,
  equivVerified = false,
  equivReceiptSha256 = null,
  equivImageId = null,
  pendingIntent = null,
  noidFundedFinal = false,
  lastVerdict = null,
  observedFundingTxid = null,
  observedFundingVout = null,
} = {}) {
  const network = profile === "btc-mainnet" ? "mainnet" : profile === "btc-regtest" ? "regtest" : "signet";
  const obj = {
    version: 1,
    chain: "btc",
    role,
    phase,
    created_at: 1735000000,
    equiv_verified: equivVerified,
    equiv_receipt_sha256: equivReceiptSha256,
    equiv_image_id: equivImageId,
    noid_funded_final: noidFundedFinal,
    last_verdict: lastVerdict,
    observed_funding_txid: observedFundingTxid,
    observed_funding_vout: observedFundingVout,
    pending_intent: pendingIntent,
    public: {
      contract_version: 1,
      variant: "raw",
      h_create: 300000,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      amount_micronoid: amountMicronoid,
      max_fee_micronoid: "10000",
      noid_claim_authority: ALICE_NOID,
      hashlock: HEX64_A,
      contract_root: TEST_CONTRACT_ROOT,
      lock_by_height: 300078,
      deadline_height: 301500,
      btc: {
        profile,
        network,
        sats,
        locktime,
        alice_btc_pubkey: PUB_ALICE,
        bob_btc_pubkey: PUB_BOB,
        p2wsh_address: SIGNET_P2WSH,
        redeem_script_hex: "6382012088a820" + HEX64_A,
      },
    },
  };
  if (role === "alice") {
    obj.sealed_secret = { version: 1, ct: "BTC_SECRET_CT_MUST_NOT_LEAK" };
  }
  return obj;
}

function makeSignetInviteCode() {
  return btcOps.buildAndEncodeBtcInvitation({
    profile: "btc-signet",
    noid_amount: "10",
    btc_amount: "0.001",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_BOB,
  });
}

function makeMainnetV4Code() {
  const rawJson = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 4,
    chain: "bitcoin",
    network: "mainnet",
    contract_version: 1,
    noid_micronoid: "10000000",
    btc_sats: "100000",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_BOB,
  });
  const payload = Buffer.from(rawJson, "utf8");
  const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, 4);
  return { rawJson, code: "no1dinv1:" + Buffer.concat([payload, csum]).toString("base64url") };
}

function makeMockCliDeps(swapDir, { passphraseLog = [], spawnLog = [], secretFilesSeen = [] } = {}) {
  const handleCmd = (bin, args, opts) => {
    const passVal = opts && opts.env ? opts.env.SWAP_PASSPHRASE : undefined;
    const isLiveJs = args[0] === "/fake/btc-live.js" || (typeof args[0] === "string" && args[0].endsWith("live.js"));
    passphraseLog.push({ isLiveJs, bin: path.basename(bin), hasPass: Boolean(passVal), passVal, args: [...args] });
    spawnLog.push({ bin, args: [...args], env: { ...(opts && opts.env) } });

    if (isLiveJs && args[1] === "tip") {
      return { code: 0, stdout: JSON.stringify({ network: "signet", tipHeight: 330050, dualVerified: args.includes("--require-dual"), warnings: [] }) };
    }
    if (isLiveJs && args[1] === "keygen") {
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, `${WIF_CANARY}\n`, { mode: 0o600 });
      return { code: 0, stdout: JSON.stringify({ network: "signet", address: SIGNET_P2WPKH, pubkey: PUB_BOB, out: outPath }) };
    }
    if (isLiveJs && args[1] === "status") {
      return { code: 0, stdout: JSON.stringify({ funded: true, confirmations: 3, preimage: PREIMAGE_CANARY, revealedSecret: PREIMAGE_CANARY, warnings: [] }) };
    }
    if (isLiveJs && (args[1] === "lock" || args[1] === "claim" || args[1] === "refund")) {
      const act = args[1];
      const sent = args.includes("--send");
      if (act === "claim") {
        const sfIdx = args.indexOf("--secret-file");
        if (sfIdx >= 0 && args[sfIdx + 1]) {
          const sf = args[sfIdx + 1];
          const st = fs.lstatSync(sf);
          const content = fs.readFileSync(sf, "utf8").trim();
          secretFilesSeen.push({ path: sf, mode: st.mode & 0o777, content });
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            action: "claim",
            sent,
            txid: "cc".repeat(32),
            hex: CLAIM_HEX_CANARY,
            preimage: PREIMAGE_CANARY,
            warnings: [],
          }),
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          action: act,
          sent,
          txid: "bb".repeat(32),
          hex: `0200000001${act}rawhexcanary`,
          rawTx: `0200000001${act}rawtxcanary`,
          vsize: 160,
          feeSats: 320,
          warnings: [],
        }),
      };
    }

    if (args[0] === "btc" && args[1] === "new-alice") {
      const outPath = args[args.indexOf("--out") + 1];
      const bundlePath = args[args.indexOf("--bundle") + 1];
      const obj = makeBtcSwapJson({ role: "alice", profile: "btc-signet", phase: "created" });
      fs.writeFileSync(outPath, JSON.stringify(obj, null, 2), "utf8");
      if (bundlePath) fs.writeFileSync(bundlePath, JSON.stringify({ version: 1, hashlock: HEX64_A, contract_opening_hex: "11".repeat(40) }), "utf8");
      return { code: 0, stdout: JSON.stringify({ created: true, role: "alice" }) };
    }
    if (args[0] === "btc" && args[1] === "new-bob") {
      const outPath = args[args.indexOf("--out") + 1];
      const obj = makeBtcSwapJson({ role: "bob", profile: "btc-signet", phase: "created", equivVerified: false });
      fs.writeFileSync(outPath, JSON.stringify(obj, null, 2), "utf8");
      return { code: 0, stdout: JSON.stringify({ created: true, role: "bob" }) };
    }
    if (args[0] === "btc" && args[1] === "verify-equiv") {
      const swapPath = args[args.indexOf("--swap") + 1];
      const cur = JSON.parse(fs.readFileSync(swapPath, "utf8"));
      cur.equiv_verified = true;
      cur.equiv_receipt_sha256 = "ee".repeat(32);
      cur.equiv_image_id = btcOps.EQUIV_IMAGE_ID_HEX;
      fs.writeFileSync(swapPath, JSON.stringify(cur, null, 2), "utf8");
      return { code: 0, stdout: JSON.stringify({ equiv_verified: true, image_id: btcOps.EQUIV_IMAGE_ID_HEX }) };
    }
    if (args[0] === "btc" && args[1] === "intent" && args[2] === "set") {
      const swapPath = args[args.indexOf("--swap") + 1];
      const kind = args[args.indexOf("--kind") + 1];
      const noteIdx = args.indexOf("--note");
      const note = noteIdx >= 0 ? args[noteIdx + 1] : null;
      const cur = JSON.parse(fs.readFileSync(swapPath, "utf8"));
      cur.pending_intent = { kind, created_at: 1735000100, note };
      fs.writeFileSync(swapPath, JSON.stringify(cur, null, 2), "utf8");
      return { code: 0, stdout: JSON.stringify({ ok: true, kind }) };
    }
    if (args[0] === "btc" && args[1] === "intent" && args[2] === "clear") {
      const swapPath = args[args.indexOf("--swap") + 1];
      const cur = JSON.parse(fs.readFileSync(swapPath, "utf8"));
      cur.pending_intent = null;
      fs.writeFileSync(swapPath, JSON.stringify(cur, null, 2), "utf8");
      return { code: 0, stdout: JSON.stringify({ ok: true, cleared: true }) };
    }
    if (args[0] === "btc" && args[1] === "tick") {
      const swapPath = args[args.indexOf("--swap") + 1];
      if (args.includes("--write")) {
        const cur = JSON.parse(fs.readFileSync(swapPath, "utf8"));
        cur.phase = "noid_funded";
        cur.noid_funded_final = true;
        cur.last_verdict = {
          action: "lock_btc",
          reason: null,
          blockers: [],
          noid_tip: 300050,
          btc_tip: 249990,
          checked_at: Math.floor(Date.now() / 1000),
        };
        fs.writeFileSync(swapPath, JSON.stringify(cur, null, 2), "utf8");
      }
      return { code: 0, stdout: JSON.stringify({ phase_after: "noid_funded", notes: [], warnings: [] }) };
    }
    if (args[0] === "btc" && args[1] === "secret") {
      return { code: 0, stdout: `${PREIMAGE_CANARY}\n` };
    }
    if (args[0] === "btc" && args[1] === "claim") {
      const submitted = args.includes("--submit");
      return { code: 0, stdout: JSON.stringify({ submitted, txid: "dd".repeat(32), warnings: [] }) };
    }
    return { code: 1, stdout: "", stderr: `Unexpected command: ${bin} ${args.join(" ")}` };
  };

  return {
    btcDir: swapDir,
    spawn: (bin, args, opts) => makeFakeSpawnChild(handleCmd(bin, args, opts)),
    fastKdf: true,
    swapCliPath: "/fake/swap-cli",
    equivProvePath: "/fake/equiv-prove",
    liveJsPath: "/fake/btc-live.js",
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

// ------------------------------------------------------------------ 1. Static CSP, XSS, and secret-free DOM scan

test("static: btc-panel.js, btc.css, and index.html pass strict CSP, XSS-sink, and no-secret-input-name checks across all rendered states", async (t) => {
  const stripComments = (raw) => raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");

  const btcPanelSrc = stripComments(fs.readFileSync(path.join(APP, "btc-panel.js"), "utf8"));
  assert.doesNotMatch(
    btcPanelSrc,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i
  );
  assert.doesNotMatch(btcPanelSrc, /fetch\(\s*["'`]https?:/i, "btc-panel.js must never fetch external URLs directly");

  const btcCss = fs.readFileSync(path.join(APP, "btc.css"), "utf8");
  assert.doesNotMatch(btcCss, /url\(\s*["']?https?:/i, "btc.css must not load external URLs");

  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/btc\.css">/);
  assert.match(html, /<button\s+id="btc-toggle"[^>]*>Bitcoin<\/button>/);
  assert.match(html, /<div\s+id="btc-root"\s+class="btc-root"\s+hidden><\/div>/);
  assert.match(html, /<script\s+src="\/btc-panel\.js"><\/script>/);

  // Render panel in offline DOM with an active swap and scan ALL controls across action modes and roles.
  const tmpDir = makeTempDir(t, "noid-btc-scan-");
  const swapPath = path.join(tmpDir, "scan-bob.btc.json");
  fs.writeFileSync(swapPath, JSON.stringify(makeBtcSwapJson({ role: "bob", phase: "noid_funded" })), "utf8");
  const publicSwap = btcOps.readBtcSwapPublic(swapPath);

  const page = await loadPage({
    btcUi: true,
    hash: "#token=ui-btc-static-tok",
    fetch: F.router({
      "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
      "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
      "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
      "GET /api/btc/state": () => ({
        status: 200,
        body: { ...btcOps.getCapabilities(null, {}), btcDirConfigured: true, swaps: [publicSwap], count: 1 },
      }),
    }),
  });
  await page.byId("btc-toggle").click();
  await page.flush();

  const btcRoot = page.byId("btc-root");
  assert.equal(btcRoot.hidden, false);

  const scanControls = () => {
    const controls = btcRoot.all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select");
    assert.ok(controls.length >= 20, `expected >= 20 controls, got ${controls.length}`);
    for (const c of controls) {
      const sig = `${c.attrs.type || ""} ${c.attrs.id || ""} ${c.attrs.name || ""} ${c.attrs.placeholder || ""}`;
      assert.doesNotMatch(sig, /pass(word|phrase)?|secret|recovery|mnemonic|seed|private|invite|\bkey\b|token/i, sig);
      assert.notEqual(c.attrs.type, "password");
    }
    for (const lbl of btcRoot.all((n) => n.tag === "label")) {
      assert.doesNotMatch(textOf(lbl), /passphrase|recovery code|private key|invite secret|master secret/i, textOf(lbl));
    }
  };

  for (const act of ["lock", "claim", "refund", "claim_noid"]) {
    page.byId("btc-action-kind").value = act;
    await page.byId("btc-action-kind").fire("change");
    if (act === "lock") {
      page.byId("btc-op-replace").checked = true;
      await page.byId("btc-op-replace").fire("change");
      assert.ok(page.byId("btc-op-replace-txid"), "lock + replace must render #btc-op-replace-txid");
    }
    scanControls();
  }
  page.byId("btc-create-role").value = "bob";
  await page.byId("btc-create-role").fire("change");
  scanControls();
});

// ------------------------------------------------------------------ 2. Standalone server.js integration

test("standalone server.js enforces read-only 403 guard, demo/mock btcDir isolation, serves assets, runs full --btc-dir --allow-actions lifecycle with zero claim.hex/secret leakage", async (t) => {
  const btcDir = makeTempDir(t, "noid-btc-standalone-");
  const dummyRunDir = makeTempDir(t, "noid-btc-dummy-run-");
  const prevPass = process.env.SWAP_PASSPHRASE;
  const prevBtcDir = process.env.NOID_BTC_DIR;
  t.after(() => {
    if (prevPass === undefined) delete process.env.SWAP_PASSPHRASE;
    else process.env.SWAP_PASSPHRASE = prevPass;
    if (prevBtcDir === undefined) delete process.env.NOID_BTC_DIR;
    else process.env.NOID_BTC_DIR = prevBtcDir;
  });

  delete process.env.SWAP_PASSPHRASE;
  delete process.env.NOID_BTC_DIR;
  assert.equal(parseArgs(["--btc-dir", btcDir, "--wallet-path", "/tmp/w.json"]).btcDir, btcDir);
  assert.equal(parseArgs(["--btc-dir", btcDir, "--wallet-path", "/tmp/w.json"]).walletPath, "/tmp/w.json");

  // --demo and --mock MUST NOT auto-bind runDirs[0] as btcDir
  for (const modeFlag of [{ demo: true }, { mock: true }]) {
    const demoSrv = createServer({
      ...parseArgs([]),
      ...modeFlag,
      runDirs: [dummyRunDir],
      host: "127.0.0.1",
    });
    t.after(() => demoSrv.close());
    const demoSt = await dispatchNodeHandler(demoSrv.listeners("request")[0], "GET", "/api/btc/state", { token: demoSrv.runToken });
    assert.equal(demoSt.status, 200);
    assert.equal(demoSt.body.btcDirConfigured, false, "demo/mock mode must not auto-bind runDirs[0] as btcDir");
  }

  // Stage a swap + 0600 WIF + receipt inside btcDir for read-only vs actions testing
  fs.writeFileSync(
    path.join(btcDir, "ro-bob.btc.json"),
    JSON.stringify(
      makeBtcSwapJson({
        role: "bob",
        phase: "noid_funded",
        noidFundedFinal: true,
        equivVerified: true,
        equivReceiptSha256: "ee".repeat(32),
        equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
        lastVerdict: {
          action: "lock_btc",
          reason: null,
          blockers: [],
          noid_tip: 300050,
          btc_tip: 249990,
          checked_at: Math.floor(Date.now() / 1000),
        },
      })
    ),
    "utf8"
  );
  fs.writeFileSync(path.join(btcDir, "ro-bob.wif"), `${WIF_CANARY}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(btcDir, "alice.receipt.bin"), Buffer.from("fake-receipt-bytes"), { mode: 0o600 });

  // Read-only standalone server (allowActions: false) refuses ALL mutating routes with 403
  const roSrv = createServer({
    ...parseArgs([]),
    mock: true,
    host: "127.0.0.1",
    btc: makeMockCliDeps(btcDir, {}),
  });
  t.after(() => roSrv.close());
  const roHandler = roSrv.listeners("request")[0];
  const roToken = roSrv.runToken;

  for (const [route, body] of [
    ["/api/btc/keygen", { name: "new.wif" }],
    ["/api/btc/swaps/create", { id: "x", role: "alice", profile: "btc-signet" }],
    ["/api/btc/swaps/intent", { id: "ro-bob", op: "clear" }],
    ["/api/btc/swaps/verify-equiv", { id: "ro-bob", receipt_file: "alice.receipt.bin" }],
    ["/api/btc/swaps/tick", { id: "ro-bob", write: true, noid_rpc: "http://127.0.0.1:9601", allow_single_node: true }],
    ["/api/btc/swaps/action", { id: "ro-bob", action: "lock", key_file: "ro-bob.wif", send: true, typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET" }],
    ["/api/btc/swaps/action", { id: "ro-bob", action: "claim_noid", send: true, typedConfirm: "SEND CLAIM_NOID 10 NOID ON SIGNET", noid_rpc: "http://127.0.0.1:9601", allow_single_node: true }],
  ]) {
    const blocked = await dispatchNodeHandler(roHandler, "POST", route, { token: roToken, body });
    assert.equal(blocked.status, 403, `read-only standalone server must return 403 for mutating ${route}`);
  }

  // Read-only routes stay permitted without --allow-actions
  const roTip = await dispatchNodeHandler(roHandler, "POST", "/api/btc/tip", { token: roToken, body: { require_dual: true } });
  assert.equal(roTip.status, 200);
  const roTickDry = await dispatchNodeHandler(roHandler, "POST", "/api/btc/swaps/tick", {
    token: roToken,
    body: { id: "ro-bob", write: false, noid_rpc: "http://127.0.0.1:9601", allow_single_node: true },
  });
  assert.equal(roTickDry.status, 200);
  // H-2: /api/btc/swaps/action is ALWAYS mutating -> standalone read-only mode (allowActions: false)
  // returns 403 for BOTH send: false and send: true!
  const roActDry = await dispatchNodeHandler(roHandler, "POST", "/api/btc/swaps/action", {
    token: roToken,
    body: { id: "ro-bob", action: "lock", key_file: "ro-bob.wif", send: false },
  });
  assert.equal(roActDry.status, 403, "read-only standalone server must return 403 for /api/btc/swaps/action even when send: false");

  // Full Bitcoin-only standalone actions server (--btc-dir --allow-actions, no WSL required!)
  const passphraseLog = [];
  const secretFilesSeen = [];
  const srv = createServer({
    ...parseArgs([]),
    host: "127.0.0.1",
    allowActions: true,
    btc: makeMockCliDeps(btcDir, { passphraseLog, secretFilesSeen }),
  });
  t.after(() => srv.close());
  const handler = srv.listeners("request")[0];
  const token = srv.runToken;

  // Static files
  for (const [route, file, typePrefix] of [
    ["/btc-panel.js", "btc-panel.js", "text/javascript"],
    ["/btc.css", "btc.css", "text/css"],
    ["/release-scope.js", "release-scope.js", "text/javascript"],
  ]) {
    const r = await dispatchNodeHandler(handler, "GET", route);
    assert.equal(r.status, 200);
    assert.match(r.headers["content-type"], new RegExp(typePrefix));
    assert.equal(r.raw, fs.readFileSync(path.join(APP, file), "utf8"));
  }

  // Host / Token / Sec-Fetch-Site / Origin / Prototype pollution / Secret body rejection
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/btc/state", { host: "evil.example:8787", token })).status, 403);
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/btc/state", { token: "wrong" })).status, 401);
  assert.equal((await dispatchNodeHandler(handler, "GET", "/api/btc/state", { token, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await dispatchNodeHandler(handler, "POST", "/api/btc/invitation/parse", { token, omitOrigin: true, body: { code: "x" } })).status, 403);
  for (const rawProto of [
    '{"__proto__":{"polluted":true},"code":"x"}',
    '{"constructor":{"prototype":{"polluted":true}},"code":"x"}',
    '{"prototype":{"polluted":true},"code":"x"}',
  ]) {
    const pr = await dispatchNodeHandler(handler, "POST", "/api/btc/invitation/parse", { token, rawBody: rawProto });
    assert.equal(pr.status, 400);
  }
  assert.equal(({}).polluted, undefined);
  assert.equal((await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/create", { token, body: { id: "bad", passphrase: PASSPHRASE } })).status, 400);

  // Without SWAP_PASSPHRASE: passphraseReady === false, Alice create fails with 409 PASSPHRASE_UNAVAILABLE
  const stLocked = await dispatchNodeHandler(handler, "GET", "/api/btc/state", { token });
  assert.equal(stLocked.status, 200);
  assert.equal(stLocked.body.passphraseReady, false);
  assert.equal(stLocked.body.btcDirConfigured, true);
  assert.equal(stLocked.body.programMode, false);

  const lockedAlice = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/create", {
    token,
    body: {
      id: "alice-locked",
      role: "alice",
      profile: "btc-signet",
      alice_btc_pubkey: PUB_ALICE,
      bob_btc_pubkey: PUB_BOB,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      noid_amount: "10",
      btc_amount: "0.001",
      h_create: "300000",
      locktime: "330100",
    },
  });
  assert.equal(lockedAlice.status, 409);
  assert.equal(lockedAlice.body.code, "PASSPHRASE_UNAVAILABLE");

  // Keygen creates 0600 .wif file and NEVER returns WIF material
  const kg = await dispatchNodeHandler(handler, "POST", "/api/btc/keygen", { token, body: { profile: "btc-signet", name: "alice-gen.wif" } });
  assert.equal(kg.status, 200, JSON.stringify(kg.body));
  assert.equal(kg.body.keyFile, "alice-gen.wif");
  assert.equal(kg.body.pubkey, PUB_BOB);
  assert.ok(!kg.raw.includes(WIF_CANARY), "keygen response must NEVER leak WIF bytes");
  assert.equal(secrets.hasSecretField(kg.body), false);
  if (process.platform !== "win32") {
    assert.equal(fs.lstatSync(path.join(btcDir, "alice-gen.wif")).mode & 0o777, 0o600);
  }

  // Encode & Parse v4 round-trip
  const enc = await dispatchNodeHandler(handler, "POST", "/api/btc/invitation/encode", {
    token,
    body: { profile: "btc-signet", noid_amount: "10", btc_amount: "0.001", bob_noid: BOB_NOID, bob_btc_pubkey: PUB_BOB },
  });
  assert.equal(enc.status, 200);
  assert.ok(enc.body.canonicalCode.startsWith("no1dinv1:"));
  const parsed = await dispatchNodeHandler(handler, "POST", "/api/btc/invitation/parse", { token, body: { code: enc.body.canonicalCode } });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.fields.btc_sats, "100000");

  // Set server SWAP_PASSPHRASE -> Alice & Bob full lifecycle
  process.env.SWAP_PASSPHRASE = PASSPHRASE;
  const stReady = await dispatchNodeHandler(handler, "GET", "/api/btc/state", { token });
  assert.equal(stReady.body.passphraseReady, true);
  assert.ok(!stReady.raw.includes(PASSPHRASE));

  // Create Alice & Bob swaps
  const aliceCreated = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/create", {
    token,
    body: {
      id: "alice-live",
      role: "alice",
      profile: "btc-signet",
      alice_btc_pubkey: PUB_ALICE,
      bob_btc_pubkey: PUB_BOB,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      noid_amount: "10",
      btc_amount: "0.001",
      h_create: "300000",
      locktime: "330100",
    },
  });
  assert.equal(aliceCreated.status, 200, JSON.stringify(aliceCreated.body));
  assert.equal(aliceCreated.body.swap.id, "alice-live");
  assert.equal(typeof aliceCreated.body.bundleJson, "string", "L-5: Alice create must return public bundleJson");
  assert.equal(JSON.parse(aliceCreated.body.bundleJson).hashlock, HEX64_A);
  assert.ok(!aliceCreated.raw.includes(PASSPHRASE));
  assert.equal(secrets.hasSecretField(aliceCreated.body), false);

  // M-3: Standalone HTTP mode supports large (> 16 KiB) /api/btc/swaps/create with receipt_base64 (4 MiB body cap)
  const bigReceiptB64 = Buffer.alloc(24 * 1024, 0x42).toString("base64");
  const bobLargeCreate = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/create", {
    token,
    body: {
      id: "bob-large-receipt",
      role: "bob",
      profile: "btc-signet",
      alice_btc_pubkey: PUB_ALICE,
      bob_btc_pubkey: PUB_BOB,
      bob_noid: BOB_NOID,
      noid_amount: "10",
      btc_amount: "0.001",
      locktime: "330100",
      bundle: { version: 1, contract_opening_hex: "11".repeat(40), hashlock: HEX64_A },
      receipt_base64: bigReceiptB64,
    },
  });
  assert.equal(bobLargeCreate.status, 200, JSON.stringify(bobLargeCreate.body));

  const bobCreated = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/create", {
    token,
    body: {
      id: "bob-live",
      role: "bob",
      profile: "btc-signet",
      alice_btc_pubkey: PUB_ALICE,
      bob_btc_pubkey: PUB_BOB,
      bob_noid: BOB_NOID,
      noid_amount: "10",
      btc_amount: "0.001",
      locktime: "330100",
      bundle: { version: 1, contract_opening_hex: "11".repeat(40), hashlock: HEX64_A },
    },
  });
  assert.equal(bobCreated.status, 200, JSON.stringify(bobCreated.body));
  assert.equal(bobCreated.body.swap.equivStatus.verified, false);

  // Verify Equiv Receipt
  const eqRes = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/verify-equiv", {
    token,
    body: { id: "bob-live", receipt_file: "alice.receipt.bin" },
  });
  assert.equal(eqRes.status, 200, JSON.stringify(eqRes.body));
  assert.equal(eqRes.body.swap.equivStatus.verified, true);
  assert.equal(eqRes.body.swap.equivStatus.imageIdMatchesPinned, true);

  // Intent set + clear
  const intSet = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/intent", {
    token,
    body: { id: "bob-live", op: "set", kind: "lock_btc", note: "test" },
  });
  assert.equal(intSet.status, 200);
  assert.equal(intSet.body.swap.pendingIntent.kind, "lock_btc");
  const intClr = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/intent", {
    token,
    body: { id: "bob-live", op: "clear" },
  });
  assert.equal(intClr.status, 200);
  assert.equal(intClr.body.swap.pendingIntent, null);

  // Tick --write & Live Status (status MUST strip preimage/revealedSecret!)
  const tk = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/tick", {
    token,
    body: { id: "bob-live", write: true, noid_rpc: "http://127.0.0.1:9601", allow_single_node: true },
  });
  assert.equal(tk.status, 200);
  assert.equal(tk.body.swap.phase, "noid_funded");

  const stRes = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/status", {
    token,
    body: { id: "bob-live", require_dual: true },
  });
  assert.equal(stRes.status, 200);
  assert.ok(!stRes.raw.includes(PREIMAGE_CANARY), "status must never leak preimage");
  assert.equal(secrets.hasSecretField(stRes.body), false);

  // Bob lock dry-run (withholds hex/rawTx!), missing confirm 400, then typed-confirmed live send (also withholds hex/rawTx!)
  const lockDry = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/action", {
    token,
    body: { id: "bob-live", action: "lock", key_file: "ro-bob.wif", send: false },
  });
  assert.equal(lockDry.status, 200, JSON.stringify(lockDry.body));
  assert.equal(lockDry.body.dryRun, true);
  assert.equal(lockDry.body.result.hex, undefined, "H-2: lock dry-run must withhold signed tx hex");
  assert.equal(lockDry.body.result.rawTx, undefined);
  assert.equal(lockDry.body.result.hexWithheld, true);
  assert.ok(!lockDry.raw.includes("lockrawhexcanary"));
  assert.ok(!lockDry.raw.includes("lockrawtxcanary"));

  const lockNoConfirm = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/action", {
    token,
    body: { id: "bob-live", action: "lock", key_file: "ro-bob.wif", send: true },
  });
  assert.equal(lockNoConfirm.status, 400);
  assert.equal(lockNoConfirm.body.code, "CONFIRM_REQUIRED");

  const lockSend = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/action", {
    token,
    body: {
      id: "bob-live",
      action: "lock",
      key_file: "ro-bob.wif",
      send: true,
      typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
    },
  });
  assert.equal(lockSend.status, 200, JSON.stringify(lockSend.body));
  assert.equal(lockSend.body.sent, true);
  assert.equal(lockSend.body.result.hex, undefined, "H-2: lock live send must withhold signed tx hex");
  assert.equal(lockSend.body.result.rawTx, undefined);
  assert.equal(lockSend.body.result.hexWithheld, true);

  // Alice claim: streams secret into 0600 temp file, deletes it afterward, NEVER passes SWAP_PASSPHRASE to live.js, NEVER leaks claim.hex or preimage!
  const claimSend = await dispatchNodeHandler(handler, "POST", "/api/btc/swaps/action", {
    token,
    body: {
      id: "alice-live",
      action: "claim",
      key_file: "alice-gen.wif",
      to: SIGNET_P2WPKH,
      send: true,
      typedConfirm: "SEND CLAIM 0.001 BTC ON SIGNET",
    },
  });
  assert.equal(claimSend.status, 200, JSON.stringify(claimSend.body));
  assert.equal(claimSend.body.sent, true);
  assert.equal(claimSend.body.result.hex, undefined, "raw claim.hex must be withheld");
  assert.equal(claimSend.body.result.hexWithheld, true);
  assert.ok(!claimSend.raw.includes(CLAIM_HEX_CANARY), "claim.hex canary must never appear in HTTP response");
  assert.ok(!claimSend.raw.includes(PREIMAGE_CANARY), "preimage canary must never appear in HTTP response");
  assert.ok(!claimSend.raw.includes(PASSPHRASE), "passphrase must never appear in HTTP response");
  assert.equal(secrets.hasSecretField(claimSend.body), false);

  assert.ok(secretFilesSeen.length >= 1, "claim must pass temp secret file to live.js");
  if (process.platform !== "win32") {
    assert.equal(secretFilesSeen[0].mode, 0o600);
  }
  assert.equal(secretFilesSeen[0].content, PREIMAGE_CANARY);
  assert.equal(fs.existsSync(secretFilesSeen[0].path), false, "temp secret file must be securely wiped and deleted");
  assert.equal(passphraseLog.filter((e) => e.isLiveJs && e.hasPass).length, 0, "live.js must NEVER receive SWAP_PASSPHRASE");
});

// ------------------------------------------------------------------ 3. Program Mode integration

test("program mode: /api/invitation/parse routes ETH v1, ERC-20 v2, BTC v4 & BTC Mainnet 409; enforces vault/newSwapAllowed/newSwapNotice on BOTH encode & create, folderGuard, maxBody === 16384, and unmodified summary keys", async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const existingEthSwap = env.addSwap({ role: "alice" });

  const btcDir = path.join(env.dataDir, "btc");
  const { srv, api } = await env.start({
    btc: makeMockCliDeps(btcDir, {}),
  });

  // Assert srv.maxBody === 16384 & unmodified swapSet.summary() keys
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

  // Unmarked request to srv.handler is refused (403)
  const unmarkedRes = await dispatchNodeHandler(srv.handler, "GET", "/btc-panel.js", {
    host: "app",
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(unmarkedRes.status, 403);

  // Static files via scheme adapter
  assert.equal((await api("GET", "/btc-panel.js", undefined, { "x-swap-token": undefined })).status, 200);
  assert.equal((await api("GET", "/btc.css", undefined, { "x-swap-token": undefined })).status, 200);

  // Prototype pollution on Program Mode /api/btc/*
  const protoRes = await api("POST", "/api/btc/invitation/parse", '{"__proto__":{"polluted":true},"code":"x"}');
  assert.equal(protoRes.status, 400);
  assert.equal(({}).polluted, undefined);

  // POST /api/invitation/parse: ETH v1 + ERC-20 v2 + damaged ETH + BTC v4 Signet + BTC v4 Mainnet 409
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

  // Damaged ETH code keeps exact ETH error
  const badEth = ethCode.slice(0, -1) + (ethCode.endsWith("A") ? "B" : "A");
  const badEthRes = await api("POST", "/api/invitation/parse", { code: badEth });
  assert.equal(badEthRes.status, 422);
  assert.equal(badEthRes.body.error, inv.parseCode(badEth).why);

  // BTC v4 Signet code & JSON
  const btcBuilt = makeSignetInviteCode();
  const btcRes = await api("POST", "/api/invitation/parse", { code: btcBuilt.code });
  assert.equal(btcRes.status, 200, JSON.stringify(btcRes.body));
  assert.equal(btcRes.body.chain, "bitcoin");
  assert.equal(btcRes.body.fields.btc_sats, "100000");
  assert.equal(btcRes.body.canonicalCode, btcBuilt.canonicalCode);
  assert.equal(btcRes.body.mainnetBlocked, false);

  // BTC v4 Mainnet code & JSON -> 200 OK now that BTC_MAINNET_ENABLED = true
  const mainV4 = makeMainnetV4Code();
  for (const input of [mainV4.code, mainV4.rawJson]) {
    const mRes = await api("POST", "/api/invitation/parse", { code: input });
    assert.equal(mRes.status, 200);
    assert.equal(mRes.body.ok, true);
    assert.equal(mRes.body.chain, "bitcoin");
    assert.equal(mRes.body.network, "mainnet");
    assert.equal(mRes.body.profile, "btc-mainnet");
    assert.equal(mRes.body.mainnetBlocked, false);
  }

  const encodeBody = {
    profile: "btc-signet",
    noid_amount: "10",
    btc_amount: "0.001",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_BOB,
  };
  const createAliceBody = {
    id: "pg-signet-1",
    role: "alice",
    profile: "btc-signet",
    alice_btc_pubkey: PUB_ALICE,
    bob_btc_pubkey: PUB_BOB,
    alice_noid: ALICE_NOID,
    bob_noid: BOB_NOID,
    noid_amount: "10",
    btc_amount: "0.001",
    h_create: "300000",
    locktime: "330100",
  };
  const createBobBody = {
    id: "pg-signet-bob",
    role: "bob",
    profile: "btc-signet",
    alice_btc_pubkey: PUB_ALICE,
    bob_btc_pubkey: PUB_BOB,
    bob_noid: BOB_NOID,
    noid_amount: "10",
    btc_amount: "0.001",
    locktime: "330100",
    bundle: { version: 1, contract_opening_hex: "11".repeat(40), hashlock: HEX64_A },
  };

  // Vault locked blocks BOTH encode AND create (409 PASSPHRASE_UNAVAILABLE), allows GET /api/btc/state
  env.vaultState.ready = false;
  const lockedState = await api("GET", "/api/btc/state");
  assert.equal(lockedState.status, 200);
  assert.equal(lockedState.body.programMode, true);
  assert.equal(lockedState.body.passphraseReady, false);

  assert.equal((await api("POST", "/api/btc/invitation/encode", encodeBody)).status, 409);
  assert.equal((await api("POST", "/api/btc/invitation/encode", encodeBody)).body.code, "PASSPHRASE_UNAVAILABLE");
  const lockedCreate = await api("POST", "/api/btc/swaps/create", createAliceBody);
  assert.equal(lockedCreate.status, 409);
  assert.equal(lockedCreate.body.code, "PASSPHRASE_UNAVAILABLE");
  env.vaultState.ready = true;

  // Unconfirmed recovery (newSwapAllowed === false) blocks BOTH encode AND create with 409 NEW_SWAP_BLOCKED
  env.vaultState.confirmed = false;
  const unconfEncode = await api("POST", "/api/btc/invitation/encode", encodeBody);
  assert.equal(unconfEncode.status, 409);
  assert.equal(unconfEncode.body.code, "NEW_SWAP_BLOCKED");
  const unconfCreate = await api("POST", "/api/btc/swaps/create", createBobBody);
  assert.equal(unconfCreate.status, 409);
  assert.equal(unconfCreate.body.code, "NEW_SWAP_BLOCKED");
  env.vaultState.confirmed = true;

  // Signed emergency pause (newSwapNotice) blocks BOTH encode AND create with 409 NEW_SWAP_PAUSED
  env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: true, unsafeNote: "Paused for upgrade" });
  const pausedEncode = await api("POST", "/api/btc/invitation/encode", encodeBody);
  assert.equal(pausedEncode.status, 409);
  assert.equal(pausedEncode.body.code, "NEW_SWAP_PAUSED");
  const pausedCreate = await api("POST", "/api/btc/swaps/create", createBobBody);
  assert.equal(pausedCreate.status, 409);
  assert.equal(pausedCreate.body.code, "NEW_SWAP_PAUSED");
  env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: false, unsafeNote: null });

  // Unlocked + unpaused -> encode & create succeed, creates <dataDir>/btc + vault-check.json + derives 32-hex runId
  const resumedEncode = await api("POST", "/api/btc/invitation/encode", encodeBody);
  assert.equal(resumedEncode.status, 200);
  assert.equal(resumedEncode.body.ok, true);

  const created = await api("POST", "/api/btc/swaps/create", createAliceBody);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(env.vault.calls.length, 1);
  assert.match(env.vault.calls[0].runId, /^[0-9a-f]{32}$/);
  assert.equal(path.resolve(env.vault.calls[0].runDir), path.resolve(btcDir));

  const checkJson = JSON.parse(fs.readFileSync(path.join(btcDir, "vault-check.json"), "utf8"));
  assert.deepEqual(checkJson, { v: 1, check: env.vaultState.check });
  assert.ok(vaultMod);
  assert.ok(env.guard.fresh >= 1, "folderGuard({ fresh: true }) must be called");

  // Failing folderGuard blocks mutating ops with 409 FOLDER_GUARD_FAILED
  env.guard.ok = false;
  const guardBlocked = await api("POST", "/api/btc/swaps/tick", {
    id: "pg-signet-1",
    write: true,
    noid_rpc: "http://127.0.0.1:9601",
    allow_single_node: true,
  });
  assert.equal(guardBlocked.status, 409);
  assert.equal(guardBlocked.body.code, "FOLDER_GUARD_FAILED");
  env.guard.ok = true;

  // M-3: Program Mode explicitly rejects receipt_base64 with HTTP 400 on both create & verify-equiv
  const pgB64Err =
    "In Program Mode, place the receipt inside the Bitcoin swap folder and pass receipt_file instead of receipt_base64.";
  const pgCreateB64 = await api("POST", "/api/btc/swaps/create", {
    ...createBobBody,
    id: "pg-bob-b64",
    receipt_base64: Buffer.from("fake-receipt").toString("base64"),
  });
  assert.equal(pgCreateB64.status, 400);
  assert.equal(pgCreateB64.body.error, pgB64Err);

  const pgVerifyB64 = await api("POST", "/api/btc/swaps/verify-equiv", {
    id: "pg-signet-1",
    receipt_base64: Buffer.from("fake-receipt").toString("base64"),
  });
  assert.equal(pgVerifyB64.status, 400);
  assert.equal(pgVerifyB64.body.error, pgB64Err);

  // M-7: Existing <dataDir>/btc/vault-check.json validation on EEXIST
  // 1) Matching vault-check.json succeeds on subsequent keygen/create
  const kgOk = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "pg-match.wif" });
  assert.equal(kgOk.status, 200, JSON.stringify(kgOk.body));

  const checkPath = path.join(btcDir, "vault-check.json");
  const origCheckContent = fs.readFileSync(checkPath, "utf8");

  // 2) Mismatched check -> 409 VAULT_CHECK_MISMATCH
  fs.writeFileSync(checkPath, JSON.stringify({ v: 1, check: "0000000000000000" }) + "\n", { mode: 0o600 });
  const mismatchRes = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "pg-mismatch.wif" });
  assert.equal(mismatchRes.status, 409);
  assert.equal(mismatchRes.body.code, "VAULT_CHECK_MISMATCH");

  // 3) Damaged JSON -> 409 VAULT_CHECK_MISMATCH
  fs.writeFileSync(checkPath, "{not-valid-json", { mode: 0o600 });
  const damagedRes = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "pg-damaged.wif" });
  assert.equal(damagedRes.status, 409);
  assert.equal(damagedRes.body.code, "VAULT_CHECK_MISMATCH");

  // 4) Oversize (> 4096 bytes) -> 409 VAULT_CHECK_MISMATCH
  fs.writeFileSync(checkPath, JSON.stringify({ v: 1, check: env.vaultState.check, pad: "x".repeat(5000) }), { mode: 0o600 });
  const bigRes = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "pg-big.wif" });
  assert.equal(bigRes.status, 409);
  assert.equal(bigRes.body.code, "VAULT_CHECK_MISMATCH");

  // 5) Symlink vault-check.json -> 409 VAULT_CHECK_MISMATCH
  if (process.platform !== "win32") {
    const extCheck = path.join(env.root, "ext-check.json");
    fs.writeFileSync(extCheck, origCheckContent, { mode: 0o600 });
    fs.unlinkSync(checkPath);
    fs.symlinkSync(extCheck, checkPath);
    const symRes = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "pg-sym.wif" });
    assert.equal(symRes.status, 409);
    assert.equal(symRes.body.code, "VAULT_CHECK_MISMATCH");
    fs.unlinkSync(checkPath);
  }
  fs.writeFileSync(checkPath, origCheckContent, { mode: 0o600 });
});

test("Program Mode wires makeOwnerOnlyDir, swapCliPath, curlPath, nodePath, ELECTRON_RUN_AS_NODE=1, and unpacked btc/scripts/live.js from program.tools", async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());

  const unpacked = path.join(env.root, "app.asar.unpacked");
  const ethLive = path.join(unpacked, "eth", "scripts", "live.js");
  const btcLive = path.join(unpacked, "btc", "scripts", "live.js");
  fs.mkdirSync(path.dirname(ethLive), { recursive: true });
  fs.mkdirSync(path.dirname(btcLive), { recursive: true });
  fs.writeFileSync(ethLive, "// eth\n", "utf8");
  fs.writeFileSync(btcLive, "// btc\n", "utf8");

  const customNode = "/packaged/electron-node";
  const customCurl = "/packaged/bin/curl";
  const customSwapCli = path.join(env.toolsDir, "swap-cli.exe");
  fs.writeFileSync(customSwapCli, "#!/bin/sh\n", "utf8");

  env.program.tools = {
    ...env.program.tools,
    swapCli: [customSwapCli],
    liveJs: [customNode, ethLive],
    liveJsEnv: { ELECTRON_RUN_AS_NODE: "1" },
    curl: customCurl,
  };
  const ownerDirs = [];
  const origMakeOwner = env.program.makeOwnerOnlyDir;
  env.program.makeOwnerOnlyDir = (d) => {
    ownerDirs.push(d);
    return origMakeOwner(d);
  };

  const spawnCalls = [];
  const spawnFn = (bin, args, opts) => {
    spawnCalls.push({ bin, args: [...args], env: { ...(opts && opts.env) } });
    if (args[1] === "tip") {
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ network: "signet", tipHeight: 330050, warnings: [] }) });
    }
    if (args[0] === "btc" && args[1] === "new-bob") {
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "bob", profile: "btc-signet" })), "utf8");
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ ok: true }) });
    }
    if (args[0] === "btc" && args[1] === "tick") {
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ phase_after: "created", notes: [], warnings: [] }) });
    }
    return makeFakeSpawnChild({ code: 1, stderr: `Unexpected spawn: ${bin} ${args.join(" ")}` });
  };

  const { api } = await env.start({ btc: { spawn: spawnFn } });

  // Tip uses packaged nodePath, adjacent unpacked btc/scripts/live.js, and ELECTRON_RUN_AS_NODE=1
  const tipRes = await api("POST", "/api/btc/tip", { profile: "btc-signet", require_dual: true });
  assert.equal(tipRes.status, 200, JSON.stringify(tipRes.body));
  const tipCall = spawnCalls.find((c) => c.args[1] === "tip");
  assert.equal(tipCall.bin, customNode);
  assert.equal(tipCall.args[0], btcLive);
  assert.equal(tipCall.env.ELECTRON_RUN_AS_NODE, "1");

  // Create Bob swap calls makeOwnerOnlyDir(<dataDir>/btc) and uses program.tools.swapCli
  const bobCreated = await api("POST", "/api/btc/swaps/create", {
    id: "pkg-bob-1",
    role: "bob",
    profile: "btc-signet",
    alice_btc_pubkey: PUB_ALICE,
    bob_btc_pubkey: PUB_BOB,
    bob_noid: BOB_NOID,
    noid_amount: "10",
    btc_amount: "0.001",
    locktime: "330100",
    bundle: { version: 1, contract_opening_hex: "11".repeat(40) },
  });
  assert.equal(bobCreated.status, 200, JSON.stringify(bobCreated.body));
  assert.ok(ownerDirs.some((d) => path.resolve(d) === path.resolve(path.join(env.dataDir, "btc"))));
  const newBobCall = spawnCalls.find((c) => c.args[0] === "btc" && c.args[1] === "new-bob");
  assert.equal(newBobCall.bin, customSwapCli);

  // Tick over https uses program.tools.curl (dual remote Parano1d endpoints required by remote mode)
  const tk = await api("POST", "/api/btc/swaps/tick", {
    id: "pkg-bob-1",
    noid_rpc: "https://noid1.signet.example",
    noid_rpc_2: "https://noid2.signet.example",
  });
  assert.equal(tk.status, 200, JSON.stringify(tk.body));
  const tkCall = spawnCalls.find((c) => c.args[0] === "btc" && c.args[1] === "tick");
  assert.equal(tkCall.args[tkCall.args.indexOf("--curl-path") + 1], customCurl);

  // L-7: 1-element tools.btcLiveJs array must NOT be mistaken for nodePath (must fall back to tools.liveJs[0])
  const envSingle = makeEnv();
  t.after(() => envSingle.cleanup());
  envSingle.program.tools = {
    ...envSingle.program.tools,
    btcLiveJs: [btcLive],
    liveJs: [customNode, ethLive],
    liveJsEnv: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const singleCalls = [];
  const { api: apiSingle } = await envSingle.start({
    btc: {
      spawn: (bin, args) => {
        singleCalls.push({ bin, args: [...args] });
        return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ network: "signet", tipHeight: 330051, warnings: [] }) });
      },
    },
  });
  const tipSingle = await apiSingle("POST", "/api/btc/tip", { profile: "btc-signet", require_dual: true });
  assert.equal(tipSingle.status, 200, JSON.stringify(tipSingle.body));
  assert.equal(singleCalls[0].bin, customNode, "L-7: 1-element btcLiveJs must not become nodePath");
  assert.equal(singleCalls[0].args[0], btcLive, "L-7: 1-element btcLiveJs must remain liveJsPath");
});

// ------------------------------------------------------------------ 4. Offline DOM integration (`btc-panel.js` + `operator.js` + `program.js`)

test("frontend DOM: lazy boot invariant, #pg-btc-toggle, Program Mode v4 invite handoff vs ETH v1, Mainnet fail-closed banner & disabled buttons, Alice FundNoid, Alice refund_noid label & confirm, dry-run & live-send unlock", async (t) => {
  const btcV4Inv = makeSignetInviteCode();
  const ethInvCode = inv.encodeCode(makeSettings({ role: "bob", contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH);
  const ethInvParsed = inv.parseCode(ethInvCode);
  assert.equal(ethInvParsed.ok, true);

  const tmpDir = makeTempDir(t, "noid-btc-dom-");
  const alicePath = path.join(tmpDir, "dom-alice.btc.json");
  const bobPath = path.join(tmpDir, "dom-bob.btc.json");
  const mainPath = path.join(tmpDir, "dom-main.btc.json");
  fs.writeFileSync(alicePath, JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-signet", phase: "created" })), "utf8");
  fs.writeFileSync(bobPath, JSON.stringify(makeBtcSwapJson({ role: "bob", profile: "btc-signet", phase: "noid_funded", equivVerified: false })), "utf8");
  fs.writeFileSync(mainPath, JSON.stringify(makeBtcSwapJson({ role: "bob", profile: "btc-mainnet", phase: "created" })), "utf8");
  const aliceSwap = btcOps.readBtcSwapPublic(alicePath);
  const bobSwap = btcOps.readBtcSwapPublic(bobPath);
  const bobSwapVerified = {
    ...bobSwap,
    equivVerified: true,
    equivStatus: {
      ...bobSwap.equivStatus,
      verified: true,
      validForProfile: true,
      imageId: btcOps.EQUIV_IMAGE_ID_HEX,
      imageIdMatchesPinned: true,
      receiptSha256: "ee".repeat(32),
    },
  };
  const mainSwap = btcOps.readBtcSwapPublic(mainPath);

  const btcCalls = [];
  const copiedTexts = [];
  let resolveSlowAliceDetail = null;

  const capPayload = {
    ...btcOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    btcDirConfigured: true,
    btcDirExists: true,
    swaps: [aliceSwap, bobSwap, mainSwap],
    count: 3,
    programMode: true,
  };

  const token = "ef".repeat(16);
  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_payout: ALICE_NOID, eth_payout: "0x" + "9a".repeat(20), bob_noid: null } } }),
    "POST /api/invitation/parse": (_u, body) => {
      const code = String(body.code || "").trim();
      if (code === ethInvCode) return { status: 200, body: { ok: true, fields: ethInvParsed.fields } };
      if (code === btcV4Inv.code) {
        return {
          status: 200,
          body: {
            ok: true,
            chain: "bitcoin",
            fields: btcV4Inv.fields,
            invite: btcV4Inv.invite,
            canonicalCode: btcV4Inv.canonicalCode,
            profile: btcV4Inv.profile,
            network: btcV4Inv.network,
            mainnetBlocked: false,
          },
        };
      }
      return { status: 422, body: { ok: false, error: "bad code" } };
    },
    "GET /api/btc/state": () => {
      btcCalls.push(["GET /api/btc/state"]);
      return { status: 200, body: capPayload };
    },
    "GET /api/btc/swaps/dom-alice": () =>
      new Promise((resolve) => {
        resolveSlowAliceDetail = () => resolve({ status: 200, body: { ok: true, swap: { ...aliceSwap, phase: "btc_locked" } } });
      }),
    "GET /api/btc/swaps/dom-bob": () => ({ status: 200, body: { ok: true, swap: bobSwap } }),
    "GET /api/btc/swaps/dom-main": () => ({ status: 200, body: { ok: true, swap: mainSwap } }),
    "POST /api/btc/tip": (_u, body) => {
      btcCalls.push(["POST /api/btc/tip", body]);
      return { status: 200, body: { ok: true, tip: { network: "signet", tipHeight: 330077, dualVerified: body.requireDual } } };
    },
    "POST /api/btc/keygen": (_u, body) => {
      btcCalls.push(["POST /api/btc/keygen", body]);
      return { status: 200, body: { ok: true, network: "signet", address: SIGNET_P2WPKH, pubkey: PUB_ALICE, keyFile: body.name } };
    },
    "POST /api/btc/invitation/encode": (_u, body) => {
      btcCalls.push(["POST /api/btc/invitation/encode", body]);
      return { status: 200, body: btcOps.buildAndEncodeBtcInvitation(body) };
    },
    "POST /api/btc/swaps/create": (_u, body) => {
      btcCalls.push(["POST /api/btc/swaps/create", body]);
      return { status: 200, body: { ok: true, swap: { ...bobSwap, id: body.id, role: body.role } } };
    },
    "POST /api/btc/swaps/verify-equiv": (_u, body) => {
      btcCalls.push(["POST /api/btc/swaps/verify-equiv", body]);
      return { status: 200, body: { ok: true, result: { equiv_verified: true }, swap: bobSwapVerified } };
    },
    "POST /api/btc/swaps/action": (_u, body) => {
      btcCalls.push(["POST /api/btc/swaps/action", body]);
      return {
        status: 200,
        body: {
          ok: true,
          action: body.action,
          dryRun: !body.send,
          sent: Boolean(body.send),
          result: { sent: Boolean(body.send), txid: "cc".repeat(32), hexWithheld: body.action === "claim" },
          swap: body.id === "dom-bob" ? bobSwapVerified : aliceSwap,
        },
      };
    },
  };

  // Boot Program Mode: must NOT eagerly call /api/btc/*
  const page = await loadPage({
    btcUi: true,
    hash: `#token=${token}`,
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
    fetch: F.router(routes),
  });
  assert.equal(page.calls.some((c) => c.url.startsWith("/api/btc/")), false, "must lazy-load /api/btc/state only when opened");
  assert.equal(page.byId("btc-root").hidden, true);
  assert.ok(page.window.NoidBtcPanel);

  // Toggle open via Program Mode #pg-btc-toggle
  await page.byId("pg-btc-toggle").click();
  await page.flush();
  assert.equal(page.byId("btc-root").hidden, false);
  assert.equal(page.byId("pg-btc-toggle").getAttribute("aria-expanded"), "true");
  assert.ok(page.calls.some((c) => c.url === "/api/btc/state" && c.headers["x-swap-token"] === token));

  // Verify Signet defaults: profile btc-signet, mempool/blockstream URLs, --require-dual checked, maxFeeRate=50
  assert.equal(page.byId("btc-profile-select").value, "btc-signet");
  assert.equal(page.byId("btc-api-url").value, btcOps.DEFAULT_PRIMARY_EXPLORER);
  assert.equal(page.byId("btc-api-fallback-url").value, btcOps.DEFAULT_FALLBACK_EXPLORER);
  assert.equal(page.byId("btc-require-dual").checked, true);
  assert.equal(page.byId("btc-max-fee-rate").value, "50");
  assert.match(textOf(page.byId("btc-root")), /Default 50 sat\/vB/);

  // Check Signet Tip
  await page.byId("btc-tip-btn").click();
  await page.flush();
  assert.equal(btcCalls[btcCalls.length - 1][0], "POST /api/btc/tip");
  assert.equal(btcCalls[btcCalls.length - 1][1].requireDual, true);
  assert.match(page.text("btc-notice-banner"), /330077/);

  // Generate Signet WIF File (auto-fills pubkey & signerFile without ever displaying WIF; folds technical pubkey/filename)
  page.byId("btc-wif-name").value = "alice-sig.wif";
  await page.byId("btc-wif-name").fire("input");
  await page.byId("btc-keygen-btn").click();
  await page.flush();
  assert.equal(page.byId("btc-op-signer-file").value, "alice-sig.wif");
  assert.equal(page.byId("btc-create-alice-pubkey").value, PUB_ALICE);
  assert.match(textOf(page.byId("btc-keygen-result")), /Bitcoin swap wallet ready/);
  assert.equal(page.byId("btc-keygen-details").open, false, "keygen technical details start collapsed");
  assert.doesNotMatch(textOf(page.byId("btc-root")), new RegExp(WIF_CANARY));

  // Alice active swap: FundNoid display + copy buttons
  assert.equal(page.text("btc-fundnoid-root"), TEST_CONTRACT_ROOT);
  assert.equal(page.text("btc-fundnoid-amount"), "10000000");
  await page.byId("btc-copy-fundnoid-root").click();
  await page.flush();
  assert.equal(copiedTexts[copiedTexts.length - 1], TEST_CONTRACT_ROOT);

  // Alice claim_noid label uses plain-English "Refund NOID" (keeping option values unchanged) and confirm is SEND REFUND_NOID.
  // M-8: Without a sealed wallet AND walletConfigured=false, warning banner is shown and buttons are disabled!
  assert.deepEqual(
    page.byId("btc-action-kind").children.map((o) => [o.attrs.value, o.textContent]),
    [
      ["lock", "Lock Bitcoin"],
      ["claim", "Claim Bitcoin"],
      ["refund", "Refund Bitcoin"],
      ["claim_noid", "Refund NOID"],
    ]
  );
  page.byId("btc-action-kind").value = "claim_noid";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.text("btc-expected-confirm"), "SEND REFUND_NOID 10 NOID ON SIGNET");
  assert.ok(page.byId("btc-alice-refund-wallet-banner"), "M-8: must display external wallet warning banner for Alice without sealed/configured wallet");
  assert.equal(page.byId("btc-action-dryrun-btn").disabled, true, "M-8: dry-run must be disabled for un-walleted Alice Refund NOID");
  assert.equal(page.byId("btc-action-send-btn").disabled, true, "M-8: live-send must be disabled for un-walleted Alice Refund NOID");
  // Even typing the exact confirmation phrase MUST keep send disabled while wallet is missing!
  page.byId("btc-live-confirm-text").value = "SEND REFUND_NOID 10 NOID ON SIGNET";
  await page.byId("btc-live-confirm-text").fire("input");
  assert.equal(page.byId("btc-action-send-btn").disabled, true);
  // Now enable walletConfigured via Refresh -> banner disappears, dry-run unlocks, and M-4 ensures keygen's tb1... NEVER leaks into body.to!
  capPayload.walletConfigured = true;
  await page.byId("btc-refresh-btn").click();
  await page.flush();
  assert.equal(page.byId("btc-alice-refund-wallet-banner"), null, "banner must hide once walletConfigured=true");
  assert.equal(page.byId("btc-action-dryrun-btn").disabled, false);
  page.byId("btc-noid-rpc").value = "http://127.0.0.1:9601";
  await page.byId("btc-noid-rpc").fire("input");
  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  assert.match(page.text("btc-notice-banner"), /Refund NOID \(dry-run\) succeeded/);
  const aliceRefundCall = btcCalls[btcCalls.length - 1];
  assert.equal(aliceRefundCall[0], "POST /api/btc/swaps/action");
  assert.equal(aliceRefundCall[1].action, "claim_noid");
  assert.equal(aliceRefundCall[1].to, undefined, "M-4: keygen tb1... address must NEVER leak into claim_noid body.to");
  capPayload.walletConfigured = false;

  // Switch to Bob swap (with stale-selection guard test!): click dom-alice (slow) then dom-bob immediately
  const listBtns = page.byId("btc-swap-list").all((n) => n.tag === "button");
  await listBtns[0].click(); // dom-alice slow
  await listBtns[1].click(); // dom-bob immediate
  await page.flush();
  assert.equal(page.window.NoidBtcPanel.getState().selectedSwapId, "dom-bob");
  resolveSlowAliceDetail();
  await page.flush();
  assert.equal(page.window.NoidBtcPanel.getState().selectedSwapId, "dom-bob", "stale detail must not overwrite active swap");

  // Bob swap equivStatus badge shows Unverified -> click Verify Equiv Receipt -> updates badge to Verified (3db04660...3027)
  assert.match(page.text("btc-equiv-badge"), /Unverified/);
  page.byId("btc-receipt-file").value = "alice.receipt.bin";
  await page.byId("btc-receipt-file").fire("input");
  await page.byId("btc-verify-equiv-btn").click();
  await page.flush();
  assert.match(page.text("btc-equiv-badge"), /Verified \(3db04660\.\.\.3027\)/);
  assert.equal(page.window.NoidBtcPanel.getState().swaps.find((s) => s.id === "dom-bob").equivStatus.verified, true);

  // Bob dry-run & typed-confirm live send with RBF --replace toggle
  page.byId("btc-action-kind").value = "lock";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.text("btc-expected-confirm"), "SEND LOCK 0.001 BTC ON SIGNET");
  assert.equal(page.byId("btc-action-send-btn").disabled, true);

  page.byId("btc-op-replace").checked = true;
  await page.byId("btc-op-replace").fire("change");
  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  const dryCall = btcCalls[btcCalls.length - 1][1];
  assert.equal(dryCall.send, false);
  assert.equal(dryCall.replace, true);
  assert.equal(dryCall.keyFile, "alice-sig.wif");

  // Wrong typed confirm keeps send disabled; exact typed confirm unlocks send
  page.byId("btc-live-confirm-text").value = "SEND LOCK WRONG";
  await page.byId("btc-live-confirm-text").fire("input");
  assert.equal(page.byId("btc-action-send-btn").disabled, true);

  page.byId("btc-live-confirm-text").value = "SEND LOCK 0.001 BTC ON SIGNET";
  await page.byId("btc-live-confirm-text").fire("input");
  assert.equal(page.byId("btc-action-send-btn").disabled, false);

  await page.byId("btc-action-send-btn").click();
  await page.flush();
  const liveCall = btcCalls[btcCalls.length - 1][1];
  assert.equal(liveCall.send, true);
  assert.equal(liveCall.typedConfirm, "SEND LOCK 0.001 BTC ON SIGNET");

  // Alice create disables bundle; Bob create requires bundle
  assert.equal(page.byId("btc-create-bundle-json").disabled, true);
  page.byId("btc-create-role").value = "bob";
  await page.byId("btc-create-role").fire("change");
  assert.equal(page.byId("btc-create-bundle-json").disabled, false);
  page.byId("btc-create-id").value = "bob-nobundle";
  await page.byId("btc-create-id").fire("input");
  page.byId("btc-create-noid-amt").value = "10";
  await page.byId("btc-create-noid-amt").fire("input");
  page.byId("btc-create-btc-amt").value = "0.001";
  await page.byId("btc-create-btc-amt").fire("input");
  page.byId("btc-create-bob-noid").value = BOB_NOID;
  await page.byId("btc-create-bob-noid").fire("input");
  page.byId("btc-create-bob-pubkey").value = PUB_BOB;
  await page.byId("btc-create-bob-pubkey").fire("input");
  page.byId("btc-create-locktime").value = "330100";
  await page.byId("btc-create-locktime").fire("input");

  const callsBeforeBob = btcCalls.length;
  await page.byId("btc-create-submit").click();
  await page.flush();
  assert.equal(btcCalls.length, callsBeforeBob, "Bob create without bundle must be blocked client-side");
  assert.match(page.text("btc-notice-banner"), /swap file is required when buying NOID/i);

  page.byId("btc-create-bundle-json").value = JSON.stringify({ version: 1, contract_opening_hex: "11".repeat(40) });
  await page.byId("btc-create-bundle-json").fire("input");
  await page.byId("btc-create-submit").click();
  await page.flush();
  const createCall = btcCalls.find((c) => c[0] === "POST /api/btc/swaps/create");
  assert.ok(createCall, "Bob create with bundle should POST /api/btc/swaps/create");
  assert.equal(createCall[1].role, "bob");

  // Close panel, then verify Program Mode New Swap form keeps ETH v1 in ETH form and hands off BTC v4 to Bitcoin panel
  await page.byId("btc-close-btn").click();
  assert.equal(page.byId("btc-root").hidden, true);

  await page.byId("pg-new").click();
  await page.flush();
  const invBox = page.byId("ns-inv-code");
  invBox.value = ethInvCode;
  await page.byId("ns-paste-invitation").click();
  await page.flush();
  assert.equal(page.byId("btc-root").hidden, true, "ETH v1 invite must stay in ETH form without opening Bitcoin panel");

  invBox.value = btcV4Inv.code;
  await page.byId("ns-paste-invitation").click();
  await page.flush();
  assert.equal(invBox.value, "", "BTC v4 invite input must clear after handoff");
  assert.equal(page.byId("btc-root").hidden, false, "Bitcoin panel must open automatically on v4 invite paste");
  assert.equal(page.byId("btc-create-bob-pubkey").value, PUB_BOB);
  assert.equal(page.byId("btc-create-noid-amt").value, "10");
  assert.equal(page.byId("btc-create-btc-amt").value, "0.001");
  assert.equal(page.byId("btc-create-bob-noid").value, BOB_NOID);

  // Mainnet profile active in v0.6.0: switches explorers to mainnet, maxFeeRate to 200, locks dual-node & single-node/plain-http off
  page.byId("btc-profile-select").value = "btc-mainnet";
  await page.byId("btc-profile-select").fire("change");
  assert.equal(page.byId("btc-mainnet-banner"), null, "no fail-closed banner when backend reports mainnetBlocked=false");
  assert.equal(page.byId("btc-api-url").value, btcOps.MAINNET_PRIMARY_EXPLORER);
  assert.equal(page.byId("btc-api-fallback-url").value, btcOps.MAINNET_FALLBACK_EXPLORER);
  assert.equal(page.byId("btc-max-fee-rate").value, "200");
  assert.equal(page.byId("btc-require-dual").checked, true);
  assert.equal(page.byId("btc-require-dual").disabled, true);
  assert.equal(page.byId("btc-tip-btn").disabled, false);
  assert.equal(page.byId("btc-keygen-btn").disabled, false);
  assert.equal(page.byId("btc-inv-encode-btn").disabled, false);
  assert.equal(page.byId("btc-create-submit").disabled, false);
  assert.equal(page.byId("btc-allow-single-node").disabled, true);
  assert.equal(page.byId("btc-allow-plain-http").disabled, true);

  // Defensive fail-closed regression: if backend reports mainnetBlocked=true, banner appears and buttons disable
  capPayload.mainnetBlocked = true;
  await page.byId("btc-refresh-btn").click();
  await page.flush();
  assert.ok(page.byId("btc-mainnet-banner"), "Mainnet fail-closed banner must appear when backend reports mainnetBlocked=true");
  assert.equal(page.byId("btc-tip-btn").disabled, true);
  assert.equal(page.byId("btc-keygen-btn").disabled, true);
  assert.equal(page.byId("btc-inv-encode-btn").disabled, true);
  assert.equal(page.byId("btc-create-submit").disabled, true);
  assert.equal(page.byId("btc-allow-single-node").disabled, true);

  // Switch profile back to signet, then select Mainnet swap while mainnetBlocked=true -> banner stays up & inspector ops disabled
  page.byId("btc-profile-select").value = "btc-signet";
  await page.byId("btc-profile-select").fire("change");
  const listBtns2 = page.byId("btc-swap-list").all((n) => n.tag === "button");
  await listBtns2[2].click(); // dom-main
  await page.flush();
  assert.ok(page.byId("btc-mainnet-banner"), "Mainnet banner must appear for active Mainnet swap when mainnetBlocked=true");
  assert.equal(page.byId("btc-verify-equiv-btn").disabled, true);
  assert.equal(page.byId("btc-tick-read-btn").disabled, true);
  assert.equal(page.byId("btc-tick-write-btn").disabled, true);
  assert.equal(page.byId("btc-status-btn").disabled, true);
  assert.equal(page.byId("btc-action-dryrun-btn").disabled, true);
  assert.equal(page.byId("btc-action-send-btn").disabled, true);
  capPayload.mainnetBlocked = false;
});

test("frontend DOM audit regressions: H-1 lock --replace --txid, M-4 btcTo/noidTo split, M-5 Clear Pending Intent, M-6 onEncodeV4 Bob role, M-8 sealed wallet, L-1 plain-http label, L-5 Copy Bundle JSON", async (t) => {
  const tmpDir = makeTempDir(t, "noid-btc-dom-audit-");
  const observedTx = "ab".repeat(32);
  const bobLockedPath = path.join(tmpDir, "bob-rbf.btc.json");
  const mainIntentPath = path.join(tmpDir, "main-intent.btc.json");
  const aliceSealedPath = path.join(tmpDir, "alice-sealed.btc.json");

  const bobRaw = makeBtcSwapJson({
    role: "bob",
    profile: "btc-signet",
    phase: "btc_locked",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    pendingIntent: { kind: "lock_btc", created_at: 1735000200, note: `txid:${observedTx}` },
  });
  bobRaw.observed_funding_txid = observedTx;
  bobRaw.observed_funding_vout = 0;
  fs.writeFileSync(bobLockedPath, JSON.stringify(bobRaw), "utf8");

  const mainRaw = makeBtcSwapJson({
    role: "bob",
    profile: "btc-mainnet",
    phase: "noid_funded",
    pendingIntent: { kind: "lock_btc", created_at: 1735000200, note: null },
  });
  fs.writeFileSync(mainIntentPath, JSON.stringify(mainRaw), "utf8");

  const aliceSealedRaw = makeBtcSwapJson({ role: "alice", profile: "btc-signet", phase: "btc_locked" });
  aliceSealedRaw.wallet = { address: ALICE_NOID, payout: null, secret: { ct: "SEALED_WALLET_CT" } };
  fs.writeFileSync(aliceSealedPath, JSON.stringify(aliceSealedRaw), "utf8");

  const bobSwap = btcOps.readBtcSwapPublic(bobLockedPath);
  const bobSwapCleared = { ...bobSwap, pendingIntent: null };
  const mainSwap = btcOps.readBtcSwapPublic(mainIntentPath);
  const aliceSealedSwap = btcOps.readBtcSwapPublic(aliceSealedPath);
  assert.equal(aliceSealedSwap.hasSealedWallet, true);

  const sampleBundleJson = JSON.stringify(
    {
      profile: "btc-signet",
      network: "signet",
      sats: 100000,
      hashlock: `0x${HEX64_A}`,
      bundle_check: { v: 1, sha256: "cc".repeat(32), opening_hex_len: 80 },
    },
    null,
    2
  );

  const calls = [];
  const copied = [];
  let currentBob = bobSwap;

  const page = await loadPage({
    btcUi: true,
    hash: "#token=dom-audit-tok",
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copied.push(text);
        },
      },
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
      "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
      "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
      "GET /api/btc/state": () => ({
        status: 200,
        body: {
          ...btcOps.getCapabilities(null, { passphrase: PASSPHRASE }),
          btcDirConfigured: true,
          walletConfigured: false,
          swaps: [currentBob, aliceSealedSwap, mainSwap],
          count: 3,
        },
      }),
      "GET /api/btc/swaps/bob-rbf": () => ({ status: 200, body: { ok: true, swap: currentBob } }),
      "GET /api/btc/swaps/alice-sealed": () => ({ status: 200, body: { ok: true, swap: aliceSealedSwap } }),
      "GET /api/btc/swaps/main-intent": () => ({ status: 200, body: { ok: true, swap: mainSwap } }),
      "POST /api/btc/keygen": (_u, body) => ({
        status: 200,
        body: { ok: true, network: "signet", address: SIGNET_P2WPKH, pubkey: PUB_BOB, keyFile: body.name },
      }),
      "POST /api/btc/invitation/encode": (_u, body) => {
        calls.push(["encode", body]);
        return { status: 200, body: btcOps.buildAndEncodeBtcInvitation(body) };
      },
      "POST /api/btc/invitation/parse": (_u, body) => {
        calls.push(["parse", body]);
        return { status: 200, body: btcOps.parseBtcInvitationInput(body.code) };
      },
      "POST /api/btc/swaps/create": (_u, body) => {
        calls.push(["create", body]);
        return {
          status: 200,
          body: {
            ok: true,
            swap: aliceSealedSwap,
            bundleFile: `${body.id}.bundle.json`,
            bundleJson: body.role === "alice" ? sampleBundleJson : undefined,
          },
        };
      },
      "POST /api/btc/swaps/intent": (_u, body) => {
        calls.push(["intent", body]);
        currentBob = bobSwapCleared;
        return { status: 200, body: { ok: true, op: "clear", swap: bobSwapCleared } };
      },
      "POST /api/btc/swaps/action": (_u, body) => {
        calls.push(["action", body]);
        return {
          status: 200,
          body: { ok: true, action: body.action, dryRun: !body.send, sent: Boolean(body.send), result: { hexWithheld: true }, swap: currentBob },
        };
      },
    }),
  });

  await page.byId("btc-toggle").click();
  await page.flush();

  // L-1: --allow-plain-http checkbox label mentions non-loopback HTTP RPC
  const plainHttpLabel = page
    .byId("btc-root")
    .all((n) => n.tag === "label")
    .find((l) => textOf(l).includes("--allow-plain-http"));
  assert.ok(plainHttpLabel);
  assert.equal(textOf(plainHttpLabel).trim(), "Signet/Regtest: --allow-plain-http (non-loopback HTTP RPC)");

  // M-5: Pending intent card renders with warning note + #btc-clear-intent-btn; click clears & refreshes state
  const piCard = page.byId("btc-pending-intent-card");
  assert.ok(piCard, "M-5: pending intent card must render when swap.pendingIntent is non-null");
  assert.match(textOf(piCard), /Run Tick --write first if a transaction may have broadcast\./);
  assert.equal(page.byId("btc-clear-intent-btn").disabled, false);
  await page.byId("btc-clear-intent-btn").click();
  await page.flush();
  const clearCall = calls.find((c) => c[0] === "intent");
  assert.deepEqual(clearCall[1], { id: "bob-rbf", op: "clear" });
  assert.equal(page.byId("btc-pending-intent-card"), null, "M-5: pending intent card must disappear after clear");
  assert.equal(page.window.NoidBtcPanel.getState().selectedSwap.pendingIntent, null);

  // H-1 UI: lock + --replace renders #btc-op-replace-txid defaulted from swap.observedFundingTxid and sends body.txid
  page.byId("btc-wif-name").value = "bob-rbf.wif";
  await page.byId("btc-wif-name").fire("input");
  await page.byId("btc-keygen-btn").click();
  await page.flush();

  page.byId("btc-action-kind").value = "lock";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.byId("btc-op-replace-txid"), null, "replace txid input hidden until --replace is checked");
  page.byId("btc-op-replace").checked = true;
  await page.byId("btc-op-replace").fire("change");
  const rbfTxInp = page.byId("btc-op-replace-txid");
  assert.ok(rbfTxInp, "H-1: #btc-op-replace-txid must render when action === lock && replace");
  assert.equal(rbfTxInp.attrs.name, "op_replace_txid");
  assert.equal(rbfTxInp.value, observedTx, "H-1: must default from swap.observedFundingTxid");

  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  const lockRbfCall = calls[calls.length - 1];
  assert.equal(lockRbfCall[0], "action");
  assert.equal(lockRbfCall[1].action, "lock");
  assert.equal(lockRbfCall[1].replace, true);
  assert.equal(lockRbfCall[1].txid, observedTx);

  // M-4: keygen populated btcTo (tb1...) -> used ONLY for claim/refund, NEVER leaks into claim_noid!
  page.byId("btc-action-kind").value = "refund";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.byId("btc-op-btc-to").value, SIGNET_P2WPKH);
  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  assert.equal(calls[calls.length - 1][1].to, SIGNET_P2WPKH);

  page.byId("btc-action-kind").value = "claim_noid";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.byId("btc-op-btc-to"), null);
  assert.equal(page.byId("btc-op-noid-to").value, "", "M-4: noidTo must remain blank after BTC keygen");
  page.byId("btc-noid-rpc").value = "http://127.0.0.1:9601";
  await page.byId("btc-noid-rpc").fire("input");
  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  assert.equal(calls[calls.length - 1][1].to, undefined, "M-4: claim_noid must NOT receive keygen tb1... address");

  // Explicit o1... override in #btc-op-noid-to goes ONLY to claim_noid (leaving #btc-op-btc-to untouched)
  page.byId("btc-op-noid-to").value = BOB_NOID;
  await page.byId("btc-op-noid-to").fire("input");
  await page.byId("btc-action-dryrun-btn").click();
  await page.flush();
  assert.equal(calls[calls.length - 1][1].to, BOB_NOID);

  // M-8: Alice swap WITH hasSealedWallet=true allows Refund NOID even when walletConfigured=false
  const listBtns = page.byId("btc-swap-list").all((n) => n.tag === "button");
  await listBtns[1].click(); // alice-sealed
  await page.flush();
  assert.equal(page.byId("btc-alice-refund-wallet-banner"), null);
  assert.equal(page.byId("btc-action-dryrun-btn").disabled, false);

  // M-5 on Mainnet swap: enabled when mainnetBlocked=false, and fail-closed disabled when backend reports mainnetBlocked=true
  const listBtnsMain = page.byId("btc-swap-list").all((n) => n.tag === "button");
  await listBtnsMain[2].click(); // main-intent
  await page.flush();
  assert.ok(page.byId("btc-pending-intent-card"));
  assert.equal(page.byId("btc-clear-intent-btn").disabled, false, "M-5: clear intent button enabled on active Mainnet");
  page.window.NoidBtcPanel.getState().capabilities.mainnetBlocked = true;
  await listBtnsMain[2].click();
  await page.flush();
  assert.equal(page.byId("btc-clear-intent-btn").disabled, true, "M-5: clear intent button must be disabled when mainnetBlocked=true");
  page.window.NoidBtcPanel.getState().capabilities.mainnetBlocked = false;

  // M-6: Bob selects role="bob" and builds v4 code (onEncodeV4) -> role MUST stay "bob"!
  page.byId("btc-create-role").value = "bob";
  await page.byId("btc-create-role").fire("change");
  assert.equal(page.window.NoidBtcPanel.getState().createForm.role, "bob");
  page.byId("btc-enc-bob-noid").value = BOB_NOID;
  await page.byId("btc-enc-bob-noid").fire("input");
  page.byId("btc-enc-bob-pubkey").value = PUB_BOB;
  await page.byId("btc-enc-bob-pubkey").fire("input");
  page.byId("btc-enc-noid-amt").value = "10";
  await page.byId("btc-enc-noid-amt").fire("input");
  page.byId("btc-enc-btc-amt").value = "0.001";
  await page.byId("btc-enc-btc-amt").fire("input");
  await page.byId("btc-inv-encode-btn").click();
  await page.flush();
  assert.equal(page.window.NoidBtcPanel.getState().createForm.role, "bob", "M-6: onEncodeV4 must preserve Bob role");
  assert.equal(page.byId("btc-create-role").value, "bob");

  // Parsing a v4 code (onParseV4) DOES set role="alice"
  const builtCode = makeSignetInviteCode().code;
  page.byId("btc-v4-code").value = builtCode;
  await page.byId("btc-v4-code").fire("input");
  await page.byId("btc-inv-parse-btn").click();
  await page.flush();
  assert.equal(page.window.NoidBtcPanel.getState().createForm.role, "alice", "M-6: onParseV4 should set role to alice");

  // L-5: Alice swap creation returns bundleJson -> renders #btc-copy-bundle-btn prominently while tucking raw JSON inside collapsed fold
  page.byId("btc-create-id").value = "alice-share-1";
  await page.byId("btc-create-id").fire("input");
  page.byId("btc-create-alice-noid").value = ALICE_NOID;
  await page.byId("btc-create-alice-noid").fire("input");
  page.byId("btc-create-alice-pubkey").value = PUB_ALICE;
  await page.byId("btc-create-alice-pubkey").fire("input");
  page.byId("btc-create-locktime").value = "330100";
  await page.byId("btc-create-locktime").fire("input");
  assert.equal(page.byId("btc-create-submit").classList.contains("btc-btn-primary"), true, "create submit stays neutral .btc-btn-primary");
  assert.equal(page.byId("btc-create-submit").classList.contains("btc-btn-due"), false, "create submit never steals amber .btc-btn-due");
  await page.byId("btc-create-submit").click();
  await page.flush();
  const copyBundleBtn = page.byId("btc-copy-bundle-btn");
  assert.ok(copyBundleBtn, "L-5: #btc-copy-bundle-btn must render after Alice creates a swap");
  assert.equal(page.byId("btc-created-bundle-fold").open, false, "raw created bundle JSON starts collapsed inside <details>");
  assert.ok(page.byId("btc-created-bundle-fold").contains(page.byId("btc-created-bundle-text")));
  await copyBundleBtn.click();
  await page.flush();
  assert.equal(copied[copied.length - 1], sampleBundleJson, "L-5: clicking #btc-copy-bundle-btn must copy Alice's public bundleJson");
});

// ------------------------------------------------------------------ v0.6.0 release scope & fail-closed hidden Bitcoin UI regression

test("v0.6.0 release scope: Bitcoin Mainnet enabled by default (BTC_UI_ENABLED & BTC_START_ON_MAINNET), and BTC_UI_ENABLED=false fail-closed regression hides Bitcoin cleanly", async () => {
  const scope = require("../release-scope");
  assert.equal(scope.BTC_UI_ENABLED, true, "v0.6.0 ships with Bitcoin UI enabled");
  assert.equal(scope.BTC_START_ON_MAINNET, true, "v0.6.0 starts Bitcoin panel on Mainnet");
  assert.ok(Object.isFrozen(scope));

  // the page loads the scope before any panel
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  assert.ok(html.indexOf('src="/release-scope.js"') !== -1);
  assert.ok(html.indexOf('src="/release-scope.js"') < html.indexOf('src="/btc-panel.js"'));
  assert.match(html, /<script\s+src="\/btc-panel\.js"><\/script>/);

  // ui/app/lib/btc-invitation.js has Bitcoin Mainnet activated
  const read = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8");
  assert.match(read("ui", "app", "lib", "btc-invitation.js"), /const BTC_MAINNET_ENABLED = true;/);

  // Default v0.6.0 page starts Bitcoin panel on btc-mainnet with mainnet explorers & hides test networks
  const livePage = await loadPage({
    hash: "#token=ui-btc-live-tok",
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/btc/state": () => ({ status: 200, body: btcOps.getCapabilities(null, { passphrase: PASSPHRASE }) }),
    }),
  });
  assert.ok(livePage.byId("pg-btc-toggle"), "Bitcoin button present in Program Mode");
  await livePage.byId("pg-btc-toggle").click();
  await livePage.flush();
  assert.equal(livePage.byId("btc-profile-select").value, "btc-mainnet");
  assert.deepEqual(
    livePage.byId("btc-profile-select").children.map((o) => o.attrs.value),
    ["btc-mainnet"],
    "TEST_NETWORKS_HIDDEN hides signet/regtest unless already selected"
  );
  assert.equal(livePage.byId("btc-api-url").value, btcOps.MAINNET_PRIMARY_EXPLORER);
  assert.equal(livePage.byId("btc-api-fallback-url").value, btcOps.MAINNET_FALLBACK_EXPLORER);
  assert.equal(livePage.byId("btc-max-fee-rate").value, "200");
  assert.equal(livePage.byId("btc-mainnet-banner"), null);

  // Fail-closed regression with explicit BTC_UI_ENABLED: false: no Bitcoin tab, inert panel API, no /api/btc/ calls
  const demo = await loadPage({
    btcUi: false,
    hash: "#token=ui-btc-hidden-tok",
    fetch: F.router({
      "GET /api/program": () => ({ status: 404, body: { error: "terminal" } }),
      "GET /api/health": () => ({ status: 200, body: { ok: true, mode: "demo", swaps: [], operator: { start_in_demo: true } } }),
      "GET /api/demo": () => ({ status: 200, body: F.runPayload("alice") }),
    }),
  });
  assert.equal(demo.byId("btc-toggle"), null, "no Bitcoin tab when BTC_UI_ENABLED=false");
  assert.equal(demo.byId("btc-root").hidden, true);
  assert.equal(textOf(demo.byId("btc-root")), "");
  assert.ok(demo.byId("sol-toggle"), "the Solana tab stays");
  assert.ok(demo.byId("orderbook-toggle"), "the Orderbook tab stays");
  for (const call of ["toggle", "open"]) {
    const st = await demo.window.NoidBtcPanel[call]();
    assert.equal(st.open, false, call);
  }
  assert.equal((await demo.window.NoidBtcPanel.openWithInvite({ taker_role: "bob", fields: {} })).open, false);
  assert.equal(demo.byId("btc-root").hidden, true);
  assert.equal(demo.calls.some((c) => c.url.startsWith("/api/btc/")), false, "a hidden Bitcoin UI never calls the Bitcoin API");

  // Program Mode with BTC_UI_ENABLED=false: no Bitcoin button next to Solana; pasted Bitcoin v4 code says so and opens nothing
  const token = "ef".repeat(16);
  const page = await loadPage({
    btcUi: false,
    hash: `#token=${token}`,
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary()] }) }),
      "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { v: 1, noid_payout: ALICE_NOID, eth_payout: "0x" + "9a".repeat(20), bob_noid: null } } }),
      "POST /api/invitation/parse": () => ({ status: 200, body: { ok: true, chain: "bitcoin", fields: {}, canonicalCode: "no1dinv1:x" } }),
    }),
  });
  assert.equal(page.byId("pg-btc-toggle"), null, "no Bitcoin button in Program Mode when BTC_UI_ENABLED=false");
  assert.ok(page.byId("pg-sol-toggle"), "the Solana button stays");
  await page.byId("pg-new").click();
  await page.flush();
  const invBox = page.byId("ns-inv-code");
  invBox.value = "no1dinv1:bitcoin-v4-code";
  await page.byId("ns-paste-invitation").click();
  await page.flush();
  assert.equal(page.byId("btc-root").hidden, true, "a Bitcoin v4 code must not open the Bitcoin panel when BTC_UI_ENABLED=false");
  assert.match(textOf(page.byId("ns-inv-code-msg")) || "", /Bitcoin swaps are not available in this version/);
  assert.equal(page.calls.some((c) => c.url.startsWith("/api/btc/")), false);
});

test("v0.6.0 programPayload emits sanitized btc_swaps summaries with zero secrets, pubkeys, addresses, or filesystem paths", async (t) => {
  const server = require("../server");
  const tmpDir = makeTempDir(t, "noid-btc-prog-payload-");
  const btcDir = path.join(tmpDir, "btc");
  fs.mkdirSync(btcDir, { recursive: true, mode: 0o700 });
  const swapFile = path.join(btcDir, "main-alice-1.btc.json");
  fs.writeFileSync(
    swapFile,
    JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-mainnet", phase: "btc_locked" })),
    { mode: 0o600 }
  );

  const payload = server.programPayload(
    {
      version: "0.6.0",
      dataDir: tmpDir,
      runsDir: path.join(tmpDir, "runs"),
      vault: {
        ready: () => ({ ok: true }),
        recoveryConfirmed: () => true,
        newSwapAllowed: () => ({ ok: true }),
      },
      nodeStatus: () => ({ noid: { state: "ok" }, eth: { state: "ok" } }),
    },
    {
      scanIfStale: () => {},
      programSettings: () => ({ board: { relays: [] }, eth: {} }),
      slotSwap: () => null,
      list: () => [],
    },
    null,
    { btcDir }
  );

  assert.ok(Array.isArray(payload.btc_swaps));
  assert.equal(payload.btc_swaps.length, 1);
  const entry = payload.btc_swaps[0];
  assert.equal(entry.id, "main-alice-1");
  assert.equal(entry.chain, "bitcoin");
  assert.equal(entry.asset, "BTC");
  assert.equal(entry.role, "alice");
  assert.equal(entry.profile, "btc-mainnet");
  assert.equal(entry.network, "mainnet");
  assert.equal(entry.mainnet, true);
  assert.equal(entry.at_stake, true);
  assert.equal(entry.amount_noid, "10");
  assert.equal(entry.amount_btc, "0.001");

  const serialized = JSON.stringify(payload.btc_swaps);
  assert.ok(!serialized.includes(tmpDir), "must never leak btcDir path");
  assert.ok(!serialized.includes(PUB_ALICE), "must never leak pubkeys");
  assert.ok(!serialized.includes(PUB_BOB), "must never leak pubkeys");
  assert.ok(!serialized.includes(ALICE_NOID), "must never leak addresses");
  assert.ok(!serialized.includes(BOB_NOID), "must never leak addresses");
  assert.ok(!serialized.includes(WIF_CANARY), "must never leak secrets");
  assert.ok(!serialized.includes("SUPER_SECRET"), "must never leak sealed secrets");
});

test("v0.6.1 consumer BTC UI: single-focus tabs, auto-ID/auto-keygen/auto-locktime, stepper, inline SVG QR, collapsed Advanced folds, and settings prefill", async (t) => {
  const tmpDir = makeTempDir(t, "noid-btc-consumer-ui-");
  const alicePath = path.join(tmpDir, "alice-auto.btc.json");
  fs.writeFileSync(alicePath, JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-mainnet", phase: "created" })), "utf8");
  const aliceSwap = btcOps.readBtcSwapPublic(alicePath);

  const calls = [];
  const capPayload = {
    ...btcOps.getCapabilities(null, { passphrase: PASSPHRASE }),
    btcDirConfigured: true,
    walletConfigured: false,
    swaps: [],
    count: 0,
  };

  const realQr = require("../lib/qr");
  const qrRendered = [];
  const page = await loadPage({
    hash: "#token=btc-v061-tok",
    patch: (sandbox) => {
      sandbox.No1dQr = {
        renderSvgElement: (val, opts) => {
          qrRendered.push(val);
          assert.ok(realQr.encodeMatrix(String(val)).size >= 21);
          const svg = sandbox.document.createElement("svg");
          svg.setAttribute("class", "qr-svg");
          svg.setAttribute("role", "img");
          if (opts && opts.ariaLabel) svg.setAttribute("aria-label", opts.ariaLabel);
          svg.setAttribute("data-qr-value", val);
          return svg;
        },
      };
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/settings": () => ({
        status: 200,
        body: { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:18443", noid_payout: ALICE_NOID } },
      }),
      "GET /api/btc/state": () => ({ status: 200, body: capPayload }),
      "POST /api/btc/keygen": (_u, body) => {
        calls.push(["keygen", body]);
        return {
          status: 200,
          body: { ok: true, network: "mainnet", address: "bc1qtestmainnetaddr000000000000000000000", pubkey: PUB_ALICE, keyFile: body.name },
        };
      },
      "POST /api/btc/tip": (_u, body) => {
        calls.push(["tip", body]);
        return { status: 200, body: { ok: true, tip: { tipHeight: 900000, dualVerified: true } } };
      },
      "POST /api/btc/swaps/create": (_u, body) => {
        calls.push(["create", body]);
        capPayload.swaps = [aliceSwap];
        capPayload.count = 1;
        return { status: 200, body: { ok: true, swap: aliceSwap, bundleFile: `${body.id}.bundle.json`, bundleJson: "{\"v\":1}" } };
      },
    }),
  });

  // Open panel when 0 swaps exist -> defaults cleanly to "New Bitcoin swap" tab & prefills NOID RPC + payout from /api/settings
  await page.window.NoidBtcPanel.open();
  await page.flush();
  assert.equal(page.window.NoidBtcPanel.getState().activeTab, "new");
  assert.equal(page.byId("btc-panel-new").hidden, false);
  assert.equal(page.byId("btc-panel-swaps").hidden, true);
  assert.equal(page.byId("btc-panel-settings").hidden, true);
  assert.equal(page.byId("btc-create-alice-noid").value, ALICE_NOID, "must prefill NOID address from /api/settings");
  assert.equal(page.byId("btc-noid-rpc").value, "http://127.0.0.1:18443", "must prefill NOID RPC from /api/settings");
  assert.equal(Boolean(page.byId("btc-create-advanced-fold").open), false, "Advanced create fold must start collapsed");
  assert.equal(Boolean(page.byId("btc-invite-share-fold").open), false, "Share invite fold must start collapsed");

  // Fill ONLY plain-English fields (leave swap ID, own pubkey, and locktime completely blank!)
  page.byId("btc-create-noid-amt").value = "10";
  await page.byId("btc-create-noid-amt").fire("input");
  page.byId("btc-create-btc-amt").value = "0.001";
  await page.byId("btc-create-btc-amt").fire("input");
  page.byId("btc-create-bob-noid").value = BOB_NOID;
  await page.byId("btc-create-bob-noid").fire("input");
  page.byId("btc-create-bob-pubkey").value = PUB_BOB;
  await page.byId("btc-create-bob-pubkey").fire("input");

  await page.byId("btc-create-submit").click();
  await page.flush();

  const kgCall = calls.find((c) => c[0] === "keygen");
  const tipCall = calls.find((c) => c[0] === "tip");
  const createCall = calls.find((c) => c[0] === "create");
  assert.ok(kgCall, "must auto-generate Bitcoin swap key when own pubkey is blank");
  assert.ok(tipCall, "must auto-fetch Bitcoin tip when locktime is blank");
  assert.ok(createCall, "must submit swap creation after auto-setup");
  assert.match(createCall[1].id, /^btc-\d{6}-[0-9a-f]{4}$/, "must auto-generate valid swap ID");
  assert.equal(createCall[1].aliceBtcPubkey, PUB_ALICE, "must populate auto-generated pubkey");
  assert.equal(createCall[1].locktime, "900024", "must auto-compute locktime as tipHeight + 24");

  // After create, panel switches automatically to Active swaps with stepper, expanded active-deposit QR, and collapsed Advanced fold
  assert.equal(page.window.NoidBtcPanel.getState().activeTab, "swaps");
  assert.equal(page.byId("btc-panel-swaps").hidden, false);
  assert.equal(page.byId("btc-panel-new").hidden, true);
  assert.ok(page.byId("btc-stepper-wrap"), "active swap must render 4-step visual stepper");
  assert.ok(page.byId("btc-step-progress"), "active swap must render <progress> bar");
  assert.ok(page.byId("btc-p2wsh-addr"), "Alice swap still shows Bitcoin lock address reference");
  assert.equal(page.byId("btc-qr-p2wsh"), null, "Alice must NOT see a Bitcoin deposit QR for P2WSH lock address");
  assert.ok(page.byId("btc-qr-noid-root"), "Alice swap must render inline SVG QR control for Parano1d deposit address");
  assert.equal(page.byId("btc-qr-noid-root").open, true, "active Alice NOID deposit QR expands by default");
  assert.match(textOf(page.byId("btc-qr-noid-root")), /Send exact amount: 10 NOID/);
  assert.match(textOf(page.byId("btc-qr-noid-root")), /QR encodes address only — enter exact amount in your wallet/);
  assert.equal(Boolean(page.byId("btc-advanced-fold").open), false, "Advanced tools & raw log fold must start collapsed");
  assert.ok(page.byId("btc-consumer-refresh-btn"), "active swap must render single Refresh progress button");

  // Regression (P0-2: Claude 03:C-2, 03:M-2, 03:M-7 + AG B-H1): Bob's BTC P2WSH address, Copy button,
  // and QR must be COMPLETELY HIDDEN before finality, on unverified equiv, on missing/"Bob unsafe" verdict,
  // after a pending lock_btc intent or funding tx (double-pay guard), and in terminal states; and rendered ONLY
  // when noid_funded && eqValid && noidFundedFinal && fresh lock_btc verdict && no lock_btc intent/funding tx.
  const nowSecUi = Math.floor(Date.now() / 1000);
  const freshLockVerdict = {
    action: "lock_btc",
    reason: null,
    blockers: [],
    noid_tip: 300050,
    btc_tip: 850000,
    checked_at: nowSecUi,
  };
  const unsafeVerdict = {
    action: "wait",
    reason: "BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 24",
    blockers: ["BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 24"],
    noid_tip: 300050,
    btc_tip: 850000,
    checked_at: nowSecUi,
  };
  const makeBobFixture = (id, opts) => {
    const filePhase = opts.filePhase || opts.phase;
    const p = path.join(tmpDir, `${id}.btc.json`);
    fs.writeFileSync(
      p,
      JSON.stringify(
        makeBtcSwapJson({
          role: "bob",
          profile: "btc-mainnet",
          ...opts,
          phase: filePhase,
        })
      ),
      "utf8"
    );
    return {
      ...btcOps.readBtcSwapPublic(p),
      id,
      phase: opts.phase,
      noidFundedFinal: Boolean(opts.noidFundedFinal),
      isTerminal: Boolean(opts.isTerminal),
    };
  };
  const bobCreated = makeBobFixture("bob-created", { phase: "created", equivVerified: false, noidFundedFinal: false });
  const bobReady = makeBobFixture("bob-ready", {
    phase: "ready",
    filePhase: "created",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: false,
  });
  const bobUnfinal = makeBobFixture("bob-unfinal", {
    phase: "noid_funded",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: false,
  });
  const bobUnverified = makeBobFixture("bob-unverified", {
    phase: "noid_funded",
    equivVerified: false,
    noidFundedFinal: true,
  });
  const bobUnsafe = makeBobFixture("bob-unsafe", {
    phase: "noid_funded",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: true,
    lastVerdict: unsafeVerdict,
  });
  const bobLockIntent = makeBobFixture("bob-intent", {
    phase: "noid_funded",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: true,
    lastVerdict: freshLockVerdict,
    pendingIntent: { kind: "lock_btc", created_at: nowSecUi, note: "txid:" + "aa".repeat(32) },
  });
  const bobTerminal = makeBobFixture("bob-terminal", {
    phase: "settled",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: true,
    isTerminal: true,
  });
  const bobSwapDue = makeBobFixture("bob-due", {
    phase: "noid_funded",
    equivVerified: true,
    equivReceiptSha256: "ee".repeat(32),
    equivImageId: btcOps.EQUIV_IMAGE_ID_HEX,
    noidFundedFinal: true,
    lastVerdict: freshLockVerdict,
  });

  capPayload.swaps = [aliceSwap, bobCreated, bobReady, bobUnfinal, bobUnverified, bobUnsafe, bobLockIntent, bobTerminal, bobSwapDue];
  capPayload.count = capPayload.swaps.length;
  await page.byId("btc-refresh-btn").click();
  await page.flush();

  for (const earlyId of ["bob-created", "bob-ready", "bob-unfinal", "bob-unverified", "bob-unsafe"]) {
    await page.window.NoidBtcPanel.openSwap(earlyId);
    await page.flush();
    assert.equal(page.byId("btc-qr-p2wsh"), null, `${earlyId}: BTC lock QR must be HIDDEN before safety gate passes`);
    assert.equal(page.byId("btc-p2wsh-addr"), null, `${earlyId}: BTC P2WSH address must be HIDDEN before safety gate passes`);
    assert.equal(page.byId("btc-qr-noid-root"), null, `${earlyId}: Bob must NEVER see Alice NOID root deposit QR`);
    const waitNote = page.byId("btc-p2wsh-wait-note");
    assert.ok(waitNote, `${earlyId}: must show explicit wait/blocked note before lock gate passes`);
    if (earlyId === "bob-unsafe") {
      assert.match(textOf(waitNote), /exceeds profile maximum/i);
    } else {
      assert.match(textOf(waitNote), /do not send BTC yet/i);
    }
  }

  await page.window.NoidBtcPanel.openSwap("bob-intent");
  await page.flush();
  assert.equal(page.byId("btc-qr-p2wsh"), null, "pending lock_btc intent must HIDE P2WSH QR (double-pay guard)");
  assert.equal(page.byId("btc-p2wsh-addr"), null, "pending lock_btc intent must HIDE P2WSH address");
  assert.match(textOf(page.byId("btc-p2wsh-sent-note")), /do not pay again/i);

  await page.window.NoidBtcPanel.openSwap("bob-terminal");
  await page.flush();
  assert.equal(page.byId("btc-qr-p2wsh"), null, "terminal swap must NOT render a BTC deposit QR");
  assert.equal(page.byId("btc-qr-noid-root"), null, "terminal swap must NOT render a NOID deposit QR");

  await page.window.NoidBtcPanel.openSwap("bob-due");
  await page.flush();
  const bobP2wshQr = page.byId("btc-qr-p2wsh");
  assert.ok(bobP2wshQr, "active Bob BTC deposit QR renders once fresh lock_btc verdict passes");
  assert.equal(bobP2wshQr.open, true, "active Bob BTC deposit QR expands ONLY when noid_funded && eqValid && noidFundedFinal && fresh lock_btc verdict");
  assert.ok(page.byId("btc-p2wsh-addr"), "P2WSH address renders once fresh lock_btc verdict passes");
  assert.equal(page.byId("btc-p2wsh-wait-note"), null, "wait note is hidden once lock gate passes");
  assert.match(textOf(bobP2wshQr), /Lock exact amount: 0\.001 BTC/);
  assert.equal(page.byId("btc-action-send-btn").classList.contains("btc-btn-due"), true, "active due Lock Bitcoin uses amber .btc-btn-due");
  page.byId("btc-action-kind").value = "refund";
  await page.byId("btc-action-kind").fire("change");
  assert.equal(page.byId("btc-action-send-btn").classList.contains("btc-btn-danger"), true, "refund uses outlined .btc-btn-danger");
  bobP2wshQr.open = false;
  await bobP2wshQr.fire("toggle");
  await page.window.NoidBtcPanel.openSwap(aliceSwap.id);
  await page.flush();
  assert.equal(page.byId("btc-qr-noid-root").open, true, "closing Bob QR does not affect Alice QR");
  await page.window.NoidBtcPanel.openSwap("bob-due");
  await page.flush();
  assert.equal(page.byId("btc-qr-p2wsh").open, false, "Bob QR remembers per-swap closed toggle");

  // Tab navigation works cleanly
  await page.byId("btc-tab-settings").click();
  assert.equal(page.byId("btc-panel-settings").hidden, false);
  assert.equal(page.byId("btc-panel-swaps").hidden, true);
  await page.byId("btc-tab-swaps").click();
  assert.equal(page.byId("btc-panel-swaps").hidden, false);
});
