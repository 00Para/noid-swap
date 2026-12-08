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
const { ALICE_NOID, BOB_NOID, BOB_ETH, noidAddress } = require("./steps-fixtures/settings");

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
  assert.match(squash(textOf(tabs[1])), /Sell NOID 1/);
  assert.match(squash(textOf(tabs[2])), /Buy NOID 1/);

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

  // Post Offer drawer: sol/mainnet is open in 0.4.0 (its program is pinned): no lock alert, no "(disabled)" label, and no USDT on Solana
  await root.querySelector("#ob-post-toggle").click();
  const postChain = root.querySelector("#ob-post-chain");
  postChain.value = "sol";
  await postChain.fire("change");
  const postNet = root.querySelector("#ob-post-network");
  postNet.value = "mainnet";
  await postNet.fire("change");
  assert.equal(root.querySelector("#ob-sol-mainnet-lock"), null, "no Solana Mainnet lock warning once the program is pinned");
  assert.doesNotMatch(squash(textOf(root.querySelector("#ob-post-network"))), /disabled/i);
  assert.doesNotMatch(squash(textOf(root.querySelector("#ob-post-asset"))), /USDT/);
  assert.match(squash(textOf(root.querySelector("#ob-post-asset"))), /USDC/);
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
          view: {
            pair: { chain: "eth", network: "mainnet", asset: "USDC", symbol: "NOID/USDC" },
            sides: {
              bids: [{ id: "a".repeat(64), d: "1".repeat(32), side: "buy-noid", chain: "eth", network: "mainnet", asset: "USDC", noid_display: "100", quote_display: "4.95", price_display: "0.0495", source: "board", expires_in_s: 3660, invite: null, note: "" }],
              asks: [],
            },
            warnings: [],
          },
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
  // the page hands its coin marks to the panel: NOID and USDC each get one on the order
  const coins = page.byId("ob-root").all((n) => n.tag === "svg" && /\bcoin\b/.test(n.className)).map((n) => n.className.split(/\s+/).find((c) => ["noid", "usdc", "eth", "usdt", "sol"].includes(c)));
  assert.ok(coins.includes("noid") && coins.includes("usdc"), `coin marks on the order (got ${coins.join(", ")})`);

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

// ------------------------------------------------------------------ 11. Step 4B: Bitcoin (Signet + Fail-Closed Mainnet) DOM, BigInt 8-Dec, CSP & NoidBtcPanel Handoff

const BTC_PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const BTC_PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const BTC_SIGNET_ADDR = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const BTC_MAINNET_ADDR = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

// v0.4.0 hides Bitcoin (release-scope.js). The Bitcoin Orderbook code stays and stays tested: these tests flip only the display flag, the way v0.5.0 will.
function btcUiOn() {
  const prev = globalThis.NoidRelease;
  globalThis.NoidRelease = Object.freeze({ BTC_UI_ENABLED: true });
  return () => {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  };
}

