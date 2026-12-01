"use strict";
/**
 * Comprehensive unit, DOM, security, and live-HTTP tests for:
 *   - `ui/app/orderbook-panel.js` & `ui/app/orderbook.css` (Stage 3B Browser UI Panel)
 *   - `ui/app/index.html`, `ui/app/operator.js`, and `ui/app/server.js` wiring
 *   - `ui/app/lib/orderbook.js` v0.3.0 ERC-20 pin alignment (`PINNED_ERC20_CONTRACT`)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ob = require("../lib/orderbook");
const { PINNED_ERC20_CONTRACT } = require("../lib/swapform");
const { toChecksum } = require("../lib/walletrun");
const Panel = require("../orderbook-panel");
const { createServer, CSP_SCHEME } = require("../server");
const { Node, Text, textOf, loadPage, APP } = require("./program-page-dom");
const { makeEnv, request: programReq } = require("./program-harness");
const F = require("./program-page-fixtures");
const { BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const ETH_BOB_CHECK = toChecksum(BOB_ETH);
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();

function makeDoc() {
  const doc = {
    body: null,
    activeElement: null,
    createElement: (tag) => {
      const n = new Node(tag);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode: (t) => new Text(t),
    execCommand: () => false,
  };
  doc.body = doc.createElement("body");
  return doc;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-ob-panel-"));
}

function rawHttp(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { host: `127.0.0.1:${port}`, ...headers };
    for (const k of Object.keys(reqHeaders)) {
      if (reqHeaders[k] === undefined) delete reqHeaders[k];
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* non-JSON static file */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function httpFetchAdapter(port, defaultOrigin) {
  return async (url, init = {}) => {
    const method = (init && init.method) || "GET";
    const headers = { ...(init && init.headers ? init.headers : {}) };
    if (method === "POST" && defaultOrigin && !headers.origin && !headers.Origin) {
      headers.origin = defaultOrigin;
    }
    const r = await rawHttp(port, { method, path: url, headers, body: init.body });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => (r.json !== null ? r.json : { error: r.text || `HTTP ${r.status}` }),
    };
  };
}

