"use strict";
// Milestones M2-EVM, M3-wiring, M4 (Guided Empty Home + Payout Readiness), M5 (On-demand App Health Drawer & /api/program/health).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");

const { loadPage } = require("./program-page-dom");
const PF = require("./program-page-fixtures");
const { NOW, TERMS, mkTick } = require("./helpers");
const { makeEnv, request } = require("./program-harness");
const programsettings = require("../lib/programsettings");
const { NOID_PAYOUT, ETH_PAYOUT } = require("./steps-fixtures/settings");
const { createProgram } = require("../../../desktop/lib/program");
const server = require("../server");

const APP_DIR = path.join(__dirname, "..");
const SOL_PAYOUT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const ADDR_NOID = "o1qpf9a3s4t5u6v7w8x9y0z2a3c4d5e6f7g8h9j0k2m3n4p5q6r7s8t9u0v2";
const ADDR_ETH = "0x" + "a1".repeat(20);
const PAYOUT_ETH = "0x" + "3c".repeat(20);
const KEY_ADDR = "0x" + "b2".repeat(20);
const OWN_NOID = "o1bobparano1daddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const HEX = "b4271c7f3ea51fe7";
const LM = { hex: HEX, at: NOW };

function hasClass(node, cls) {
  return Boolean(node && typeof node.className === "string" && node.className.split(/\s+/).includes(cls));
}

function squash(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function textOf(n) {
  return n ? n.textContent || "" : "";
}

function mkSwapPayload(role, profile, asset) {
  const tokAsset = asset === "USDT" || asset === "USDC" ? asset : null;
  const native = profile === "polygon" ? "POL" : profile === "bsc" ? "BNB" : "ETH";
  const dec = profile === "bsc" ? 18 : 6;
  const status = {
    at: NOW,
    age_s: 10,
    ok: true,
    problems: [],
    show: true,
    noid:
      role === "alice"
        ? {
            address: ADDR_NOID,
            plain_micronoid: "1000000",
            amount_micronoid: "5000000",
            fee_reserve_micronoid: "9000",
            need_micronoid: "5009000",
            covers: false,
            tip: "280500",
          }
        : null,
    eth: {
      address: ADDR_ETH,
      required_wei: "1000000000000000",
      reserve_wei: "200000000000000",
      amount_wei: role === "bob" && !tokAsset ? "1000000000000000" : "0",
      balance_wei: role === "bob" && tokAsset ? "5000000000000000" : "0",
      shortfall_wei: role === "bob" && tokAsset ? "0" : "1000000000000000",
      covered: Boolean(role === "bob" && tokAsset),
      key_checked: true,
    },
    token:
      role === "bob" && tokAsset
        ? {
            asset: tokAsset,
            token: "0x" + "77".repeat(20),
            address: ADDR_ETH,
            decimals: dec,
            required: dec === 18 ? "10000000000000000000" : "10000000",
            balance: "0",
            shortfall: dec === 18 ? "10000000000000000000" : "10000000",
            covered: false,
          }
        : null,
  };
  const apRole = {
    available: true,
    on: true,
    doing: "Waiting for deposit.",
    waiting_reason: null,
    approved_at: NOW - 60,
    terms_changed: false,
    expected_typed: role === "alice" ? "5 NOID" : `10 ${tokAsset || native}`,
    gets_text: role === "alice" ? `10 ${tokAsset || native}` : "5 NOID",
    statements: [],
    needs_you: [],
    wallet: true,
    funding_offered: true,
    payouts: { noid: "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx", eth: PAYOUT_ETH },
    board: false,
  };
  const p = PF.runPayload(role, {
    jobs: [PF.job("setup"), PF.job(`wallet-setup-${role}`)],
    bundle_file: role === "alice" ? { name: "alice.bundle.json" } : null,
    wallet: {
      on: true,
      ambiguous: false,
      noid_payout: "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx",
      eth_payout: PAYOUT_ETH,
      roles: {
        alice: { swap_file: role === "alice", addresses_file: true, status: role === "alice" ? status : null },
        bob: { swap_file: role === "bob", addresses_file: true, key_address: KEY_ADDR, status: role === "bob" ? status : null },
      },
    },
    watch: { started_here: true, some_loop_running: true, mode: "read" },
    check_line: { hex: HEX, from: role === "alice" ? "prepare" : "join" },
    line_match: LM,
    autopilot: { [role]: apRole },
    program: { swap: null, own_noid: OWN_NOID, profile, asset },
    table: ["setup", `wallet-setup-${role}`, "prepare", "join", "watch-start", `tick-${role}`, `wallet-status-${role}`],
  });
  const phase = role === "bob" ? "funded" : "created";
  p.roles = { alice: null, bob: null, [role]: { tick: mkTick({ phase }), tick_mtime: NOW - 3, tick_error: null, tick_writing: false, err_text: null, loop: null } };
  p.terms = { ...TERMS, profile, asset, amount_micronoid: 5000000, eth: { ...TERMS.eth, asset, token_decimals: dec } };
  p.server_now = NOW;
  return p;
}

// =========================================================================
// M3: errortranslate.js wiring + verbatim #pg-details preservation
// =========================================================================

test("M3: index.html, server.js, and loadPage wire lib/errortranslate.js after enginetext.js and preserve raw #pg-details", async () => {
  const html = fs.readFileSync(path.join(APP_DIR, "index.html"), "utf8");
  const engIdx = html.indexOf('<script src="/enginetext.js"></script>');
  const etIdx = html.indexOf('<script src="/errortranslate.js"></script>');
  const vmIdx = html.indexOf('<script src="/viewmodel.js"></script>');
  assert.ok(engIdx >= 0 && etIdx > engIdx && vmIdx > etIdx, "index.html loads /errortranslate.js after /enginetext.js and before /viewmodel.js");

  const env = makeEnv();
  try {
    const { srv } = await env.start();
    const res = await request(srv, null, "GET", "/errortranslate.js");
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /^text\/javascript/);
    assert.match(res.text, /NoidErrorTranslate/);
  } finally {
    await env.cleanup();
  }

  const page = await loadPage({
    fetch: PF.router({
      "GET /api/program": () => ({ status: 200, body: PF.prog() }),
      "GET /api/run": () => ({ status: 200, body: mkSwapPayload("alice", "production", "ETH") }),
    }),
  });
  assert.equal(typeof page.window.NoidErrorTranslate, "object");
  assert.equal(typeof page.window.NoidErrorTranslate.translateError, "function");

  await page.byId("pg-root").all((n) => n.tag === "button" && hasClass(n, "pg-row"))[0].click();
  await page.flush();
  const detailsBody = page.byId("pg-details-body");
  assert.ok(detailsBody.querySelector("#swap-head"), "raw swap-head preserved inside #pg-details");
  assert.ok(detailsBody.querySelector("#op-view"), "raw engine diagnostics #op-view preserved inside #pg-details");
});