test("11. [Step 4B] Bitcoin (BTC Signet + fail-closed BTC Mainnet): 8-dec BigInt math, filter & drawer locks, satoshi DOM rendering & NoidBtcPanel handoff", async (t) => {
  t.after(btcUiOn());
  // Exact 8-decimal satoshi BigInt precision (zero float math) + v0.6.0 Bitcoin Mainnet enabled
  assert.equal(Panel.ASSET_DECIMALS.BTC, 8);
  assert.equal(Panel.BTC_MAINNET_ENABLED, true);
  assert.deepEqual(Panel.CHAIN_NETWORKS.btc, ["mainnet", "signet", "regtest"]);
  assert.deepEqual(Panel.NETWORK_ASSETS["btc:signet"], ["BTC"]);
  assert.deepEqual(Panel.NETWORK_ASSETS["btc:regtest"], ["BTC"]);
  assert.deepEqual(Panel.NETWORK_ASSETS["btc:mainnet"], ["BTC"]);

  assert.deepEqual(Panel.decimalToBaseUnits("0.00000001", 8), { ok: true, value: 1n, units: "1" });
  assert.deepEqual(Panel.decimalToBaseUnits("0.00005", 8), { ok: true, value: 5_000n, units: "5000" });
  assert.deepEqual(Panel.decimalToBaseUnits("0.001", 8), { ok: true, value: 100_000n, units: "100000" });
  assert.deepEqual(Panel.decimalToBaseUnits("0.12345678", 8), { ok: true, value: 12_345_678n, units: "12345678" });
  assert.equal(Panel.decimalToBaseUnits("0.000000001", 8).ok, false, "must reject 9th fractional digit for BTC");
  assert.equal(Panel.formatBaseUnits("1", 8), "0.00000001");
  assert.equal(Panel.formatBaseUnits(100_000n, 8), "0.001");
  assert.equal(Panel.formatBaseUnits("12345678", 8), "0.12345678");

  // Pure buildBtcHandoffPayload: valid signet buy-noid (taker=Alice) AND sell-noid (taker=Bob) succeed without role inversion!
  const handoffOk = Panel.buildBtcHandoffPayload({
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: BOB_NOID,
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_SIGNET_ADDR,
  });
  assert.ok(handoffOk);
  assert.equal(handoffOk.profile, "btc-signet");
  assert.equal(handoffOk.side, "buy-noid");
  assert.equal(handoffOk.taker_role, "alice");
  assert.equal(handoffOk.fields.taker_role, "alice");
  assert.equal(handoffOk.noid_amount, "10");
  assert.equal(handoffOk.btc_amount, "0.001");
  assert.equal(handoffOk.bob_pubkey, BTC_PUB_G);
  assert.equal(handoffOk.alice_pubkey, undefined);
  assert.equal(handoffOk.btc_pubkey, BTC_PUB_G);
  assert.equal(handoffOk.btc_address, BTC_SIGNET_ADDR);
  assert.equal(handoffOk.fields.profile, "btc-signet");
  assert.equal(handoffOk.fields.bob_btc_pubkey, BTC_PUB_G);
  assert.equal(handoffOk.fields.bob_noid, BOB_NOID);
  assert.equal(handoffOk.fields.alice_btc_pubkey, undefined);
  assert.equal(handoffOk.fields.alice_noid, undefined);
  assert.equal(handoffOk.fields.btc_sats, "100000");

  // HIGH-1: sell-noid (Maker = Alice selling NOID, Taker = Bob buying NOID) maps maker into alice_* ONLY (never bob_*!)
  const handoffSell = Panel.buildBtcHandoffPayload({
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: ALICE_NOID,
    btc_pubkey: BTC_PUB_2G,
    btc_address: BTC_SIGNET_ADDR,
  });
  assert.ok(handoffSell);
  assert.equal(handoffSell.side, "sell-noid");
  assert.equal(handoffSell.taker_role, "bob");
  assert.equal(handoffSell.fields.taker_role, "bob");
  assert.equal(handoffSell.alice_pubkey, BTC_PUB_2G);
  assert.equal(handoffSell.btc_pubkey, BTC_PUB_2G);
  assert.equal(handoffSell.bob_pubkey, undefined);
  assert.equal(handoffSell.fields.alice_noid, ALICE_NOID);
  assert.equal(handoffSell.fields.alice_btc_pubkey, BTC_PUB_2G);
  assert.equal(handoffSell.fields.bob_noid, undefined);
  assert.equal(handoffSell.fields.bob_btc_pubkey, undefined);

  // HIGH-1 & LOW-3: invalid/missing side, zero amounts, or malformed base units return null fail-closed!
  for (const badOrder of [
    { side: "invalid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000", quote_units: "100000" },
    { chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000", quote_units: "100000" },
    { side: "buy-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "0", quote_units: "100000" },
    { side: "buy-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000", quote_units: "0" },
    { side: "sell-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "-5", quote_units: "100000" },
    { side: "sell-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "0100", quote_units: "100000" },
    { side: "sell-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000", quote_units: "1.5" },
    { side: "buy-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000", quote_units: "abc" },
    { side: "buy-noid", chain: "btc", network: "signet", asset: "BTC", noid_micro: "10000000" },
    { side: "buy-noid", chain: "btc", network: "signet", asset: "BTC", quote_units: "100000" },
  ]) {
    assert.equal(Panel.buildBtcHandoffPayload(badOrder), null, `expected null for ${JSON.stringify(badOrder)}`);
  }

  // Mainnet handoff succeeds in v0.6.0, maps to btc-mainnet, and validates bc1... address!
  const mainHandoff = Panel.buildBtcHandoffPayload({
    side: "buy-noid",
    chain: "btc",
    network: "mainnet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_MAINNET_ADDR,
  });
  assert.ok(mainHandoff);
  assert.equal(mainHandoff.profile, "btc-mainnet");
  assert.equal(mainHandoff.network, "mainnet");
  assert.equal(mainHandoff.btc_address, BTC_MAINNET_ADDR);
  assert.equal(mainHandoff.fields.btc_address, BTC_MAINNET_ADDR);
  // Smuggled tb1... address on mainnet is stripped from handoff payload
  const strippedTb1OnMain = Panel.buildBtcHandoffPayload({
    side: "buy-noid",
    chain: "btc",
    network: "mainnet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_SIGNET_ADDR,
  });
  assert.equal(strippedTb1OnMain.btc_address, undefined);
  // Smuggled bc1... address on signet is stripped from handoff payload
  const strippedBc1 = Panel.buildBtcHandoffPayload({
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_MAINNET_ADDR,
  });
  assert.equal(strippedBc1.btc_address, undefined);
  assert.equal(strippedBc1.fields.btc_address, undefined);

  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const fetched = [];
  const handoffs = [];
  const btcPanelStub = {
    openWithInvite: async (payload) => {
      handoffs.push(payload);
    },
  };

  const btcSnapshot = {
    ok: true,
    view: {
      pair: { chain: "btc", network: "signet", asset: "BTC", asset_decimals: 8, symbol: "NOID/BTC" },
      totals: { bid_noid_display: "10", ask_noid_display: "0", bid_noid_micro: "10000000", ask_noid_micro: "0" },
      warnings: [],
      sides: {
        bids: [
          {
            id: "a".repeat(64),
            d: "1".repeat(32),
            side: "buy-noid",
            chain: "btc",
            network: "signet",
            asset: "BTC",
            noid_micro: "10000000",
            quote_units: "100000",
            noid_display: "10",
            quote_display: "0.001",
            price_display: "0.0001",
            maker_noid: BOB_NOID,
            maker_quote_addr: BTC_PUB_G,
            btc_pubkey: BTC_PUB_G,
            btc_address: BTC_SIGNET_ADDR,
            source: "board",
            expires_in_s: 600,
            note: "signet btc desk",
          },
          // Mainnet board order renders alongside Signet order when TEST_NETWORKS_HIDDEN is off
          {
            id: "f".repeat(64),
            d: "9".repeat(32),
            side: "buy-noid",
            chain: "btc",
            network: "mainnet",
            asset: "BTC",
            noid_micro: "10000000",
            quote_units: "100000",
            noid_display: "10",
            quote_display: "0.001",
            price_display: "0.0001",
            maker_noid: BOB_NOID,
            maker_quote_addr: BTC_PUB_G,
            btc_pubkey: BTC_PUB_G,
            btc_address: BTC_MAINNET_ADDR,
            source: "board",
            expires_in_s: 600,
            note: "mainnet btc desk",
          },
        ],
        asks: [],
      },
    },
    maker: {
      mode: "dry-run",
      simulated: true,
      halted: false,
      stale: false,
      quotes: [
        {
          quote_id: "q-maker-btc-sell-0",
          side: "sell-noid",
          chain: "btc",
          network: "signet",
          asset: "BTC",
          noid_micro: "10000000",
          quote_units: "10071",
          noid_display: "10",
          quote_display: "0.00010071",
          price_display: "0.00001007",
          btc_pubkey: BTC_PUB_G,
          btc_address: BTC_SIGNET_ADDR,
        },
        {
          quote_id: "q-maker-btc-mainnet-0",
          side: "sell-noid",
          chain: "btc",
          network: "mainnet",
          asset: "BTC",
          noid_micro: "10000000",
          quote_units: "50000",
          noid_display: "10",
          quote_display: "0.0005",
          btc_pubkey: BTC_PUB_G,
          btc_address: BTC_MAINNET_ADDR,
        },
      ],
      withdraw_quote_ids: [],
      halt_reasons: [],
    },
  };

  const panel = Panel.createPanel({
    doc,
    root,
    token: "deadbeef12345678",
    btcPanel: btcPanelStub,
    fetchFn: async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, json: async () => btcSnapshot };
    },
  });

  await panel.refresh();

  // Verify both Signet and Mainnet BTC board & maker quotes render in v0.6.0!
  const renderedText = squash(textOf(root));
  assert.match(renderedText, /mainnet btc desk/);
  assert.match(renderedText, /Active quotes: 2/);
  assert.match(renderedText, /Bitcoin \/ signet \/ BTC/);
  assert.match(renderedText, /0\.001 BTC/);
  assert.match(renderedText, /\(100000 sats\)/);
  assert.match(renderedText, /0\.00010071 BTC/);
  assert.match(renderedText, /\(10071 sats\)/);
  assert.ok(root.querySelectorAll(".ob-badge.asset-btc").length >= 2, "BTC chain pill rendered");

  // Click Start swap on Signet & Mainnet BTC rows -> hands off cleanly with exact two-sided roles!
  const takeButtons = root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-btc");
  assert.equal(takeButtons.length, 4, "expected Start swap button on both board BTC rows and both maker BTC rows");
  await takeButtons[0].click(); // maker signet sell-noid row -> taker_role: "bob", maker in alice_*!
  await takeButtons[1].click(); // maker mainnet sell-noid row -> profile: "btc-mainnet"
  await takeButtons[2].click(); // board signet buy-noid row -> taker_role: "alice", maker in bob_*!
  assert.equal(handoffs.length, 3);
  assert.equal(handoffs[0].profile, "btc-signet");
  assert.equal(handoffs[0].side, "sell-noid");
  assert.equal(handoffs[0].taker_role, "bob");
  assert.equal(handoffs[0].btc_amount, "0.00010071");
  assert.equal(handoffs[0].fields.btc_sats, "10071");
  assert.equal(handoffs[0].fields.alice_btc_pubkey, BTC_PUB_G);
  assert.equal(handoffs[0].fields.bob_btc_pubkey, undefined);
  assert.equal(handoffs[0].bob_pubkey, undefined);
  assert.equal(handoffs[1].profile, "btc-mainnet");
  assert.equal(handoffs[1].btc_address, BTC_MAINNET_ADDR);
  assert.equal(handoffs[2].profile, "btc-signet");
  assert.equal(handoffs[2].side, "buy-noid");
  assert.equal(handoffs[2].taker_role, "alice");
  assert.equal(handoffs[2].btc_amount, "0.001");
  assert.equal(handoffs[2].fields.bob_noid, BOB_NOID);
  assert.equal(handoffs[2].fields.bob_btc_pubkey, BTC_PUB_G);
  assert.equal(handoffs[2].fields.alice_btc_pubkey, undefined);

  // MEDIUM-3: Maker banner MUST hide fullQuotes and render ZERO Start swap buttons when halted OR stale!
  for (const flags of [
    { halted: true, stale: false },
    { halted: false, stale: true },
    { halted: true, stale: true },
  ]) {
    panel.setSnapshot({
      ...btcSnapshot,
      view: { ...btcSnapshot.view, sides: { bids: [], asks: [] } },
      maker: {
        ...btcSnapshot.maker,
        ...flags,
        halt_reasons: flags.halted ? ["Daily cap reached"] : [],
      },
    });
    assert.equal(
      root.querySelector(".ob-maker-quotes"),
      null,
      `maker quote table must be hidden when ${JSON.stringify(flags)}`,
    );
    assert.equal(
      root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-btc").length,
      0,
      `zero Start swap buttons when maker is ${JSON.stringify(flags)}`,
    );
  }
  // Restore healthy snapshot for subsequent filter/drawer checks
  panel.setSnapshot(btcSnapshot);

  // Filter bar: selecting Bitcoin exposes enabled BTC (Mainnet) + BTC (Signet) + BTC-only asset!
  const chainSel = root.querySelector("#ob-filter-chain");
  chainSel.value = "btc";
  await chainSel.fire("change");
  const netOpts = root.querySelector("#ob-filter-network").children;
  const signetOpt = netOpts.find((o) => o.value === "signet");
  const mainOpt = netOpts.find((o) => o.value === "mainnet");
  assert.ok(signetOpt && signetOpt.disabled === false);
  assert.match(squash(textOf(signetOpt)), /BTC \(Signet\)/);
  assert.ok(mainOpt && mainOpt.disabled === false, "BTC (Mainnet) option is enabled in v0.6.0");
  assert.equal(squash(textOf(mainOpt)), "BTC (Mainnet)");

  const assetOpts = root.querySelector("#ob-filter-asset").children.map((o) => o.value);
  assert.deepEqual(assetOpts, ["", "BTC"]);

  root.querySelector("#ob-filter-network").value = "signet";
  await root.querySelector("#ob-filter-network").fire("change");
  root.querySelector("#ob-filter-asset").value = "BTC";
  await root.querySelector("#ob-filter-asset").fire("change");
  assert.equal(fetched[fetched.length - 1], "/api/orderbook/snapshot?chain=btc&network=signet&asset=BTC");

  // Post Offer drawer: selecting Bitcoin defaults to mainnet/BTC with preview enabled!
  await root.querySelector("#ob-post-toggle").click();
  const postChain = root.querySelector("#ob-post-chain");
  postChain.value = "btc";
  await postChain.fire("change");
  assert.equal(panel.state.form.network, "mainnet");
  assert.equal(panel.state.form.asset, "BTC");
  assert.equal(root.querySelector("#ob-btc-mainnet-lock"), null);
  assert.equal(root.querySelector("#ob-preview-btn").disabled, false);

  // Zero secret input names in rendered BTC Post Offer drawer!
  const forbiddenSecretName = /(?:secret|seed|wif|privkey|private|passphrase|mnemonic)/i;
  for (const inp of root.all((n) => n.tag === "input" || n.tag === "textarea" || n.tag === "select")) {
    const id = inp.getAttribute("id") || "";
    const name = inp.getAttribute("name") || "";
    assert.equal(forbiddenSecretName.test(id), false, `secret-like input id: ${id}`);
    assert.equal(forbiddenSecretName.test(name), false, `secret-like input name: ${name}`);
  }

  // Switching drawer network to signet also works cleanly
  const postNet = root.querySelector("#ob-post-network");
  postNet.value = "signet";
  await postNet.fire("change");
  assert.equal(root.querySelector("#ob-btc-mainnet-lock"), null);
  assert.equal(root.querySelector("#ob-preview-btn").disabled, false);
});

test("11b. [v0.6.0 release scope & BTC_UI_ENABLED=false fail-closed regression] v0.6.0 shows all 8 chains including Bitcoin; explicit BTC_UI_ENABLED=false hides Bitcoin completely and resets stale btc filter", async () => {
  const prev = globalThis.NoidRelease;
  const realScope = require("../release-scope");
  try {
    // 1. Default v0.6.0 release-scope.js exposes all 8 chains including Bitcoin
    assert.equal(realScope.BTC_UI_ENABLED, true);
    assert.equal(realScope.BTC_START_ON_MAINNET, true);
    globalThis.NoidRelease = realScope;
    {
      const docLive = makeDoc();
      const rootLive = docLive.createElement("section");
      rootLive.setAttribute("id", "ob-root");
      const pLive = Panel.createPanel({
        doc: docLive,
        root: rootLive,
        token: "deadbeef12345678",
        fetchFn: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, view: { pair: null, totals: {}, warnings: [], sides: { bids: [], asks: [] } } }),
        }),
      });
      await pLive.refresh();
      assert.deepEqual(
        rootLive.querySelector("#ob-filter-chain").children.map((o) => o.value),
        ["", "eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol", "btc"],
      );
      assert.equal(rootLive.querySelector("#ob-filter-asset").children.map((o) => o.value).includes("BTC"), true);
    }

    // 2. Explicit fail-closed regression: BTC_UI_ENABLED: false hides Bitcoin completely
    globalThis.NoidRelease = Object.freeze({ ...realScope, BTC_UI_ENABLED: false });
    assert.equal(globalThis.NoidRelease.BTC_UI_ENABLED, false);
    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const btcRow = (id) => ({
      id: id.repeat(64),
      d: id.repeat(32),
      side: "buy-noid",
      chain: "btc",
      network: "signet",
      asset: "BTC",
      noid_micro: "10000000",
      quote_units: "100000",
      noid_display: "10",
      quote_display: "0.001",
      price_display: "0.0001",
      maker_noid: BOB_NOID,
      maker_quote_addr: BTC_PUB_G,
      btc_pubkey: BTC_PUB_G,
      btc_address: BTC_SIGNET_ADDR,
      source: "board",
      expires_in_s: 600,
      note: "SHOULD_BE_HIDDEN_BTC_DESK",
    });
    const snapshot = {
      ok: true,
      view: {
        pair: null,
        totals: { bid_noid_display: "0", ask_noid_display: "0", bid_noid_micro: "0", ask_noid_micro: "0" },
        warnings: [],
        sides: { bids: [btcRow("a")], asks: [] },
      },
      maker: {
        mode: "dry-run",
        simulated: true,
        halted: false,
        stale: false,
        quotes: [
          {
            quote_id: "q-hidden-btc",
            side: "sell-noid",
            chain: "btc",
            network: "signet",
            asset: "BTC",
            noid_micro: "10000000",
            quote_units: "10071",
            noid_display: "10",
            quote_display: "0.00010071",
            price_display: "0.00001007",
            btc_pubkey: BTC_PUB_G,
            btc_address: BTC_SIGNET_ADDR,
          },
        ],
        withdraw_quote_ids: [],
        halt_reasons: [],
      },
    };
    const handoffs = [];
    const panel = Panel.createPanel({
      doc,
      root,
      token: "deadbeef12345678",
      btcPanel: { openWithInvite: async (p) => handoffs.push(p) },
      fetchFn: async () => ({ ok: true, status: 200, json: async () => snapshot }),
    });
    await panel.refresh();

    const text = squash(textOf(root));
    assert.doesNotMatch(text, /SHOULD_BE_HIDDEN_BTC_DESK/);
    assert.doesNotMatch(text, /Bitcoin|sats|0\.00010071/);
    assert.match(text, /Active quotes: 0/);
    assert.equal(root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-btc").length, 0);
    assert.equal(root.querySelectorAll(".ob-badge.asset-btc").length, 0);
    assert.equal(handoffs.length, 0);

    // filter bar: v0.5.0 release scope enables Multi-EVM L2/sidechains (EVM_L2_UI_ENABLED: true) while hiding Bitcoin (BTC_UI_ENABLED: false)
    assert.equal(globalThis.NoidRelease.EVM_L2_UI_ENABLED, true);
    assert.deepEqual(root.querySelector("#ob-filter-chain").children.map((o) => o.value), ["", "eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol"]);
    assert.equal(root.querySelector("#ob-filter-network"), null, "the release shows mainnet only, so there is no Network filter");
    assert.equal(root.querySelector("#ob-filter-asset").children.map((o) => o.value).includes("BTC"), false);

    // Post Offer drawer: Multi-EVM + Solana, no Bitcoin
    await root.querySelector("#ob-post-toggle").click();
    assert.deepEqual(root.querySelector("#ob-post-chain").children.map((o) => o.value), ["eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol"]);

    // a stale Bitcoin filter / form chain can never survive a render
    panel.state.filters.chain = "btc";
    panel.state.form.chain = "btc";
    panel.render();
    assert.equal(panel.state.filters.chain, "");
    assert.equal(panel.state.form.chain, "eth");
    assert.deepEqual(root.querySelector("#ob-filter-chain").children.map((o) => o.value), ["", "eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol"]);
  } finally {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  }
});