async function withActionsConsoleServer(opts, fn) {
  const root = tmpDir();
  const runDir = path.join(root, "live-run-5");
  const pubDir = path.join(root, "pub");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(pubDir, { recursive: true });
  const server = createServer({
    mock: true,
    port: 0,
    host: "127.0.0.1",
    config: path.join(APP, "swaps.json"),
    mockDir: path.join(APP, "mock"),
    runDirs: [runDir, pubDir],
    allowActions: true,
    skipFolderCheck: true,
    wslDistro: "Ubuntu-24.04",
    wslRunDir: "/home/u/live-run-5",
    helpersDir: "/home/u/live-run-5/bin",
    repoLiveDir: "/mnt/c/repo/scripts/live",
    autopilotIntervalMs: 0,
    actionsDeps: {
      exec: (a, b, c, cb) => cb(null, "", ""),
      spawnDetached: () => ({ unref() {}, on() {} }),
      pollWatch: false,
    },
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fn({ port, token: server.runToken, server, runDir, pubDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function withReadOnlyConsoleServer(opts, fn) {
  const server = createServer({
    mock: true,
    port: 0,
    host: "127.0.0.1",
    config: path.join(APP, "swaps.json"),
    mockDir: path.join(APP, "mock"),
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fn({ port, token: server.runToken, server });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ------------------------------------------------------------------ 1. Pure-BigInt decimalToBaseUnits

test("1. Pure-BigInt decimalToBaseUnits: exact 6/9/18-dec parsing + strict rejection of precision loss, scientific notation, signs & overflow", () => {
  // Exact 6-dec (NOID / USDT / USDC)
  assert.deepEqual(Panel.decimalToBaseUnits("100", 6), { ok: true, value: 100_000_000n, units: "100000000" });
  assert.deepEqual(Panel.decimalToBaseUnits("0.01", 6), { ok: true, value: 10_000n, units: "10000" });
  assert.deepEqual(Panel.decimalToBaseUnits("25.123456", 6), { ok: true, value: 25_123_456n, units: "25123456" });

  // Exact 9-dec (SOL rent floor = 890,880 lamports)
  assert.deepEqual(Panel.decimalToBaseUnits("0.00089088", 9), { ok: true, value: 890_880n, units: "890880" });
  assert.deepEqual(Panel.decimalToBaseUnits("1.000000001", 9), { ok: true, value: 1_000_000_001n, units: "1000000001" });

  // Exact 18-dec (ETH wei precision where IEEE-754 double breaks!)
  assert.deepEqual(Panel.decimalToBaseUnits("0.100000000000000001", 18), {
    ok: true,
    value: 100_000_000_000_000_001n,
    units: "100000000000000001",
  });
  assert.deepEqual(Panel.decimalToBaseUnits("0.100000000000000002", 18), {
    ok: true,
    value: 100_000_000_000_000_002n,
    units: "100000000000000002",
  });

  // Zero allowed only when explicitly requested
  assert.equal(Panel.decimalToBaseUnits("0", 6).ok, false);
  assert.equal(Panel.decimalToBaseUnits("0.000000", 6).ok, false);
  assert.deepEqual(Panel.decimalToBaseUnits("0", 6, { allowZero: true }), { ok: true, value: 0n, units: "0" });

  // Strict refusal of truncation/rounding (too many fractional digits)
  assert.equal(Panel.decimalToBaseUnits("0.0000001", 6).ok, false);
  assert.equal(Panel.decimalToBaseUnits("0.0000000001", 9).ok, false);
  assert.equal(Panel.decimalToBaseUnits("0." + "0".repeat(18) + "1", 18).ok, false);

  // Strict refusal of scientific notation, negatives, signs, leading zeros, NaN, Infinity, garbage & overflow
  for (const bad of [
    "",
    "   ",
    "-1",
    "-0.5",
    "+5",
    "01",
    "00.5",
    "1e-5",
    "1E6",
    "NaN",
    "Infinity",
    "-Infinity",
    ".5",
    "5.",
    "1.2.3",
    "10abc",
    "10 000",
    "9".repeat(25),
    null,
    undefined,
    10,
  ]) {
    const r = Panel.decimalToBaseUnits(bad, 6);
    assert.equal(r.ok, false, `expected failure for ${String(bad)}`);
  }

  // Max base units cap check
  assert.equal(Panel.decimalToBaseUnits("2500.000001", 6, { maxBaseUnits: 2_500_000_000n }).ok, false);
  assert.equal(Panel.decimalToBaseUnits("2500", 6, { maxBaseUnits: 2_500_000_000n }).ok, true);
});

// ------------------------------------------------------------------ 2. DOM Rendering: Sides, Maker Banners, Freeze Chips, Filters, Solana Mainnet Lock

test("2. DOM rendering: Buy/Sell NOID tables, side tabs, Maker dry-run/live/halted/stale banners, USDT/USDC freeze chips, Copy invite & filter query", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const copied = [];
  const fetched = [];

  const mockSnapshot = {
    ok: true,
    view: {
      pair: { chain: "eth", network: "mainnet", asset: "USDC", symbol: "NOID/USDC" },
      mid_price_display: "0.05 USDC/NOID",
      spread_bps: 100,
      crossed: false,
      totals: { bid_noid_display: "100", ask_noid_display: "50", bid_noid_micro: "100000000", ask_noid_micro: "50000000" },
      warnings: [],
      sides: {
        bids: [
          {
            id: "a".repeat(64),
            d: "1".repeat(32),
            side: "buy-noid",
            chain: "eth",
            network: "mainnet",
            asset: "USDC",
            noid_display: "100",
            quote_display: "4.95",
            price_display: "0.0495",
            source: "maker",
            expires_in_s: 3660,
            invite: "no1dinv1:PUBLICTESTINVITE",
            note: "tight desk bid",
          },
        ],
        asks: [
          {
            id: "b".repeat(64),
            d: "2".repeat(32),
            side: "sell-noid",
            chain: "eth",
            network: "mainnet",
            asset: "USDT",
            noid_display: "50",
            quote_display: "2.525",
            price_display: "0.0505",
            source: "board",
            expires_in_secs: 185,
            invite: null,
            note: "sell ask",
          },
        ],
      },
    },
    maker: {
      mode: "dry-run",
      simulated: true,
      halted: false,
      stale: true,
      quotes: [{ quote_id: "q1" }, { quote_id: "q2" }],
      withdraw_quote_ids: ["q-old"],
      halt_reasons: [],
    },
  };

  const panel = Panel.createPanel({
    doc,
    root,
    token: "deadbeef12345678",
    clipboard: { writeText: async (s) => copied.push(s) },
    fetchFn: async (url, init) => {
      fetched.push({ url, init });
      return { ok: true, status: 200, json: async () => mockSnapshot };
    },
  });

  await panel.refresh();

  // Verify auth header & cache: "no-store"
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, "/api/orderbook/snapshot");
  assert.equal(fetched[0].init.cache, "no-store");
  assert.equal(fetched[0].init.headers["x-swap-token"], "deadbeef12345678");

  const fullText = squash(textOf(root));
  // Maker status banner badges & counts
  assert.match(fullText, /DRY-RUN/);
  assert.match(fullText, /SIMULATED/);
  assert.match(fullText, /STALE/);
  assert.match(fullText, /Active quotes: 2/);
  assert.match(fullText, /Withdrawn: 1/);

  // Side tabs show live counts
  const tabs = root.querySelectorAll(".ob-tab");
  assert.equal(tabs.length, 3);
  assert.match(squash(textOf(tabs[0])), /All 2/);
  assert.match(squash(textOf(tabs[1])), /Buy NOID 1/);
  assert.match(squash(textOf(tabs[2])), /Sell NOID 1/);

  // Both sides rendered with issuer freeze-key chips on USDC and USDT
  assert.match(fullText, /Issuer freeze key \(Circle\)/);
  assert.match(fullText, /Issuer freeze key \(Tether\)/);
  assert.match(fullText, /Maker/);
  assert.match(fullText, /Board/);
  assert.match(fullText, /1h 1m/);
  assert.match(fullText, /3m 5s/);

  // Copy invite button copies public invite code cleanly
  const copyBtn = root.all((n) => n.tag === "button" && squash(textOf(n)) === "Copy invite")[0];
  assert.ok(copyBtn, "Copy invite button rendered for order with invite");
  await copyBtn.click();
  assert.deepEqual(copied, ["no1dinv1:PUBLICTESTINVITE"]);

  // Switching side tabs filters visible side cards
  await tabs[1].click();
  assert.equal(root.querySelectorAll(".ob-side-card").length, 1);
  assert.equal(root.querySelectorAll(".ob-side-card")[0].dataset.side, "buy-noid");

  await root.querySelectorAll(".ob-tab")[2].click();
  assert.equal(root.querySelectorAll(".ob-side-card").length, 1);
  assert.equal(root.querySelectorAll(".ob-side-card")[0].dataset.side, "sell-noid");

  // Halted live maker banner renders LIVE, HALTED, and halt_reasons list in role="alert"
  panel.setSnapshot({
    ...mockSnapshot,
    maker: {
      mode: "live",
      simulated: false,
      halted: true,
      stale: false,
      quotes: [],
      withdraw_quote_ids: ["q1", "q2"],
      halt_reasons: ["Daily exposure cap reached", "Oracle spread wide"],
    },
  });
  const makerBanner = root.querySelector(".ob-maker");
  assert.equal(makerBanner.getAttribute("role"), "alert");
  const makerTxt = squash(textOf(makerBanner));
  assert.match(makerTxt, /LIVE/);
  assert.match(makerTxt, /HALTED/);
  assert.match(makerTxt, /Daily exposure cap reached/);
  assert.match(makerTxt, /Oracle spread wide/);
  assert.match(makerTxt, /Withdrawn: 2/);

  // Filter bar constructs exact query params
  const chainSel = root.querySelector("#ob-filter-chain");
  chainSel.value = "sol";
  await chainSel.fire("change");
  const netSel = root.querySelector("#ob-filter-network");
  netSel.value = "devnet";
  await netSel.fire("change");
  const assetSel = root.querySelector("#ob-filter-asset");
  assetSel.value = "SOL";
  await assetSel.fire("change");
  assert.equal(fetched[fetched.length - 1].url, "/api/orderbook/snapshot?chain=sol&network=devnet&asset=SOL");

  // Post Offer drawer: selecting sol/mainnet locks posting with clear alert
  await root.querySelector("#ob-post-toggle").click();
  const postChain = root.querySelector("#ob-post-chain");
  postChain.value = "sol";
  await postChain.fire("change");
  const postNet = root.querySelector("#ob-post-network");
  postNet.value = "mainnet";
  await postNet.fire("change");
  const lockAlert = root.querySelector("#ob-sol-mainnet-lock");
  assert.ok(lockAlert, "Solana Mainnet lock warning rendered");
  assert.match(squash(textOf(lockAlert)), /Solana Mainnet is locked until a program ID is pinned/i);
  assert.equal(root.querySelector("#ob-preview-btn").disabled, true);
});

// ------------------------------------------------------------------ 3. XSS & Bidi Override Sanitization

test("3. XSS & bidi text safety: untrusted note, halt_reason, and asset strings render strictly via textContent with zero injected HTML nodes", () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const xssPayload = '<img src=x onerror=alert(1)><script>window.pwned=1</script>\u202e\x07';
  const panel = Panel.createPanel({ doc, root });
  panel.setSnapshot({
    view: {
      sides: {
        bids: [
          {
            id: "c".repeat(64),
            d: "3".repeat(32),
            side: "buy-noid",
            chain: "eth",
            network: "mainnet",
            asset: "USDC",
            noid_display: "10",
            quote_display: "0.5",
            price_display: "0.05",
            source: "board",
            expires_in_s: 300,
            note: xssPayload,
          },
        ],
        asks: [],
      },
      warnings: [xssPayload],
    },
    maker: {
      mode: "live",
      simulated: false,
      halted: true,
      quotes: [],
      withdraw_quote_ids: [],
      halt_reasons: [xssPayload],
    },
  });

  // Zero injected <img> or <script> elements anywhere in the rendered DOM tree
  assert.equal(root.all((n) => n.tag === "img").length, 0);
  assert.equal(root.all((n) => n.tag === "script").length, 0);

  // Rendered as literal plain text with bidi (\u202e) and C0 control (\x07) stripped
  const rendered = textOf(root);
  assert.ok(rendered.includes("<img src=x onerror=alert(1)>"));
  assert.equal(rendered.includes("\u202e"), false);
  assert.equal(rendered.includes("\x07"), false);
});

// ------------------------------------------------------------------ 4. Live HTTP Round-Trip (Actions Mode, Read-Only 403, Static Serving in Terminal & Program Modes)

test("4. Live HTTP round-trip: static serving, actions mode snapshot -> preview -> confirm & post -> withdraw, read-only 403 & program mode pause 409", async () => {
  const published = [];
  const clock = { now: NOW };

  // 4a. Actions-enabled terminal server: full lifecycle + static assets
  await withActionsConsoleServer(
    {
      orderbookNow: () => clock.now,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async (ev) => {
        published.push(ev);
        return { accepted: 3, total: 3 };
      },
    },
    async ({ port, token, runDir }) => {
      // Static serving of /orderbook-panel.js and /orderbook.css
      const jsRes = await rawHttp(port, { path: "/orderbook-panel.js" });
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(jsRes.text, fs.readFileSync(path.join(APP, "orderbook-panel.js"), "utf8"));

      const cssRes = await rawHttp(port, { path: "/orderbook.css" });
      assert.equal(cssRes.status, 200);
      assert.equal(cssRes.headers["content-type"], "text/css; charset=utf-8");
      assert.equal(cssRes.text, fs.readFileSync(path.join(APP, "orderbook.css"), "utf8"));

      const doc = makeDoc();
      const root = doc.createElement("section");
      root.setAttribute("id", "ob-root");
      root.hidden = true;
      const origin = `http://127.0.0.1:${port}`;

      const panel = Panel.createPanel({
        doc,
        root,
        token,
        fetchFn: httpFetchAdapter(port, origin),
      });

      // Open -> GET /api/orderbook/snapshot (All filters) returns 200
      await panel.open();
      assert.equal(root.hidden, false);
      assert.equal(panel.state.error, null);

      // Fill Post Offer form (eth/sepolia/USDC -> triggers Circle freeze warning in preview!)
      panel.state.drawerOpen = true;
      panel.state.form.side = "buy-noid";
      panel.state.form.chain = "eth";
      panel.state.form.network = "sepolia";
      panel.state.form.asset = "USDC";
      panel.state.form.noid_amount = "10";
      panel.state.form.quote_amount = "0.5";
      panel.state.form.maker_noid = BOB_NOID;
      panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
      panel.state.form.note = "panel roundtrip";

      // Step 1: Preview -> POST /api/orderbook/preview
      const pvRes = await panel.previewOffer();
      assert.equal(pvRes.ok, true, pvRes.error);
      assert.equal(pvRes.preview.digest.length, 32);
      assert.equal(pvRes.preview.pow_bits, 4);
      const pvText = squash(textOf(root.querySelector("#ob-preview-box")));
      assert.match(pvText, /0\.5 USDC/);
      assert.match(pvText, /Circle/i);
      assert.match(pvText, /4 leading zero bits/);

      // Step 2: Confirm & Post -> POST /api/orderbook/post
      const postRes = await panel.confirmPost();
      assert.equal(postRes.ok, true, postRes.error);
      assert.equal(published.length, 1);
      assert.equal(panel.state.posted.length, 1);
      const orderId = panel.state.posted[0].order_id;
      assert.equal(orderId.length, 32);
      assert.equal(panel.state.posted[0].status, "open");

      // Session posted state & rendered DOM must NEVER contain the sidecar secret!
      const sidecar = ob.readOrderbookState(runDir);
      assert.ok(sidecar && sidecar.secret);
      assert.equal(JSON.stringify(panel.state).includes(sidecar.secret), false);
      assert.equal(textOf(root).includes(sidecar.secret), false);

      // Step 3: Withdraw -> POST /api/orderbook/status { order_id, status: "withdrawn" }
      clock.now = NOW + 60;
      const wdRes = await panel.withdrawOrder(orderId);
      assert.equal(wdRes.ok, true, wdRes.error);
      assert.equal(panel.state.posted[0].status, "withdrawn");
      assert.equal(published.length, 3); // open + closed + kind:5 deletion
      const sidecarAfter = ob.readOrderbookState(runDir);
      assert.equal(sidecarAfter.status, "closed");
      assert.equal(sidecarAfter.withdraw_requested, true);
    },
  );

  // 4b. Read-only terminal console: snapshot works (200), post/preview cleanly surfaces 403 alert
  await withReadOnlyConsoleServer(
    {
      orderbookNow: () => NOW,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
    },
    async ({ port, token }) => {
      const doc = makeDoc();
      const root = doc.createElement("section");
      root.setAttribute("id", "ob-root");
      const panel = Panel.createPanel({
        doc,
        root,
        token,
        fetchFn: httpFetchAdapter(port, `http://127.0.0.1:${port}`),
      });
      await panel.refresh();
      assert.equal(panel.state.error, null);

      panel.state.drawerOpen = true;
      panel.state.form.chain = "eth";
      panel.state.form.network = "sepolia";
      panel.state.form.asset = "ETH";
      panel.state.form.noid_amount = "10";
      panel.state.form.quote_amount = "0.001";
      panel.state.form.maker_noid = BOB_NOID;
      panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
      const roPrev = await panel.previewOffer();
      assert.equal(roPrev.ok, false);
      const alertNode = root.querySelector("#ob-form-error");
      assert.ok(alertNode && alertNode.getAttribute("role") === "alert");
      assert.match(squash(textOf(alertNode)), /actions mode is off/i);
    },
  );

  // 4c. Program mode: serves /orderbook-panel.js & /orderbook.css under CSP_SCHEME + surfaces 409 pause alert
  const env = makeEnv();
  env.program.updateStatus = () => ({
    state: "available",
    latest: "0.9.9",
    unsafeForNewSwaps: true,
    unsafeNote: "Emergency pause active",
  });
  try {
    const { srv, api } = await env.start({
      now: () => NOW * 1000,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async () => ({ accepted: 3, total: 3 }),
    });

    for (const [p, ct, file] of [
      ["/orderbook-panel.js", "text/javascript; charset=utf-8", "orderbook-panel.js"],
      ["/orderbook.css", "text/css; charset=utf-8", "orderbook.css"],
    ]) {
      const r = await programReq(srv, null, "GET", p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers["content-type"], ct, p);
      assert.equal(r.headers["content-security-policy"], CSP_SCHEME, p);
      assert.equal(r.text, fs.readFileSync(path.join(APP, file), "utf8"), p);
    }

    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const panel = Panel.createPanel({
      doc,
      root,
      token: srv.token,
      fetchFn: async (url, init = {}) => {
        const method = init.method || "GET";
        const body = init.body ? JSON.parse(init.body) : undefined;
        const r = await api(method, url, body);
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
      },
    });
    panel.state.drawerOpen = true;
    panel.state.form.chain = "eth";
    panel.state.form.network = "sepolia";
    panel.state.form.asset = "ETH";
    panel.state.form.noid_amount = "10";
    panel.state.form.quote_amount = "0.001";
    panel.state.form.maker_noid = BOB_NOID;
    panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
    const pv = await panel.previewOffer();
    assert.equal(pv.ok, true);
    const postPaused = await panel.confirmPost();
    assert.equal(postPaused.ok, false);
    const alertNode = root.querySelector("#ob-error");
    assert.ok(alertNode && alertNode.getAttribute("role") === "alert");
    assert.match(squash(textOf(alertNode)), /paused.*security notice/i);
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 5. Page Boot Toggle Wiring (index.html + operator.js + orderbook-panel.js)

test("5. Full page boot via index.html + operator.js wires #orderbook-toggle to show/hide #ob-root without extra boot fetches", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/orderbook/snapshot": () => ({
        status: 200,
        body: {
          ok: true,
          view: { sides: { bids: [], asks: [] }, warnings: [] },
        },
      }),
    }),
  });

  // On boot, #ob-root stays hidden and NO /api/orderbook/snapshot request was issued eagerly
  assert.equal(page.byId("ob-root").hidden, true);
  assert.equal(page.calls.some((c) => c.url.startsWith("/api/orderbook/")), false);
  assert.equal(typeof page.window.NoidOrderbookPanel, "object");

  // Clicking #orderbook-toggle opens #ob-root and fetches GET /api/orderbook/snapshot
  await page.byId("orderbook-toggle").click();
  await page.flush();
  assert.equal(page.byId("ob-root").hidden, false);
  assert.equal(page.byId("orderbook-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(page.calls.some((c) => c.url === "/api/orderbook/snapshot"), true);

  // Clicking #orderbook-toggle again hides #ob-root
  await page.byId("orderbook-toggle").click();
  assert.equal(page.byId("ob-root").hidden, true);
  assert.equal(page.byId("orderbook-toggle").getAttribute("aria-expanded"), "false");
});

// ------------------------------------------------------------------ 6. v0.3.0 ERC-20 Pin Alignment in orderbook.js

test("6. v0.3.0 ERC-20 pin alignment: CHAIN_SPECS.eth attaches PINNED_ERC20_CONTRACT and rejects maker_quote_addr collisions", () => {
  assert.equal(ob.CHAIN_SPECS.eth.networks.mainnet.pinnedErc20Contract, PINNED_ERC20_CONTRACT.production);
  assert.equal(ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract, PINNED_ERC20_CONTRACT.sepolia);

  assert.throws(
    () =>
      ob.previewOrder({
        side: "buy-noid",
        chain: "eth",
        network: "mainnet",
        asset: "USDC",
        noid_micro: "10000000",
        quote_units: "500000",
        maker_noid: BOB_NOID,
        maker_quote_addr: PINNED_ERC20_CONTRACT.production,
      }),
    (err) => err instanceof ob.OrderbookError && err.code === "ADDRESS_COLLISION",
  );

  assert.throws(
    () =>
      ob.previewOrder({
        side: "buy-noid",
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        noid_micro: "10000000",
        quote_units: "500000",
        maker_noid: BOB_NOID,
        maker_quote_addr: PINNED_ERC20_CONTRACT.sepolia,
      }),
    (err) => err instanceof ob.OrderbookError && err.code === "ADDRESS_COLLISION",
  );
});

// ------------------------------------------------------------------ 7. Static CSP & XSS Security Audit

test("7. Static security audit: zero unsafe HTML/eval sinks, zero inline styles, zero parseFloat, and zero hardcoded http(s) URLs", () => {
  const jsSrc = fs.readFileSync(path.join(APP, "orderbook-panel.js"), "utf8");
  const cssSrc = fs.readFileSync(path.join(APP, "orderbook.css"), "utf8");
  const htmlSrc = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  const opSrc = fs.readFileSync(path.join(APP, "operator.js"), "utf8");

  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const forbiddenSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/;
  const forbiddenStyle = /\.style\b|setAttribute\(\s*["']style["']|\bstyle\s*=\s*["']/;
  const forbiddenHttpUrl = /https?:\/\//i;

  for (const [name, src] of [
    ["orderbook-panel.js", jsSrc],
    ["operator.js", opSrc],
  ]) {
    const code = stripComments(src);
    assert.ok(!forbiddenSink.test(code), `${name} must have zero HTML/eval sinks`);
    assert.ok(!forbiddenStyle.test(code), `${name} must have zero .style mutations or inline style attributes`);
  }

  assert.ok(!/\bparseFloat\b/.test(stripComments(jsSrc)), "orderbook-panel.js must never use parseFloat");
  assert.ok(!forbiddenHttpUrl.test(jsSrc), "orderbook-panel.js must have zero hardcoded http(s) URLs");
  assert.ok(!forbiddenHttpUrl.test(cssSrc), "orderbook.css must have zero hardcoded http(s) URLs");
  assert.ok(!/\bstyle\s*=\s*["']/.test(htmlSrc), "index.html must have zero inline style= attributes");
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(htmlSrc), "index.html must have zero inline <script> tags");
  assert.ok(!forbiddenHttpUrl.test(htmlSrc), "index.html must have zero hardcoded http(s) URLs");
});

// ------------------------------------------------------------------ 8. Step 3B Audit [H-1 & H-2] Sepolia USDT & Zero-Relay Acceptance Handling

test("8. [H-1 & H-2] Panel supports eth/sepolia USDT and handles zero-relay acceptance honestly on Post & Withdraw (Retry withdraw + delete_line)", async () => {
  assert.deepEqual(Panel.NETWORK_ASSETS["eth:sepolia"], ["ETH", "USDT", "USDC"]);

  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const toasts = [];
  let postResponse;
  let statusResponse;

  const panel = Panel.createPanel({
    doc,
    root,
    token: "deadbeef12345678",
    toast: (m) => toasts.push(m),
    fetchFn: async (url) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { sides: { bids: [], asks: [] }, warnings: [] } }) };
      }
      if (url === "/api/orderbook/preview") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            preview: {
              side: "buy-noid",
              chain: "eth",
              network: "sepolia",
              asset: "USDT",
              noid_micro: "10000000",
              quote_units: "1000000",
              noid_amount: "10",
              quote_amount: "1",
              price_per_noid: "0.1",
              digest: "a".repeat(32),
              pow_bits: 18,
              warnings: ["Tether controls USDT."],
            },
          }),
        };
      }
      if (url === "/api/orderbook/post") return { ok: true, status: 200, json: async () => postResponse };
      if (url === "/api/orderbook/status") return { ok: true, status: 200, json: async () => statusResponse };
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  panel.state.drawerOpen = true;
  panel.state.form.chain = "eth";
  panel.state.form.network = "sepolia";
  panel.state.form.asset = "USDT";
  panel.state.form.noid_amount = "10";
  panel.state.form.quote_amount = "1";
  panel.state.form.maker_noid = BOB_NOID;
  panel.state.form.maker_quote_addr = ETH_BOB_CHECK;

  // Preview on eth/sepolia USDT succeeds cleanly
  const pv = await panel.previewOffer();
  assert.equal(pv.ok, true, pv.error);

  // Zero-relay acceptance on Post -> role="alert", status "post-pending", ZERO toast, ZERO green success banner!
  const orderId = "d".repeat(32);
  const pubHex = "f".repeat(64);
  postResponse = {
    ok: true,
    posted: { d: orderId, pub: pubHex, status: "open", accepted: 0, total: 3, pending: true, error: "No relay accepted the order." },
  };
  const postZero = await panel.confirmPost();
  assert.equal(postZero.ok, false);
  assert.equal(postZero.pending, true);
  assert.equal(toasts.length, 0);
  assert.equal(panel.state.statusMsg, null);
  assert.equal(panel.state.posted[0].status, "post-pending");
  assert.equal(panel.state.posted[0].pub, pubHex);
  const errBanner = root.querySelector("#ob-error");
  assert.ok(errBanner && errBanner.getAttribute("role") === "alert");
  assert.match(squash(textOf(errBanner)), /No relay accepted the order/);

  // Zero-relay acceptance on Withdraw -> status "withdraw-pending", button stays ENABLED as "Retry withdraw", ZERO toast!
  statusResponse = {
    ok: true,
    posted: { d: orderId, pub: pubHex, status: "closed", published_status: "open", accepted: 0, total: 3, pending: true, error: "Relays timed out on withdrawal." },
  };
  const wdZero = await panel.withdrawOrder(orderId);
  assert.equal(wdZero.ok, false);
  assert.equal(wdZero.pending, true);
  assert.equal(toasts.length, 0);
  assert.equal(panel.state.statusMsg, null);
  assert.equal(panel.state.posted[0].status, "withdraw-pending");
  const retryBtn = root.querySelector("#ob-posted").all((n) => n.tag === "button")[0];
  assert.equal(retryBtn.disabled, false);
  assert.equal(squash(textOf(retryBtn)), "Retry withdraw");
  assert.match(squash(textOf(root.querySelector("#ob-error"))), /Relays timed out on withdrawal/);

  // Retry Withdraw succeeds (accepted: 2/3) with delete_error -> shows relay counts AND delete_line notice!
  statusResponse = {
    ok: true,
    posted: {
      d: orderId,
      pub: pubHex,
      status: "closed",
      published_status: "closed",
      accepted: 2,
      total: 3,
      pending: false,
      delete_error: "No relay accepted the deletion.",
      delete_line: "The request to delete the order was not accepted by any relay. The order is still marked withdrawn.",
    },
  };
  const wdOk = await panel.withdrawOrder(orderId);
  assert.equal(wdOk.ok, true);
  assert.equal(panel.state.posted[0].status, "withdrawn");
  assert.equal(toasts.length, 1);
  assert.match(squash(textOf(root.querySelector("#ob-status"))), /2\/3 relays/);
  assert.match(squash(textOf(root.querySelector("#ob-notice"))), /still marked withdrawn/);
});