// =========================================================================
// M2: Deposit QR check on NOID, ETH L1, and L2 networks (native & ERC-20)
// =========================================================================

test("M2: deposit QR cards render CSP-safe SVG address-only payloads with L2 chain metadata across Base, Optimism, Arbitrum, Polygon, and BSC", async () => {
  const qrSrc = fs.readFileSync(path.join(APP_DIR, "lib", "qr.js"), "utf8");
  const cases = [
    { role: "alice", profile: "base", asset: "ETH", expectedQrNet: "Base", expectedAmountRe: /Send at least 0\.001 ETH/ },
    { role: "bob", profile: "optimism", asset: "USDC", expectedQrNet: "Optimism", expectedAmountRe: /Send at least 10 USDC/ },
    { role: "bob", profile: "arbitrum", asset: "USDT", expectedQrNet: "Arbitrum One", expectedAmountRe: /Send at least 10 USDT/ },
    { role: "bob", profile: "polygon", asset: "POL", expectedQrNet: "Polygon PoS", expectedAmountRe: /Send at least 0\.001 POL/ },
    { role: "bob", profile: "bsc", asset: "USDT", expectedQrNet: "BNB Smart Chain", expectedAmountRe: /Send at least 10 USDT/ },
  ];

  for (const c of cases) {
    const page = await loadPage({
      patch(ctx) {
        vm.runInContext(qrSrc, ctx, { filename: "qr.js" });
      },
      fetch: PF.router({
        "GET /api/program": () => ({
          status: 200,
          body: PF.prog({
            swaps: [PF.summary({ swap: PF.SWAP_A, role: c.role, profile: c.profile, asset: c.asset, active: true, phase: c.role === "bob" ? "funded" : "created" })],
          }),
        }),
        "GET /api/run": () => ({ status: 200, body: mkSwapPayload(c.role, c.profile, c.asset) }),
      }),
    });
    const rows = page.byId("pg-root").all((n) => n.tag === "button" && hasClass(n, "pg-row"));
    await rows[0].click();
    await page.flush();

    const qrCards = page.byId("pg-card").all((n) => hasClass(n, "deposit-qr"));
    assert.ok(qrCards.length >= 1, `${c.profile} ${c.asset} has at least 1 QR card`);
    if (c.role === "alice") {
      assert.equal(qrCards.length, 2, "Alice deposit shows NOID + native EVM QR cards");
      assert.equal(qrCards[0].dataset.qrAddr, ADDR_NOID);
      assert.equal(qrCards[0].dataset.qrNetwork, undefined, "NOID QR is not tagged with EVM L2 name");
      assert.match(squash(textOf(qrCards[0])), /Scan from mobile wallet/);
      assert.match(squash(textOf(qrCards[0])), /QR encodes address only — enter the exact amount in your wallet/);
    }
    const evmQr = qrCards[qrCards.length - 1];
    assert.equal(evmQr.dataset.qrAddr, ADDR_ETH);
    assert.equal(evmQr.dataset.qrNetwork, c.expectedQrNet);
    const svg = evmQr.querySelector("svg.qr-svg");
    assert.ok(svg, `${c.profile} renders crisp SVG`);
    assert.equal(svg.getAttribute("style"), null, "SVG has zero inline style");
    const qrText = squash(textOf(evmQr));
    assert.ok(qrText.includes(`Scan from mobile wallet · ${c.expectedQrNet}`), `${c.profile} shows L2 chain context: ${qrText}`);
    assert.match(qrText, c.expectedAmountRe);
    assert.match(qrText, /QR encodes address only — enter the exact amount in your wallet/);
  }
});