test("11c. [v0.4.0 release scope] the test networks are hidden from the Orderbook: Sepolia and devnet offers are not shown, there is no Network filter or Network choice in the post form, and an offer is made on mainnet", async () => {
  const prev = globalThis.NoidRelease;
  globalThis.NoidRelease = require("../release-scope");
  try {
    assert.equal(globalThis.NoidRelease.TEST_NETWORKS_HIDDEN, true);
    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const row = (id, network, note) => ({
      id: id.repeat(64), d: id.repeat(32), side: "buy-noid", chain: "eth", network, asset: "ETH",
      noid_micro: "10000000", quote_units: "1000000000000000", noid_display: "10", quote_display: "0.001", price_display: "0.0001",
      maker_noid: BOB_NOID, maker_quote_addr: "0x" + "ab".repeat(20), source: "board", expires_in_s: 600, note,
    });
    const snapshot = {
      ok: true,
      view: { pair: null, totals: { bid_noid_display: "0", ask_noid_display: "0", bid_noid_micro: "0", ask_noid_micro: "0" }, warnings: [], sides: { bids: [row("a", "mainnet", "SHOWN_MAINNET_NOTE"), row("b", "sepolia", "HIDDEN_SEPOLIA_NOTE"), row("c", "devnet", "HIDDEN_DEVNET_NOTE")], asks: [] } },
      maker: null,
    };
    const panel = Panel.createPanel({ doc, root, token: "deadbeef12345678", fetchFn: async () => ({ ok: true, status: 200, json: async () => snapshot }) });
    await panel.refresh();
    const text = squash(textOf(root));
    assert.doesNotMatch(text, /HIDDEN_SEPOLIA_NOTE|HIDDEN_DEVNET_NOTE|sepolia|devnet|localnet/i);
    assert.equal(root.querySelector("#ob-filter-network"), null);
    await root.querySelector("#ob-post-toggle").click();
    assert.equal(root.querySelector("#ob-post-network"), null);
    assert.equal(panel.state.form.network, "mainnet");
    assert.equal(panel.state.form.asset, "USDC", "the offer form starts on the dollar coin in the release");
  } finally {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  }
});