// ------------------------------------------------------------------ 9. Step 3B Audit [M-2 & L-2] Pubkey Ownership Binding & active_order Re-Hydration

test("9. [M-2 & L-2] isSessionOwned binds to pubkey (defeating d-tag spoofing) and snapshot active_order re-hydrates Withdraw controls", () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const myD = "e".repeat(32);
  const myPub = "1".repeat(64);
  const attackerPub = "9".repeat(64);

  const panel = Panel.createPanel({ doc, root });
  // Simulate fresh page load receiving active_order + two rows sharing the same `d` (one genuine, one spoofed pubkey!)
  panel.setSnapshot({
    ok: true,
    active_order: {
      d: myD,
      pub: myPub,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "1000000",
      status: "open",
      published_status: "open",
      pending: false,
      expired: false,
    },
    view: {
      sides: {
        bids: [
          {
            id: "a".repeat(64),
            d: myD,
            pubkey: myPub,
            side: "buy-noid",
            chain: "eth",
            network: "sepolia",
            asset: "USDT",
            noid_display: "10",
            quote_display: "1",
            price_display: "0.1",
            expires_in_s: 600,
          },
          {
            id: "b".repeat(64),
            d: myD,
            pubkey: attackerPub,
            side: "buy-noid",
            chain: "eth",
            network: "sepolia",
            asset: "USDT",
            noid_display: "10",
            quote_display: "1",
            price_display: "0.1",
            expires_in_s: 600,
          },
        ],
        asks: [],
      },
      warnings: [],
    },
  });

  // active_order re-hydrated into state.posted with formatted BigInt displays & pubkey
  assert.equal(panel.state.posted.length, 1);
  assert.equal(panel.state.posted[0].order_id, myD);
  assert.equal(panel.state.posted[0].pub, myPub);
  assert.equal(panel.state.posted[0].noid_display, "10");
  assert.equal(panel.state.posted[0].quote_display, "1");

  // Row 0 (matching pubkey) has a Withdraw button; Row 1 (spoofed attacker pubkey with same d) does NOT!
  const rows = root.querySelector("tbody").all((n) => n.tag === "tr");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].all((n) => n.tag === "button" && squash(textOf(n)) === "Withdraw").length, 1);
  assert.equal(rows[1].all((n) => n.tag === "button" && squash(textOf(n)) === "Withdraw").length, 0);
});