// =========================================================================
// M4: Guided Empty Home + Payout Readiness Card + /api/program payout_ready
// =========================================================================

test("M4-UI: empty Home renders Swap NOID + Provide Liquidity cards and Payout-Address Readiness Check while preserving existing contracts", async () => {
  let lpOpenCount = 0;
  let solClosed = false;
  const page = await loadPage({
    patch(ctx) {
      ctx.window.No1dSol = { init: () => {}, getState: () => ({ open: true }), close: () => { solClosed = true; } };
      ctx.window.NoidSolPanel = ctx.window.No1dSol;
      ctx.window.NoidLiquidityPanel = {
        init: () => {},
        getState: () => ({ open: false }),
        open: () => { lpOpenCount += 1; },
        close: () => {},
        toggle: () => { lpOpenCount += 1; },
      };
    },
    fetch: PF.router({
      "GET /api/program": () => ({
        status: 200,
        body: PF.prog({
          swaps: [],
          payout_ready: { noid: true, eth: true, eth_mainnet_usable: false, sol: false },
          form: {
            roles: ["alice", "bob"],
            assets: ["ETH", "POL", "BNB", "USDT", "USDC", "SOL"],
            profiles: {
              production: { max_noid: 20000, max_eth: 1, mainnet: true },
              base: { max_noid: 20000, max_eth: 1, mainnet: true },
              arbitrum: { max_noid: 20000, max_eth: 1, mainnet: true },
            },
          },
        }),
      }),
      "GET /api/settings": () => ({
        status: 200,
        body: { ok: true, settings: programsettings.defaults(), payout_history: [], payout_history_state: "ok" },
      }),
    }),
  });
  await page.flush();

  const root = page.byId("pg-root");
  const emptyBox = root.all((n) => hasClass(n, "pg-empty"))[0];
  assert.ok(emptyBox);
  assert.equal(emptyBox.querySelector("h2").textContent, "No swaps yet");
  assert.ok(page.byId("pg-empty-chains"), "#pg-empty-chains preserved inside Swap NOID card");
  assert.ok(page.byId("pg-empty-new"), "#pg-empty-new preserved");
  assert.ok(page.byId("pg-empty-offers"), "#pg-empty-offers preserved");
  const lpBtn = page.byId("pg-empty-lp");
  assert.ok(lpBtn && lpBtn.disabled !== true, "#pg-empty-lp rendered and enabled");
  await lpBtn.click();
  assert.equal(lpOpenCount, 1, "clicking #pg-empty-lp opens Provide Liquidity");
  assert.equal(solClosed, true, "opening Provide Liquidity closes other open slide-over panels");

  const readiness = page.byId("pg-readiness");
  assert.ok(readiness, "Payout-Address Readiness card rendered");
  const rText = squash(textOf(readiness));
  assert.match(rText, /Parano1d \(NOID\)\s*Ready/);
  assert.match(rText, /Ethereum & L2s\s*Needs mainnet address/);
  assert.match(rText, /Solana\s*Optional · not set/);
  assert.match(rText, /came from a test network or needs mainnet confirmation/);

  await page.byId("pg-readiness-settings").click();
  await page.flush();
  assert.equal(page.byId("pg-root").querySelector("h1").textContent, "Settings");

  // Graceful fallback when payout_ready is omitted and NoidLiquidityPanel is unavailable
  const legacyPage = await loadPage({
    patch(ctx) {
      ctx.window.NoidLiquidityPanel = null;
    },
    fetch: PF.router({
      "GET /api/program": () => ({ status: 200, body: PF.prog({ swaps: [] }) }),
    }),
  });
  await legacyPage.flush();
  assert.equal(legacyPage.byId("pg-empty-lp").disabled, true, "gracefully disables LP button when panel unavailable");
  assert.match(squash(textOf(legacyPage.byId("pg-readiness"))), /Check in Settings/);
});