test("11d. [0.5.0] Take this offer: an open Ethereum or Solana offer that carries an invitation gets a Take this offer button that hands exactly that code to the page; without the page's hook there is no button, a taken offer has none, and a refusal is said in words", async () => {
  const mk = (id, extra) => ({
    id: id.repeat(64), d: id.repeat(32), side: "buy-noid", chain: "eth", network: "mainnet", asset: "USDC",
    noid_micro: "10000000", quote_units: "500000", noid_display: "10", quote_display: "0.5", price_display: "0.05",
    maker_noid: BOB_NOID, maker_quote_addr: "0x" + "ab".repeat(20), source: "board", expires_in_s: 600, note: "", ...extra,
  });
  const snapshot = {
    ok: true,
    view: { pair: null, totals: { bid_noid_display: "0", ask_noid_display: "0", bid_noid_micro: "0", ask_noid_micro: "0" }, warnings: [], sides: { bids: [mk("a", { invite: "no1dinv1:TAKE_ME_CODE" }), mk("b", { invite: null }), mk("c", { invite: "no1dinv1:TAKEN_CODE", status: "taken" })], asks: [] } },
    maker: null,
  };
  const takeButtons = (root) => root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => snapshot });

  // no hook (the classic page): no button, Copy invite stays
  {
    const doc = makeDoc();
    const root = doc.createElement("section");
    const panel = Panel.createPanel({ doc, root, token: "deadbeef12345678", fetchFn });
    await panel.refresh();
    assert.equal(takeButtons(root).length, 0);
    assert.ok(root.all((n) => n.tag === "button" && squash(textOf(n)) === "Copy invite")[0]);
  }
  // with the hook: one button, for the open offer that has a code; the taken one and the one without a code have none
  const doc = makeDoc();
  const root = doc.createElement("section");
  const taken = [];
  let answer = { ok: true };
  const panel = Panel.createPanel({ doc, root, token: "deadbeef12345678", fetchFn, onTakeOffer: async (code, order) => (taken.push([code, order.d]), answer) });
  await panel.refresh();
  const btns = takeButtons(root);
  assert.equal(btns.length, 1);
  assert.equal(btns[0].dataset.obAction, "take-offer");
  await btns[0].click();
  assert.deepEqual(taken, [["no1dinv1:TAKE_ME_CODE", "a".repeat(32)]]);
  assert.doesNotMatch(squash(textOf(root)), /could not be opened/);
  // a refusal from the page is shown, and nothing else changes
  answer = { ok: false, error: "A new swap cannot be made right now." };
  await takeButtons(root)[0].click();
  assert.match(squash(textOf(root)), /A new swap cannot be made right now\./);
  // a hook that throws is said in words too
  const root2 = makeDoc().createElement("section");
  const panel2 = Panel.createPanel({ doc: makeDoc(), root: root2, token: "deadbeef12345678", fetchFn, onTakeOffer: async () => { throw new Error("boom"); } });
  await panel2.refresh();
  await takeButtons(root2)[0].click();
  assert.match(squash(textOf(root2)), /Copy the invitation and paste it into New swap\./);
});

// ------------------------------------------------------------------ 12. Step 4B: Full-Page Boot Handoff (#ob-root -> real window.NoidBtcPanel.openWithInvite)

test("12. [Step 4B + HIGH-1] Full-page boot: clicking Start swap on BOTH buy-noid (taker=Alice) and sell-noid (taker=Bob) BTC Signet quotes populates real window.NoidBtcPanel without role inversion", async () => {
  const page = await loadPage({
    btcUi: true,
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/btc/state": () => ({
        status: 200,
        body: {
          ok: true,
          mainnetBlocked: true,
          mainnetReason: "BTC_MAINNET_ENABLED = false",
          swaps: [],
          profiles: { "btc-signet": { enabled: true }, "btc-regtest": { enabled: true }, "btc-mainnet": { enabled: false } },
        },
      }),
      "GET /api/orderbook/snapshot": () => ({
        status: 200,
        body: {
          ok: true,
          view: {
            pair: { chain: "btc", network: "signet", asset: "BTC", asset_decimals: 8, symbol: "NOID/BTC" },
            sides: {
              bids: [
                {
                  id: "d".repeat(64),
                  d: "4".repeat(32),
                  side: "buy-noid",
                  chain: "btc",
                  network: "signet",
                  asset: "BTC",
                  noid_micro: "15000000",
                  quote_units: "150000",
                  noid_display: "15",
                  quote_display: "0.0015",
                  price_display: "0.0001",
                  maker_noid: BOB_NOID,
                  maker_quote_addr: BTC_PUB_G,
                  btc_pubkey: BTC_PUB_G,
                  btc_address: BTC_SIGNET_ADDR,
                  source: "board",
                  expires_in_s: 900,
                },
              ],
              asks: [
                {
                  id: "e".repeat(64),
                  d: "5".repeat(32),
                  side: "sell-noid",
                  chain: "btc",
                  network: "signet",
                  asset: "BTC",
                  noid_micro: "20000000",
                  quote_units: "200000",
                  noid_display: "20",
                  quote_display: "0.002",
                  price_display: "0.0001",
                  maker_noid: ALICE_NOID,
                  maker_quote_addr: BTC_PUB_2G,
                  btc_pubkey: BTC_PUB_2G,
                  btc_address: BTC_SIGNET_ADDR,
                  source: "board",
                  expires_in_s: 900,
                },
              ],
            },
            warnings: [],
          },
        },
      }),
    }),
  });

  // Open Orderbook panel -> renders BOTH buy-noid and sell-noid BTC Signet quotes
  await page.byId("orderbook-toggle").click();
  await page.flush();
  const obRoot = page.byId("ob-root");
  assert.equal(obRoot.hidden, false);
  const startBtns = obRoot.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-btc");
  assert.equal(startBtns.length, 2, "Start swap button rendered on both buy-noid and sell-noid BTC Signet rows");

  // 1. Clicking Start swap on buy-noid row (Maker = Bob) -> taker is Alice, maker in bobNoid / bobBtcPubkey!
  await startBtns[0].click();
  await page.flush();
  let btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.open, true);
  assert.equal(btcState.profile, "btc-signet");
  assert.equal(btcState.createForm.role, "alice");
  assert.equal(btcState.createForm.noidAmount, "15");
  assert.equal(btcState.createForm.btcAmount, "0.0015");
  assert.equal(btcState.createForm.bobNoid, BOB_NOID);
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_G);
  assert.equal(btcState.createForm.aliceNoid, "");
  assert.equal(btcState.createForm.aliceBtcPubkey, "");
  assert.equal(page.byId("btc-create-bundle-json").disabled, true, "bundle input disabled when taker is Alice");
  assert.equal(page.byId("btc-create-receipt-file").disabled, true, "receipt input disabled when taker is Alice");

  // 2. Clicking Start swap on sell-noid row (Maker = Alice) -> taker is Bob, maker in aliceNoid / aliceBtcPubkey,
  //    stale bobNoid/bobBtcPubkey from step 1 are CLEARED, and Bob's bundle/receipt inputs are ENABLED!
  await startBtns[1].click();
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.open, true);
  assert.equal(btcState.profile, "btc-signet");
  assert.equal(btcState.createForm.role, "bob");
  assert.equal(btcState.createForm.noidAmount, "20");
  assert.equal(btcState.createForm.btcAmount, "0.002");
  assert.equal(btcState.createForm.aliceNoid, ALICE_NOID);
  assert.equal(btcState.createForm.aliceBtcPubkey, BTC_PUB_2G);
  assert.equal(btcState.createForm.bobNoid, "", "stale Alice-side bobNoid must be cleared on switch to Bob");
  assert.equal(btcState.createForm.bobBtcPubkey, "", "stale Alice-side bobBtcPubkey must be cleared on switch to Bob");
  assert.equal(page.byId("btc-create-role").value, "bob");
  assert.equal(page.byId("btc-create-bundle-json").disabled, false, "bundle input MUST be enabled when taker is Bob");
  assert.equal(page.byId("btc-create-receipt-file").disabled, false, "receipt input MUST be enabled when taker is Bob");

  // 3. When taker is already Bob and fills their own Bob fields, taking a sell-noid quote preserves their Bob fields!
  page.byId("btc-create-bob-noid").value = BOB_NOID;
  await page.byId("btc-create-bob-noid").fire("input");
  page.byId("btc-create-bob-pubkey").value = BTC_PUB_G;
  await page.byId("btc-create-bob-pubkey").fire("input");
  await startBtns[1].click();
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "bob");
  assert.equal(btcState.createForm.aliceNoid, ALICE_NOID);
  assert.equal(btcState.createForm.aliceBtcPubkey, BTC_PUB_2G);
  assert.equal(btcState.createForm.bobNoid, BOB_NOID, "taker's own bobNoid preserved while already Bob");
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_G, "taker's own bobBtcPubkey preserved while already Bob");

  // 4. Switching back to buy-noid clears stale seller aliceNoid / aliceBtcPubkey and restores Alice role!
  await startBtns[0].click();
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "alice");
  assert.equal(btcState.createForm.bobNoid, BOB_NOID);
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_G);
  assert.equal(btcState.createForm.aliceNoid, "", "stale Bob-side aliceNoid cleared on switch back to Alice");
  assert.equal(btcState.createForm.aliceBtcPubkey, "", "stale Bob-side aliceBtcPubkey cleared on switch back to Alice");
});

// ------------------------------------------------------------------ 13. Re-Audit [NEW-MEDIUM-1 & NEW-LOW-3] Split-Counterparty Prevention & Stale v4 Code Clearing