// ------------------------------------------------------------------ 10. Step 3B Audit [L-3 & I-2] refreshSeq Race Guard, Close Render Guard, Immediate Preview Clear & safeText Unicode

test("10. [L-3 & I-2] refreshSeq drops stale responses, close() blocks late render(), input removes preview box immediately & safeText strips Cf/061c/00ad", async () => {
  // [I-2] safeText strips \u061c, \u00ad, \p{Cf} and slices cleanly by codepoints (never splits surrogate pairs!)
  assert.equal(Panel.safeText("a\u061cb\u00adc\u2066d\u202ee"), "abcde");
  const emojis = "😀😃😄😁😆";
  assert.equal(Panel.safeText(emojis, 3), "😀😃😄");

  // [L-3] refreshSeq race guard + close() render guard
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const resolvers = [];

  const panel = Panel.createPanel({
    doc,
    root,
    fetchFn: (url) =>
      new Promise((resolve) => {
        resolvers.push({ url, resolve });
      }),
  });

  const p1 = panel.refresh();
  const p2 = panel.refresh();
  assert.equal(resolvers.length, 2);

  // Resolve newer p2 FIRST with "newer-note", then stale p1 with "stale-note" -> stale p1 MUST be dropped!
  resolvers[1].resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      view: {
        sides: {
          bids: [{ id: "2".repeat(64), d: "2".repeat(32), side: "buy-noid", chain: "eth", network: "sepolia", asset: "ETH", noid_display: "20", quote_display: "0.002", price_display: "0.0001", expires_in_s: 300, note: "newer-note" }],
          asks: [],
        },
        warnings: [],
      },
    }),
  });
  await p2;
  assert.match(textOf(root), /newer-note/);

  resolvers[0].resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      view: {
        sides: {
          bids: [{ id: "1".repeat(64), d: "1".repeat(32), side: "buy-noid", chain: "eth", network: "sepolia", asset: "ETH", noid_display: "10", quote_display: "0.001", price_display: "0.0001", expires_in_s: 300, note: "stale-note" }],
          asks: [],
        },
        warnings: [],
      },
    }),
  });
  await p1;
  assert.match(textOf(root), /newer-note/);
  assert.doesNotMatch(textOf(root), /stale-note/);

  // Close panel while a 3rd refresh is in-flight -> resolving p3 must NOT rebuild DOM inside hidden #ob-root!
  const p3 = panel.refresh();
  panel.close();
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
  resolvers[2].resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, view: { sides: { bids: [], asks: [] }, warnings: [] } }),
  });
  await p3;
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);

  // Immediate preview removal on input edit without replacing the input element (preserves focus!)
  panel.state.open = true;
  root.hidden = false;
  panel.state.drawerOpen = true;
  panel.state.preview = {
    data: {
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "10000000",
      quote_units: "1000000000000000",
      noid_amount: "10",
      quote_amount: "0.001",
      price_per_noid: "0.0001",
      digest: "c".repeat(32),
      pow_bits: 18,
      warnings: [],
    },
    requestOrder: {},
  };
  panel.render();
  assert.ok(root.querySelector("#ob-preview-box"), "preview box rendered");
  const noidInput = root.querySelector("#ob-post-noid");
  noidInput.value = "12";
  await noidInput.fire("input");
  assert.equal(panel.state.preview, null);
  assert.equal(root.querySelector("#ob-preview-box"), null, "preview box removed immediately on input edit");
  assert.equal(root.querySelector("#ob-post-noid"), noidInput, "input element identity preserved (keeps focus)");
});