test("M4-Server: /api/program includes non-secret payout_ready booleans and zero addresses, keys, or URLs", async () => {
  const env = makeEnv();
  try {
    const base = programsettings.defaults();
    programsettings.save(env.dataDir, {
      ...base,
      noid_payout: NOID_PAYOUT,
      eth_payout: ETH_PAYOUT,
      eth_payout_profile: "sepolia",
      sol_payout: SOL_PAYOUT,
    });
    const { api } = await env.start();
    const rTest = await api("GET", "/api/program");
    assert.equal(rTest.status, 200);
    assert.deepEqual(rTest.body.payout_ready, {
      noid: true,
      eth: true,
      eth_mainnet_usable: false,
      sol: true,
    });
    assert.equal(rTest.text.includes(NOID_PAYOUT), false);
    assert.equal(rTest.text.includes(ETH_PAYOUT), false);
    assert.equal(rTest.text.includes(SOL_PAYOUT), false);

    programsettings.save(env.dataDir, {
      ...base,
      noid_payout: NOID_PAYOUT,
      eth_payout: ETH_PAYOUT,
      eth_payout_profile: "base",
      sol_payout: null,
    });
    const rMain = await api("GET", "/api/program");
    assert.deepEqual(rMain.body.payout_ready, {
      noid: true,
      eth: true,
      eth_mainnet_usable: true,
      sol: false,
    });
  } finally {
    await env.cleanup();
  }
});

// =========================================================================
// M5: On-demand App Health Drawer, Zero Boot Probes, Auth, Scrubbing & Bounds
// =========================================================================