test("13. [NEW-MEDIUM-1 & NEW-LOW-3] Partial buy-noid quotes clear stale bobNoid/bobBtcPubkey (preventing split-counterparty swaps) and code-less quotes clear stale v4Box.code", async () => {
  const OTHER_BOB_NOID = noidAddress(0x77);
  const page = await loadPage({
    btcUi: true,
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/btc/state": () => ({
        status: 200,
        body: {
          ok: true,
          mainnetBlocked: true,
          mainnetReason: "BTC_MAINNET_ENABLED = false",
          swaps: [],
          profiles: { "btc-signet": { enabled: true }, "btc-regtest": { enabled: true }, "btc-mainnet": { enabled: false } },
        },
      }),
      "GET /api/orderbook/snapshot": () => ({
        status: 200,
        body: {
          ok: true,
          view: {
            pair: { chain: "btc", network: "signet", asset: "BTC", asset_decimals: 8, symbol: "NOID/BTC" },
            sides: {
              bids: [
                // Full buy-noid board quote WITH invite code + bob_noid + btc_pubkey
                {
                  id: "1".repeat(64),
                  d: "1".repeat(32),
                  side: "buy-noid",
                  chain: "btc",
                  network: "signet",
                  asset: "BTC",
                  noid_micro: "10000000",
                  quote_units: "100000",
                  noid_display: "10",
                  quote_display: "0.001",
                  price_display: "0.0001",
                  maker_noid: BOB_NOID,
                  maker_quote_addr: BTC_PUB_G,
                  btc_pubkey: BTC_PUB_G,
                  invite: "no1dinv1:OLD_CODED_INVITE_SAMPLE",
                  source: "board",
                  expires_in_s: 900,
                },
                // Bech32-only buy-noid board quote (has maker_noid + btc_address, NO btc_pubkey and NO invite code)
                {
                  id: "2".repeat(64),
                  d: "2".repeat(32),
                  side: "buy-noid",
                  chain: "btc",
                  network: "signet",
                  asset: "BTC",
                  noid_micro: "12000000",
                  quote_units: "120000",
                  noid_display: "12",
                  quote_display: "0.0012",
                  price_display: "0.0001",
                  maker_noid: OTHER_BOB_NOID,
                  maker_quote_addr: BTC_SIGNET_ADDR,
                  btc_address: BTC_SIGNET_ADDR,
                  source: "board",
                  expires_in_s: 900,
                },
              ],
              asks: [
                {
                  id: "3".repeat(64),
                  d: "3".repeat(32),
                  side: "sell-noid",
                  chain: "btc",
                  network: "signet",
                  asset: "BTC",
                  noid_micro: "15000000",
                  quote_units: "150000",
                  noid_display: "15",
                  quote_display: "0.0015",
                  price_display: "0.0001",
                  maker_noid: ALICE_NOID,
                  maker_quote_addr: BTC_PUB_G,
                  btc_pubkey: BTC_PUB_G,
                  source: "board",
                  expires_in_s: 900,
                },
              ],
            },
            warnings: [],
          },
          maker: {
            mode: "dry-run",
            simulated: true,
            halted: false,
            stale: false,
            // Maker-daemon buy-noid quote: has btc_pubkey ONLY (no maker_noid, no invite code)
            quotes: [
              {
                quote_id: "q-maker-btc-buy-only-pk",
                side: "buy-noid",
                chain: "btc",
                network: "signet",
                asset: "BTC",
                noid_micro: "10000000",
                quote_units: "99500",
                noid_display: "10",
                quote_display: "0.000995",
                price_display: "0.0000995",
                btc_pubkey: BTC_PUB_2G,
                btc_address: BTC_SIGNET_ADDR,
              },
            ],
            withdraw_quote_ids: [],
            halt_reasons: [],
          },
        },
      }),
    }),
  });

  await page.byId("orderbook-toggle").click();
  await page.flush();
  const obRoot = page.byId("ob-root");
  // DOM order: [0] maker buy-noid (pubkey-only), [1] board coded full buy-noid, [2] board Bech32-only buy-noid, [3] board sell-noid
  const startBtns = obRoot.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-btc");
  assert.equal(startBtns.length, 4);

  // (a) Start in Bob mode (click sell-noid, then populate user's own bobNoid & bobBtcPubkey),
  //     then click Start swap on maker-daemon buy-noid quote (btc_pubkey only, NO maker_noid):
  //     MUST clear stale bobNoid to "" (and clear aliceNoid/aliceBtcPubkey) and set bobBtcPubkey = BTC_PUB_2G!
  await startBtns[3].click();
  await page.flush();
  page.byId("btc-create-bob-noid").value = BOB_NOID;
  await page.byId("btc-create-bob-noid").fire("input");
  page.byId("btc-create-bob-pubkey").value = BTC_PUB_G;
  await page.byId("btc-create-bob-pubkey").fire("input");
  let btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "bob");
  assert.equal(btcState.createForm.bobNoid, BOB_NOID);
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_G);

  await startBtns[0].click(); // maker buy-noid (btc_pubkey = BTC_PUB_2G, no maker_noid)
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "alice");
  assert.equal(btcState.createForm.bobNoid, "", "NEW-MEDIUM-1(a): stale Bob-session bobNoid MUST be cleared to empty string");
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_2G, "NEW-MEDIUM-1(a): bobBtcPubkey updated to maker pubkey");
  assert.equal(btcState.createForm.aliceNoid, "", "stale Bob-session aliceNoid cleared on switch to Alice");
  assert.equal(btcState.createForm.aliceBtcPubkey, "", "stale Bob-session aliceBtcPubkey cleared on switch to Alice");

  // (b) Load full coded buy-noid quote (populates bobNoid, bobBtcPubkey, AND v4Box.code),
  //     then click Start swap on Bech32-only code-less buy-noid quote (has maker_noid = OTHER_BOB_NOID, NO btc_pubkey, NO code):
  //     MUST update bobNoid = OTHER_BOB_NOID, clear stale bobBtcPubkey to "", AND clear stale v4Box.code!
  await startBtns[1].click(); // coded full buy-noid
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "alice");
  assert.equal(btcState.createForm.bobNoid, BOB_NOID);
  assert.equal(btcState.createForm.bobBtcPubkey, BTC_PUB_G);
  assert.equal(page.byId("btc-inv-canonical-box").hidden, false, "coded invite shows canonical v4 box");
  assert.equal(textOf(page.byId("btc-inv-canonical-text")), "no1dinv1:OLD_CODED_INVITE_SAMPLE");

  await startBtns[2].click(); // Bech32-only code-less buy-noid
  await page.flush();
  btcState = page.window.NoidBtcPanel.getState();
  assert.equal(btcState.createForm.role, "alice");
  assert.equal(btcState.createForm.bobNoid, OTHER_BOB_NOID, "NEW-MEDIUM-1(b): bobNoid updated to new counterparty");
  assert.equal(btcState.createForm.bobBtcPubkey, "", "NEW-MEDIUM-1(b): stale previous counterparty bobBtcPubkey MUST be cleared");
  assert.equal(page.byId("btc-inv-canonical-box").hidden, true, "NEW-LOW-3: code-less quote MUST hide canonical v4 box");
  assert.equal(textOf(page.byId("btc-inv-canonical-text")), "", "NEW-LOW-3: code-less quote MUST clear stale v4Box.code");
});

// ------------------------------------------------------------------ 2b. Coin marks

test("2b. a coin mark is drawn before NOID and before the other coin on every order, and only when the page gives the panel its glyph helper", async () => {
  const snapshot = () => ({
    ok: true,
    view: {
      pair: { chain: "eth", network: "mainnet", asset: "USDC", symbol: "NOID/USDC" },
      mid_price_display: "0.05 USDC/NOID",
      spread_bps: 100,
      crossed: false,
      totals: { bid_noid_display: "100", ask_noid_display: "50", bid_noid_micro: "100000000", ask_noid_micro: "50000000" },
      warnings: [],
      sides: {
        bids: [{ id: "a".repeat(64), d: "1".repeat(32), side: "buy-noid", chain: "eth", network: "mainnet", asset: "USDC", noid_display: "100", quote_display: "4.95", price_display: "0.0495", source: "board", expires_in_s: 3660, invite: null, note: "" }],
        asks: [{ id: "b".repeat(64), d: "2".repeat(32), side: "sell-noid", chain: "eth", network: "mainnet", asset: "USDT", noid_display: "50", quote_display: "2.5", price_display: "0.05", source: "board", expires_in_secs: 185, invite: null, note: "" }],
      },
    },
    maker: null,
  });
  const run = async (withHelper) => {
    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const coinGlyph = (coin, extra) => {
      const n = doc.createElement("span");
      n.setAttribute("class", `mark ${coin} ${extra}`);
      return n;
    };
    const panel = Panel.createPanel({
      doc,
      root,
      token: "deadbeef12345678",
      ...(withHelper ? { coinGlyph } : {}),
      fetchFn: async () => ({ ok: true, status: 200, json: async () => snapshot() }),
    });
    await panel.refresh();
    return { root, marks: root.all((n) => typeof n.className === "string" && n.className.startsWith("mark ")).map((n) => n.className) };
  };
  const on = await run(true);
  for (const want of ["mark noid sm", "mark usdc sm", "mark usdt sm"]) assert.ok(on.marks.includes(want), `${want} is drawn (got ${on.marks.join(", ")})`);
  const off = await run(false);
  assert.deepEqual(off.marks, [], "no helper, no marks");
  assert.equal(squash(textOf(off.root)), squash(textOf(on.root)), "the words are the same with and without the marks");
});

test("15. Track 3 audit regressions (H-4, H-2, L-5): multi-EVM chain/network fail-closed, 404/405 parse fail-closed, Solana payout input, and badge gating", async (t) => {
  t.after(btcUiOn());
  const VALID_HPUB = "c".repeat(64);
  const SOL_PROG = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";
  const BOB_SOL = "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w";
  const ALICE_SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const baseBid = {
    id: "a".repeat(64),
    d: "1".repeat(32),
    side: "buy-noid",
    chain: "base",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    noid_display: "10",
    quote_display: "0.5",
    price_display: "0.05",
    maker_noid: BOB_NOID,
    maker_quote_addr: ETH_BOB_CHECK,
    source: "board",
    expires_in_s: 900,
    invite: "no1dinv1:BASE_BID",
    handover: { v: 1, pub: VALID_HPUB },
  };
  const solBid = {
    id: "b".repeat(64),
    d: "2".repeat(32),
    side: "buy-noid",
    chain: "sol",
    network: "mainnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "500000000",
    noid_display: "10",
    quote_display: "0.5",
    price_display: "0.05",
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_SOL,
    source: "board",
    expires_in_s: 900,
    invite: "no1dinv1:SOL_BID",
    handover: { v: 1, pub: VALID_HPUB },
  };
  const btcBid = {
    id: "c".repeat(64),
    d: "3".repeat(32),
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    noid_display: "10",
    quote_display: "0.001",
    price_display: "0.0001",
    maker_noid: BOB_NOID,
    btc_pubkey: "02" + "11".repeat(32),
    source: "board",
    expires_in_s: 900,
    invite: "no1dinv1:BTC_BID",
    handover: { v: 1, pub: VALID_HPUB },
  };
  const ethAsk = {
    id: "d".repeat(64),
    d: "4".repeat(32),
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    noid_display: "10",
    quote_display: "0.5",
    price_display: "0.05",
    maker_noid: BOB_NOID,
    maker_quote_addr: ETH_BOB_CHECK,
    source: "board",
    expires_in_s: 900,
    invite: "no1dinv1:ETH_ASK",
    handover: { v: 1, pub: VALID_HPUB },
  };

  let parseMode = "sol";
  const takeBodies = [];
  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-ob-reg",
    onTakeOffer: async () => ({ ok: true }),
    fetchFn: async (url, init = {}) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [baseBid, solBid, btcBid], asks: [ethAsk] } } }) };
      }
      if (url === "/api/invitation/parse") {
        if (parseMode === "404") return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
        if (parseMode === "eth-prod") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              fields: { v: 2, profile: "production", contract: PINNED_ERC20_CONTRACT.production, eth_asset: "USDC", token_amount: "0.5", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            chain: "solana",
            asset: "SOL",
            network: "mainnet",
            mainnetBlocked: false,
            fields: { v: 3, profile: "sol-mainnet", program: SOL_PROG, noid_amount: "10", sol_amount: "0.5", bob_noid: BOB_NOID, bob_sol: BOB_SOL },
          }),
        };
      }
      if (url === "/api/orderbook/handover/take") {
        const body = JSON.parse(init.body);
        takeBodies.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, session: { offer_id: body.offer_id, state: "verified", verified: true, check_line: "a1b2c3d4e5f60718" } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();

  // L-5: badge only on baseBid & solBid (NOT btcBid, NOT ethAsk)
  const rowById = (id) => root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === id)[0];
  assert.equal(rowById("1".repeat(32)).querySelectorAll(".ob-badge.handover").length, 1);
  assert.equal(rowById("2".repeat(32)).querySelectorAll(".ob-badge.handover").length, 1);
  assert.equal(rowById("3".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0);
  assert.equal(rowById("4".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0);

  // H-4: baseBid with Solana invite or Ethereum production invite or 404 parse all disable #ob-handover-confirm-btn
  parseMode = "sol";
  assert.equal((await panel.openHandoverReview(baseBid, baseBid.invite)).ok, false);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);

  parseMode = "eth-prod";
  assert.equal((await panel.openHandoverReview(baseBid, baseBid.invite)).ok, false);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);

  parseMode = "404";
  assert.equal((await panel.openHandoverReview(baseBid, baseBid.invite)).ok, false);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);

  // H-2: solBid renders #ob-handover-sol-payout and sends trimmed sol_payout
  parseMode = "sol";
  assert.equal((await panel.openHandoverReview(solBid, solBid.invite)).ok, true);
  const solInp = root.querySelector("#ob-handover-sol-payout");
  assert.ok(solInp);
  solInp.value = ` ${ALICE_SOL} `;
  await solInp.fire("input");
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(takeBodies.length, 1);
  assert.equal(takeBodies[0].sol_payout, ALICE_SOL);
});