test("M5-UI: zero health probes on boot; clicking #pg-health-btn opens #pg-health-drawer, runs check, rechecks, and closes cleanly", async () => {
  let healthCalls = 0;
  const page = await loadPage({
    fetch: PF.router({
      "GET /api/program": () => ({ status: 200, body: PF.prog({ swaps: [] }) }),
      "GET /api/program/health": () => {
        healthCalls += 1;
        return {
          status: 200,
          body: {
            ok: true,
            checked_at: 1_800_000_000_000,
            overall: healthCalls === 1 ? "attention" : "ready",
            items: [
              { id: "noid", label: "Parano1d node", status: "ok", summary: "Connected and synced (block 1234).", fix: null },
              { id: "eth", label: "Ethereum & L2", status: "ok", summary: "Connected; gas fee estimate ready.", fix: null },
              { id: "solana", label: "Solana", status: "off", summary: "Not enabled (optional).", fix: null },
              { id: "relays", label: "Offer relays", status: healthCalls === 1 ? "warn" : "ok", summary: healthCalls === 1 ? "1 of 3 relays connected." : "3 of 3 relays connected.", fix: healthCalls === 1 ? "Offers work, though some relays did not reply." : null },
              { id: "fees_payout", label: "Fee & payout readiness", status: "ok", summary: "Vault unlocked, fees available, and payout addresses ready.", fix: null },
            ],
          },
        };
      },
    }),
  });
  await page.flush();

  assert.equal(healthCalls, 0, "booting home fires ZERO /api/program/health requests");
  const btn = page.byId("pg-health-btn");
  assert.ok(btn, "#pg-health-btn exists");
  assert.equal(hasClass(btn, "chip"), false, "#pg-health-btn must not carry .chip class");
  assert.equal(hasClass(btn, "icon"), false, "#pg-health-btn must not carry .icon class");
  assert.equal(page.byId("pg-health-drawer"), null, "drawer not rendered before user click");

  await btn.click();
  await page.flush();
  assert.equal(healthCalls, 1, "explicit click triggers /api/program/health");
  const drawer = page.byId("pg-health-drawer");
  assert.ok(drawer, "drawer opened");
  assert.equal(drawer.attrs.role, "dialog");
  assert.equal(drawer.attrs["aria-modal"], "true");
  const dText = squash(textOf(drawer));
  assert.match(dText, /Parano1d node/);
  assert.match(dText, /Ethereum & L2/);
  assert.match(dText, /Offer relays/);
  assert.match(dText, /Fee & payout readiness/);
  assert.match(dText, /Needs attention before swapping/);

  await page.byId("pg-health-recheck").click();
  await page.flush();
  assert.equal(healthCalls, 2);
  assert.match(squash(textOf(page.byId("pg-health-drawer"))), /Everything looks ready/);

  await page.document.fire("keydown", { key: "Escape" });
  assert.equal(page.byId("pg-health-drawer"), null, "Escape closes drawer");

  await btn.click();
  await page.flush();
  assert.equal(healthCalls, 3);
  await page.byId("pg-health-close").click();
  assert.equal(page.byId("pg-health-drawer"), null, "Close button closes drawer");
});