test("16. [C-1] BSC 18-decimal USDT and USDC in preview payload, maker quotes view, order rows, and post drawer hint", async () => {
  const prev = globalThis.NoidRelease;
  globalThis.NoidRelease = Object.freeze({
    BTC_UI_ENABLED: false,
    EVM_L2_UI_ENABLED: true,
    SOL_USDT_UI_ENABLED: false,
    TEST_NETWORKS_HIDDEN: false,
  });
  try {
    assert.equal(Panel.quoteDecimalsFor("bsc", "USDT"), 18);
    assert.equal(Panel.quoteDecimalsFor("bsc", "USDC"), 18);
    assert.equal(Panel.quoteDecimalsFor("bsc", "BNB"), 18);
    assert.equal(Panel.quoteDecimalsFor("polygon", "POL"), 18);
    assert.equal(Panel.quoteDecimalsFor("eth", "USDT"), 6);
    assert.equal(Panel.quoteDecimalsFor("base", "USDC"), 6);

    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const previewBodies = [];

    const bscRowUsdt = {
      id: "1".repeat(64),
      d: "a".repeat(32),
      side: "buy-noid",
      chain: "bsc",
      network: "mainnet",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "100000000000000000000", // 100 USDT at 18 decimals (NOT 100000000000000 at 6 decimals!)
      price_display: "10",
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
      source: "board",
      expires_in_s: 600,
    };
    const bscRowUsdc = {
      id: "2".repeat(64),
      d: "b".repeat(32),
      side: "sell-noid",
      chain: "bsc",
      network: "mainnet",
      asset: "USDC",
      noid_micro: "5000000",
      quote_units: "25500000000000000000", // 25.5 USDC at 18 decimals
      price_display: "5.1",
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
      source: "board",
      expires_in_s: 600,
    };
    const snapshot = {
      ok: true,
      view: {
        pair: null,
        warnings: [],
        sides: { bids: [bscRowUsdt], asks: [bscRowUsdc] },
      },
      maker: {
        mode: "live",
        simulated: false,
        halted: false,
        stale: false,
        quotes: [
          {
            quote_id: "q-bsc-usdt",
            side: "buy-noid",
            chain: "bsc",
            network: "mainnet",
            asset: "USDT",
            noid_micro: "10000000",
            quote_units: "100000000000000000000", // 100 USDT (18 dec)
            price_display: "10",
          },
          {
            quote_id: "q-bsc-usdc",
            side: "sell-noid",
            chain: "bsc",
            network: "mainnet",
            asset: "USDC",
            noid_micro: "5000000",
            quote_units: "25500000000000000000", // 25.5 USDC (18 dec)
            price_display: "5.1",
          },
        ],
        withdraw_quote_ids: [],
        halt_reasons: [],
      },
    };

    const panel = Panel.createPanel({
      doc,
      root,
      token: "tok-c1",
      fetchFn: async (url, init = {}) => {
        if (url.startsWith("/api/orderbook/snapshot")) {
          return { ok: true, status: 200, json: async () => snapshot };
        }
        if (url === "/api/orderbook/preview") {
          const body = JSON.parse(init.body);
          previewBodies.push(body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              preview: {
                side: body.side,
                chain: body.chain,
                network: body.network,
                asset: body.asset,
                noid_amount: "10",
                quote_amount: "100",
                noid_micro: body.noid_micro,
                quote_units: body.quote_units,
                price_per_noid: "10",
                digest: "d".repeat(32),
                pow_bits: 18,
                warnings: [],
              },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
      },
    });
    await panel.refresh();

    // 1. renderOrderRow formats 18-dec BSC USDT/USDC accurately (100 and 25.5, never 100000000000000)
    const bidRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === "a".repeat(32))[0];
    const askRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === "b".repeat(32))[0];
    assert.ok(bidRow && askRow);
    const bidText = squash(textOf(bidRow));
    const askText = squash(textOf(askRow));
    assert.match(bidText, /\b100 USDT\b/);
    assert.doesNotMatch(bidText, /100000000000000/);
    assert.match(askText, /\b25\.5 USDC\b/);
    assert.doesNotMatch(askText, /25500000000000/);

    // 2. Maker quotes view formats 18-dec BSC USDT/USDC accurately
    const qUsdtRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.quoteId === "q-bsc-usdt")[0];
    const qUsdcRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.quoteId === "q-bsc-usdc")[0];
    assert.ok(qUsdtRow && qUsdcRow);
    assert.match(squash(textOf(qUsdtRow)), /\b100 USDT\b/);
    assert.doesNotMatch(squash(textOf(qUsdtRow)), /100000000000000/);
    assert.match(squash(textOf(qUsdcRow)), /\b25\.5 USDC\b/);
    assert.doesNotMatch(squash(textOf(qUsdcRow)), /25500000000000/);

    // 3. renderPostDrawer shows 18 decimal places hint on BSC USDT and BSC USDC
    await root.querySelector("#ob-post-toggle").click();
    const postChain = root.querySelector("#ob-post-chain");
    postChain.value = "bsc";
    await postChain.fire("change");
    const postAsset = root.querySelector("#ob-post-asset");
    postAsset.value = "USDT";
    await postAsset.fire("change");
    const drawerTextUsdt = squash(textOf(root.querySelector("#ob-drawer")));
    assert.match(drawerTextUsdt, /Up to 18 decimal places\./);

    // 4. buildValidatedOrderRequest / previewOffer serializes 100 BSC USDT -> 100000000000000000000 (18 decimals, NOT 100000000!)
    panel.state.form.noid_amount = "10";
    panel.state.form.quote_amount = "100";
    panel.state.form.maker_noid = BOB_NOID;
    panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
    const prevUsdt = await panel.previewOffer();
    assert.equal(prevUsdt.ok, true);
    assert.equal(previewBodies[0].chain, "bsc");
    assert.equal(previewBodies[0].asset, "USDT");
    assert.equal(previewBodies[0].quote_units, "100000000000000000000");

    // 18-decimal fractional BSC USDC also parses exact BigInt without rejecting >6 decimals
    root.querySelector("#ob-post-asset").value = "USDC";
    await root.querySelector("#ob-post-asset").fire("change");
    assert.match(squash(textOf(root.querySelector("#ob-drawer"))), /Up to 18 decimal places\./);
    panel.state.form.noid_amount = "10";
    panel.state.form.quote_amount = "100.123456789012345678";
    panel.state.form.maker_noid = BOB_NOID;
    panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
    const prevUsdc = await panel.previewOffer();
    assert.equal(prevUsdc.ok, true);
    assert.equal(previewBodies[1].chain, "bsc");
    assert.equal(previewBodies[1].asset, "USDC");
    assert.equal(previewBodies[1].quote_units, "100123456789012345678");

    // Contrast: Ethereum USDT still uses 6 decimals (100 USDT -> 100000000)
    root.querySelector("#ob-post-chain").value = "eth";
    await root.querySelector("#ob-post-chain").fire("change");
    root.querySelector("#ob-post-asset").value = "USDT";
    await root.querySelector("#ob-post-asset").fire("change");
    assert.match(squash(textOf(root.querySelector("#ob-drawer"))), /Up to 6 decimal places\./);
    panel.state.form.quote_amount = "100";
    const prevEth = await panel.previewOffer();
    assert.equal(prevEth.ok, true);
    assert.equal(previewBodies[2].chain, "eth");
    assert.equal(previewBodies[2].asset, "USDT");
    assert.equal(previewBodies[2].quote_units, "100000000");
  } finally {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  }
});

test("17. [H-3] Multi-EVM chains gated on EVM_L2_UI_ENABLED, Base omits USDT, POL/BNB supported, and BSC USDT/USDC show Binance-Peg custody advisory", async () => {
  const prev = globalThis.NoidRelease;
  try {
    // 1. When EVM_L2_UI_ENABLED is false: L2 chains hidden in filters & post drawer, stale L2 selection resets
    globalThis.NoidRelease = Object.freeze({
      BTC_UI_ENABLED: false,
      EVM_L2_UI_ENABLED: false,
      SOL_USDT_UI_ENABLED: false,
      TEST_NETWORKS_HIDDEN: true,
    });
    const docOff = makeDoc();
    const rootOff = docOff.createElement("section");
    rootOff.setAttribute("id", "ob-root");
    const panelOff = Panel.createPanel({ doc: docOff, root: rootOff });
    panelOff.state.filters.chain = "bsc";
    panelOff.state.form.chain = "polygon";
    panelOff.render();
    assert.equal(panelOff.state.filters.chain, "");
    assert.equal(panelOff.state.form.chain, "eth");
    assert.deepEqual(rootOff.querySelector("#ob-filter-chain").children.map((o) => o.value), ["", "eth", "sol"]);
    assert.equal(rootOff.querySelector("#ob-filter-asset").children.map((o) => o.value).includes("POL"), false);
    assert.equal(rootOff.querySelector("#ob-filter-asset").children.map((o) => o.value).includes("BNB"), false);
    await rootOff.querySelector("#ob-post-toggle").click();
    assert.deepEqual(rootOff.querySelector("#ob-post-chain").children.map((o) => o.value), ["eth", "sol"]);

    // 2. When EVM_L2_UI_ENABLED is true: Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain appear with exact labels & assets
    globalThis.NoidRelease = Object.freeze({
      BTC_UI_ENABLED: false,
      EVM_L2_UI_ENABLED: true,
      SOL_USDT_UI_ENABLED: false,
      TEST_NETWORKS_HIDDEN: true,
    });
    const doc = makeDoc();
    const root = doc.createElement("section");
    root.setAttribute("id", "ob-root");
    const bscBid = {
      id: "3".repeat(64),
      d: "c".repeat(32),
      side: "buy-noid",
      chain: "bsc",
      network: "mainnet",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "100000000000000000000",
      price_display: "10",
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
      source: "board",
      expires_in_s: 600,
      invite: "no1dinv1:BSC_USDT_INVITE",
      handover: { v: 1, pub: "e".repeat(64) },
    };
    const ethBid = {
      id: "4".repeat(64),
      d: "d".repeat(32),
      side: "buy-noid",
      chain: "eth",
      network: "mainnet",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "100000000",
      price_display: "10",
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
      source: "board",
      expires_in_s: 600,
    };
    const panel = Panel.createPanel({
      doc,
      root,
      token: "tok-h3",
      onTakeOffer: async () => ({ ok: true }),
      fetchFn: async (url) => {
        if (url.startsWith("/api/orderbook/snapshot")) {
          return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [bscBid, ethBid], asks: [] } } }) };
        }
        if (url === "/api/invitation/parse") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              fields: {
                v: 2,
                profile: "bsc",
                contract: PINNED_ERC20_CONTRACT.bsc,
                eth_asset: "USDT",
                token_amount: "100",
                noid_amount: "10",
                bob_noid: BOB_NOID,
                bob_eth: ETH_BOB_CHECK,
              },
            }),
          };
        }
        if (url === "/api/orderbook/preview") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              preview: {
                side: "buy-noid",
                chain: "bsc",
                network: "mainnet",
                asset: "USDC",
                noid_amount: "10",
                quote_amount: "100",
                noid_micro: "10000000",
                quote_units: "100000000000000000000",
                price_per_noid: "10",
                digest: "f".repeat(32),
                pow_bits: 18,
                warnings: [],
              },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
      },
    });
    await panel.refresh();

    // Filter chain labels & ordering
    const filterChainOpts = root.querySelector("#ob-filter-chain").children.map((o) => [o.value, textOf(o)]);
    assert.deepEqual(filterChainOpts, [
      ["", "All"],
      ["eth", "Ethereum"],
      ["base", "Base"],
      ["optimism", "Optimism"],
      ["arbitrum", "Arbitrum One"],
      ["polygon", "Polygon PoS"],
      ["bsc", "BNB Smart Chain"],
      ["sol", "Solana"],
    ]);

    // All-assets filter includes POL & BNB, excludes BTC
    const allAssetOpts = root.querySelector("#ob-filter-asset").children.map((o) => o.value);
    assert.ok(allAssetOpts.includes("POL"));
    assert.ok(allAssetOpts.includes("BNB"));
    assert.equal(allAssetOpts.includes("BTC"), false);

    // Selecting Base filter omits USDT
    root.querySelector("#ob-filter-chain").value = "base";
    await root.querySelector("#ob-filter-chain").fire("change");
    const baseFilterAssets = root.querySelector("#ob-filter-asset").children.map((o) => o.value);
    assert.deepEqual(baseFilterAssets, ["", "USDC", "ETH"]);
    assert.equal(baseFilterAssets.includes("USDT"), false);

    // Selecting Polygon filter shows POL, USDC, USDT (no ETH)
    root.querySelector("#ob-filter-chain").value = "polygon";
    await root.querySelector("#ob-filter-chain").fire("change");
    assert.deepEqual(root.querySelector("#ob-filter-asset").children.map((o) => o.value), ["", "USDC", "POL", "USDT"]);

    // Selecting BSC filter shows BNB, USDC, USDT (no ETH)
    root.querySelector("#ob-filter-chain").value = "bsc";
    await root.querySelector("#ob-filter-chain").fire("change");
    assert.deepEqual(root.querySelector("#ob-filter-asset").children.map((o) => o.value), ["", "USDC", "BNB", "USDT"]);

    // Post drawer: check chain options, Base omits USDT, Polygon uses POL, BSC uses BNB & shows Binance-Peg advisory
    await root.querySelector("#ob-post-toggle").click();
    assert.deepEqual(
      root.querySelector("#ob-post-chain").children.map((o) => [o.value, textOf(o)]),
      [
        ["eth", "Ethereum"],
        ["base", "Base"],
        ["optimism", "Optimism"],
        ["arbitrum", "Arbitrum One"],
        ["polygon", "Polygon PoS"],
        ["bsc", "BNB Smart Chain"],
        ["sol", "Solana"],
      ],
    );
    root.querySelector("#ob-post-chain").value = "base";
    await root.querySelector("#ob-post-chain").fire("change");
    assert.deepEqual(root.querySelector("#ob-post-asset").children.map((o) => o.value), ["ETH", "USDC"]);

    // Refuses forced Base + USDT on post AND on takeOffer
    panel.state.form.chain = "base";
    panel.state.form.network = "mainnet";
    panel.state.form.asset = "USDT";
    panel.state.form.noid_amount = "10";
    panel.state.form.quote_amount = "5";
    panel.state.form.maker_noid = BOB_NOID;
    panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
    const baseUsdtPost = await panel.previewOffer();
    assert.equal(baseUsdtPost.ok, false);
    assert.match(baseUsdtPost.error, /USDT is not supported on Base/i);

    const baseUsdtTake = await panel.takeOffer({ side: "buy-noid", chain: "base", network: "mainnet", asset: "USDT" }, "no1dinv1:X");
    assert.equal(baseUsdtTake.ok, false);
    assert.match(baseUsdtTake.error, /USDT is not supported on Base/i);

    // BSC USDT row shows Binance-Peg custody chip (NOT native Tether), while ETH USDT row still shows Tether
    const bscRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === "c".repeat(32))[0];
    const ethRow = root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === "d".repeat(32))[0];
    const bscChip = bscRow.querySelector(".ob-freeze-chip");
    const ethChip = ethRow.querySelector(".ob-freeze-chip");
    assert.ok(bscChip && ethChip);
    assert.match(textOf(bscChip), /Binance-Peg/i);
    assert.doesNotMatch(textOf(bscChip), /Tether/i);
    assert.match(bscChip.getAttribute("title"), /Binance-Peg.*custodian.*bridge.*freeze.*depeg/i);
    assert.match(textOf(ethChip), /Tether/i);

    // BSC USDC in post drawer + preview box shows Binance-Peg custody advisory (not Circle)
    root.querySelector("#ob-post-chain").value = "bsc";
    await root.querySelector("#ob-post-chain").fire("change");
    root.querySelector("#ob-post-asset").value = "USDC";
    await root.querySelector("#ob-post-asset").fire("change");
    const drawerNotice = squash(textOf(root.querySelector("#ob-drawer")));
    assert.match(drawerNotice, /Binance-Peg bridged token custodied by Binance/i);
    assert.match(drawerNotice, /custodian, bridge, freeze, and depeg risk/i);
    panel.state.form.noid_amount = "10";
    panel.state.form.quote_amount = "100";
    panel.state.form.maker_noid = BOB_NOID;
    panel.state.form.maker_quote_addr = ETH_BOB_CHECK;
    assert.equal((await panel.previewOffer()).ok, true);
    const pvBoxText = squash(textOf(root.querySelector("#ob-preview-box")));
    assert.match(pvBoxText, /Binance-Peg bridged token custodied by Binance/i);

    // Handover review on BSC USDT displays Binance-Peg custody advisory
    const hoRes = await panel.openHandoverReview(bscBid, bscBid.invite);
    assert.equal(hoRes.ok, true);
    const hoText = squash(textOf(root.querySelector("#ob-handover-review")));
    assert.match(hoText, /Binance-Peg bridged token custodied by Binance/i);
    assert.match(hoText, /BNB Smart Chain/);
  } finally {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  }
});