test("M5-Server: /api/program/health enforces auth/CSRF, probes relays ONLY on health request, scrubs URLs/paths/addresses, and honors 3s timeout", async () => {
  const env = makeEnv();
  try {
    let wsCreated = 0;
    class FakeWs {
      constructor() {
        wsCreated += 1;
        queueMicrotask(() => {
          if (typeof this.onopen === "function") this.onopen();
        });
      }
      close() {}
    }
    const base = programsettings.defaults();
    programsettings.save(env.dataDir, {
      ...base,
      noid_payout: NOID_PAYOUT,
      eth_payout: ETH_PAYOUT,
      eth_payout_profile: "production",
    });

    env.node.noid.why = "RPC failed at https://user:secret@rpc.internal:9999/v1 reading /Users/cash/.parano1d/key";
    env.node.noid.state = "error";
    env.node.solana = {
      state: "down",
      cluster: "mainnet-beta",
      slot: null,
      rpc_count: 1,
      checked_at: null,
      why: "Error contacting https://sol-secret.example/rpc for C:\\Users\\cash\\sol",
    };

    const { srv, api } = await env.start({
      health: { WebSocket: FakeWs, timeoutMs: 250, lookup: async () => ({ address: "93.184.216.34", family: 4 }) },
    });

    // Zero relay probes during /api/program
    const progRes = await api("GET", "/api/program");
    assert.equal(progRes.status, 200);
    assert.equal(wsCreated, 0, "/api/program must NEVER open relay WebSockets");

    // Auth & CSRF guards
    assert.equal((await request(srv, null, "GET", "/api/program/health")).status, 401);
    assert.equal((await api("GET", "no1d://evil.example/api/program/health")).status, 403);
    assert.equal((await api("GET", "/api/program/health", undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    const bareRes = {
      headersSent: false,
      statusCode: null,
      writeHead(code) { this.statusCode = code; },
      end(body) { this.body = body; },
    };
    await srv.handler({ method: "GET", url: "/api/program/health", headers: { "x-swap-token": srv.token } }, bareRes);
    assert.equal(bareRes.statusCode, 403, "unmarked non-adapter request refused with 403");

    // Explicit /api/program/health probes relays & scrubs secrets
    const hr = await api("GET", "/api/program/health");
    assert.equal(hr.status, 200);
    assert.ok(wsCreated >= 1, "GET /api/program/health probes relays on demand");
    assert.equal(hr.body.ok, false);
    assert.equal(hr.body.overall, "issue");
    assert.equal(hr.text.includes("rpc.internal"), false);
    assert.equal(hr.text.includes("user:secret"), false);
    assert.equal(hr.text.includes("/Users/cash"), false);
    assert.equal(hr.text.includes("sol-secret.example"), false);
    assert.equal(hr.text.includes(NOID_PAYOUT), false);
    assert.equal(hr.text.includes(ETH_PAYOUT), false);
    const relayItem = hr.body.items.find((x) => x.id === "relays");
    assert.equal(relayItem.status, "ok");

    // Hung checkHealth + hung maker.addresses bounded strictly at timeoutMs without hanging
    const hungProgram = {
      dataDir: env.dataDir,
      runsDir: env.runsDir,
      vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true },
      nodeStatus: () => ({ noid: { state: "ok", tip: 10 }, eth: { state: "ok" }, solana: { state: "off" } }),
      checkHealth: () => new Promise(() => {}),
      maker: {
        status: () => ({ live: true, halted: false, haltReasons: [] }),
        addresses: () => new Promise(() => {}),
      },
    };
    const started = Date.now();
    const bounded = await server.programHealthCheck(hungProgram, null, { timeoutMs: 120, makerTimeoutMs: 100 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `hung checks returned quickly (${elapsed}ms)`);
    assert.equal(bounded.overall, "issue");
    assert.match(bounded.items.find((x) => x.id === "noid").summary, /timed out/i);
  } finally {
    await env.cleanup();
  }
});

test("M5-Desktop: desktop/lib/program.js checkHealth delegates to nodeCheck.checkHealth and scrubs thrown/rejected errors", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noid-prog-health-"));
  try {
    const baseOpts = {
      dataDir: tmp,
      runsDir: path.join(tmp, "runs"),
      version: "0.8.1",
      platform: "darwin",
      execPath: "/Applications/No1d Swap.app/Contents/MacOS/No1d Swap",
      resourcesPath: "/Applications/No1d Swap.app/Contents/Resources",
      rootDir: tmp,
      isPackaged: false,
      homedir: tmp,
      env: {},
      vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true, newSwapAllowed: () => ({ ok: true }) },
      folderGuard: () => ({ ok: true, why: null }),
      makeOwnerOnlyDir: () => {},
      programsettings: { load: (d) => ({ dir: d }) },
      fs: { existsSync: () => true, readdirSync: () => ["setup.js", "README.md", "common.js", "lock.js"] },
      notify: () => {},
      onAtStake: () => {},
      chooseFile: async () => null,
      openHandlers: {},
    };

    const pNoCheck = createProgram({ ...baseOpts, nodeCheck: { status: () => ({}) } });
    assert.equal(pNoCheck.checkHealth({ timeoutMs: 3000 }), null);

    let seenOpts = null;
    const pWithCheck = createProgram({
      ...baseOpts,
      nodeCheck: {
        status: () => ({}),
        checkHealth: async (opts) => {
          seenOpts = opts;
          return { noid: { state: "ok" } };
        },
      },
    });
    const res = await pWithCheck.checkHealth({ timeoutMs: 3000, relays: ["wss://nos.lol"] });
    assert.deepEqual(seenOpts, { timeoutMs: 3000, relays: ["wss://nos.lol"] });
    assert.deepEqual(res, { noid: { state: "ok" } });

    const pThrow = createProgram({
      ...baseOpts,
      nodeCheck: {
        status: () => ({}),
        checkHealth: () => {
          throw new Error("secret https://node.internal/key");
        },
      },
    });
    assert.equal(pThrow.checkHealth({ timeoutMs: 3000 }), null);

    const pReject = createProgram({
      ...baseOpts,
      nodeCheck: {
        status: () => ({}),
        checkHealth: () => Promise.reject(new Error("/Users/cash/.parano1d")),
      },
    });
    assert.equal(await pReject.checkHealth({ timeoutMs: 3000 }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("audit M5 regressions: desktop { reachable, total } relay schema, Solana nodeTimedOut, SSRF lookup + allowLocalTest:false, and concurrent Re-check dedupe", async () => {
  const env = makeEnv();
  try {
    // 1. Real desktop nodecheck.js relay shape { state, reachable, total } is read accurately (not 0 of N)
    const desktopProgram = {
      dataDir: env.dataDir,
      runsDir: env.runsDir,
      vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true },
      nodeStatus: () => ({ noid: { state: "ok", tip: 500 }, eth: { state: "ok" }, solana: { state: "ok", slot: 999 } }),
      checkHealth: async () => ({
        checked_at: Date.now(),
        noid: { state: "ok", tip: 500, chain_checked: true },
        eth: { state: "ok", fee: { base_fee_wei: "1000000000", at: Date.now() } },
        solana: { state: "ok", slot: 999 },
        relays: { state: "ok", reachable: 2, total: 3, checked_at: Date.now() },
      }),
    };
    const rDesktop = await server.programHealthCheck(desktopProgram, null, { timeoutMs: 200 });
    const relaysItem = rDesktop.items.find((x) => x.id === "relays");
    assert.equal(relaysItem.status, "ok");
    assert.equal(relaysItem.summary, "2 of 3 relays connected.");

    // 2. Timed-out checkHealth NEVER falls back to stale cached Solana "ok"
    const hungSolProgram = {
      dataDir: env.dataDir,
      runsDir: env.runsDir,
      vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true },
      nodeStatus: () => ({ noid: { state: "ok", tip: 500 }, eth: { state: "ok" }, solana: { state: "ok", slot: 999 } }),
      checkHealth: () => new Promise(() => {}),
    };
    const rHungSol = await server.programHealthCheck(hungSolProgram, null, { timeoutMs: 80 });
    const solItem = rHungSol.items.find((x) => x.id === "solana");
    assert.equal(solItem.status, "error");
    assert.match(solItem.summary, /timed out/i);

    // 3. SSRF guard: allow_local_test=true in settings is ignored on /api/program/health, and private DNS lookup blocks WS open
    const psPath = path.join(env.dataDir, "settings.json");
    const curPs = fs.existsSync(psPath) ? JSON.parse(fs.readFileSync(psPath, "utf8")) : {};
    fs.writeFileSync(
      psPath,
      JSON.stringify({
        ...curPs,
        board: {
          relays: ["ws://127.0.0.1:7777", "wss://private-rebind.example.com"],
          allow_local_test: true,
        },
      }),
      "utf8",
    );
    let wsOpened = 0;
    class SpyWs {
      constructor() {
        wsOpened += 1;
      }
      close() {}
    }
    const ssrfProgram = {
      dataDir: env.dataDir,
      runsDir: env.runsDir,
      vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true },
      nodeStatus: () => ({ noid: { state: "ok", tip: 500 }, eth: { state: "ok" }, solana: { state: "off" } }),
    };
    const rSsrf = await server.programHealthCheck(ssrfProgram, null, {
      timeoutMs: 150,
      WebSocket: SpyWs,
      lookup: async () => ({ address: "127.0.0.1", family: 4 }),
    });
    assert.equal(wsOpened, 0, "must never open WebSocket to ws://127.0.0.1 or private DNS target");
    assert.equal(rSsrf.items.find((x) => x.id === "relays").status, "error");

    // 4. UI deduplicates concurrent Re-check clicks while a health probe is in flight
    let healthCalls = 0;
    let releaseHealth = null;
    const page = await loadPage({
      fetch: PF.router({
        "GET /api/program": () => ({ status: 200, body: PF.prog({ swaps: [] }) }),
        "GET /api/program/health": () => {
          healthCalls += 1;
          return new Promise((resolve) => {
            releaseHealth = () =>
              resolve({
                status: 200,
                body: { overall: "ready", checked_at: Date.now(), items: [{ id: "noid", label: "Parano1d node", status: "ok", summary: "Connected.", fix: null }] },
              });
          });
        },
      }),
    });
    await page.flush();
    page.byId("pg-health-btn").click();
    await page.flush();
    assert.equal(healthCalls, 1);
    const recheckBtn = page.byId("pg-health-recheck");
    assert.ok(recheckBtn);
    recheckBtn.click();
    recheckBtn.click();
    await page.flush();
    assert.equal(healthCalls, 1, "concurrent Re-check clicks while loading must NOT fire duplicate health probes");
    releaseHealth();
    await page.flush();
    assert.equal(page.byId("pg-health-recheck").disabled, false);
  } finally {
    await env.cleanup();
  }
});