test("18. [Wave D] Orderbook renders asset-pol/asset-bnb & ob-c-pol/ob-c-bnb classes, chainGlyph marks in badges/pills, and updated multi-asset tab subtexts", async () => {
  const prev = globalThis.NoidRelease;
  try {
    globalThis.NoidRelease = Object.freeze({ BTC_UI_ENABLED: false, EVM_L2_UI_ENABLED: true, TEST_NETWORKS_HIDDEN: true });
    const doc = makeDoc();
    const root = doc.createElement("div");
    const mockChainGlyph = (chain, size) => {
      const svg = doc.createElement("svg");
      svg.className = `chain-glyph chain-${chain} ${size || "sm"}`;
      svg.setAttribute("aria-hidden", "true");
      return svg;
    };
    const polBid = {
      order_id: "1".repeat(32),
      side: "buy-noid",
      chain: "polygon",
      network: "mainnet",
      asset: "POL",
      noid_micro: "10000000",
      quote_units: "50000000000000000000",
      noid_display: "10",
      quote_display: "50",
      price_display: "5 POL/NOID",
      source: "board",
      expires_in_s: 900,
    };
    const bnbAsk = {
      order_id: "2".repeat(32),
      side: "sell-noid",
      chain: "bsc",
      network: "mainnet",
      asset: "BNB",
      noid_micro: "10000000",
      quote_units: "10000000000000000",
      noid_display: "10",
      quote_display: "0.01",
      price_display: "0.001 BNB/NOID",
      source: "board",
      expires_in_s: 900,
    };
    const seenUrls = [];
    const panel = Panel.createPanel({
      doc,
      root,
      chainGlyph: mockChainGlyph,
      getToken: () => "tok",
      fetchFn: async (url) => {
        seenUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, view: { sides: { bids: [polBid], asks: [bnbAsk] }, warnings: [] } }),
        };
      },
    });
    await panel.open();

    // POL & BNB badge + amount ticker classes + chainGlyph SVGs
    const polBadge = root.querySelector(".ob-badge.asset-pol.chain-polygon");
    assert.ok(polBadge, "POL badge uses .asset-pol.chain-polygon");
    assert.ok(polBadge.querySelector("svg.chain-glyph.chain-polygon"), "POL badge includes Polygon chain glyph");
    assert.ok(root.querySelector(".ob-c-pol"), "POL amount uses .ob-c-pol");
    const bnbBadge = root.querySelector(".ob-badge.asset-bnb.chain-bsc");
    assert.ok(bnbBadge, "BNB badge uses .asset-bnb.chain-bsc");
    assert.ok(bnbBadge.querySelector("svg.chain-glyph.chain-bsc"), "BNB badge includes BSC chain glyph");
    assert.ok(root.querySelector(".ob-c-bnb"), "BNB amount uses .ob-c-bnb");

    // Chain filter pills render with chainGlyph and sync filter clicks
    const bscPill = root.querySelector(".ob-chain-pill.chain-bsc");
    assert.ok(bscPill && bscPill.querySelector("svg.chain-glyph.chain-bsc"), "BSC filter pill carries BSC SVG glyph");
    await bscPill.click();
    assert.equal(panel.state.filters.chain, "bsc");
    assert.ok(seenUrls.some((u) => u.includes("chain=bsc")));

    // Multi-asset taker tab subtexts include POL / BNB / USDT alongside ETH / USDC / SOL
    const tabs = root.querySelectorAll(".ob-tab");
    assert.match(squash(textOf(tabs[1])), /ETH \/ POL \/ BNB \/ USDC \/ USDT \/ SOL/);
    assert.match(squash(textOf(tabs[2])), /ETH \/ POL \/ BNB \/ USDC \/ USDT \/ SOL/);

    // CSS defines #8247e5 (Polygon) and #f0b90b (BNB) for .ob-badge.asset-pol/.asset-bnb & .ob-c-pol/.ob-c-bnb
    const css = fs.readFileSync(path.join(__dirname, "..", "orderbook.css"), "utf8");
    assert.ok(css.includes("#8247e5") && css.includes(".ob-badge.asset-pol") && css.includes(".ob-c-pol"));
    assert.ok(css.includes("#f0b90b") && css.includes(".ob-badge.asset-bnb") && css.includes(".ob-c-bnb"));
  } finally {
    if (prev === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prev;
  }
});
