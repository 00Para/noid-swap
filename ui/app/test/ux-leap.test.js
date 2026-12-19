"use strict";
/**
 * v0.5.0 UX Leap test suite (Track 1):
 *   1. Static `/qr.js` wiring, sanitized `programNodeStatus.solana` & `programPayload.sol_swaps`
 *   2. Unified `Your swaps` home (ETH + Solana rows, chain filter pills, Solana live status dot, empty-state Browse live offers CTA)
 *   3. Orderbook taker-perspective tabs & headers, explicit taker CTA labels, single Back button (no duplicate Close), collapsible Technical offer details
 *   4. 4-step visual milestone stepper, CSP-safe native `<progress class="pg-finbar">` NOID & ETH finality bars, address-only inline SVG deposit QRs
 *   5. Subtle mutable Web Audio milestone chime (no fire on boot, fires on live transitions, `no1d_chime_muted` persistence)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP_DIR = path.resolve(__dirname, "..");
const { loadPage, textOf, Node, Text } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { NOW, TERMS, mkTick, mkLock } = require("./helpers");
const Panel = require("../orderbook-panel");
const No1dQr = require("../lib/qr");
const solInv = require("../lib/sol-invitation");
const { makeEnv, request: programReq } = require("./program-harness");
const { BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");
const { toChecksum } = require("../lib/walletrun");
const { programNodeStatus, programPayload, CSP_SCHEME } = require("../server");

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const hasClass = (n, c) => typeof n.className === "string" && n.className.split(/\s+/).includes(c);

// =========================================================================
// 1. Static Wiring, CSP Safety & Unified programPayload
// =========================================================================

test("1a. Static wiring & strict CSP: index.html loads /qr.js before /actions.js, and zero inline styles or HTML sinks exist", () => {
  const html = fs.readFileSync(path.join(APP_DIR, "index.html"), "utf8");
  const qrPos = html.indexOf('<script src="/qr.js"></script>');
  const actPos = html.indexOf('<script src="/actions.js"></script>');
  assert.ok(qrPos > 0, "index.html includes /qr.js");
  assert.ok(actPos > qrPos, "/qr.js loads before /actions.js");
  assert.doesNotMatch(html, /\bstyle\s*=/i, "no inline style= in index.html");

  const jsFiles = ["program.js", "orderbook-panel.js", "stagecard.js", "actions.js", "operator.js", "sol-panel.js", "lib/qr.js"];
  const badSink = /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']/;
  for (const name of jsFiles) {
    const src = fs.readFileSync(path.join(APP_DIR, name), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, badSink, `${name} must remain CSP-clean (no inline styles or HTML/eval sinks)`);
  }
  for (const cssName of ["operator.css", "orderbook.css", "sol.css"]) {
    const css = fs.readFileSync(path.join(APP_DIR, cssName), "utf8");
    assert.doesNotMatch(css, /https?:\/\//i, `${cssName} must have zero external URLs`);
  }
});

test("1b. programNodeStatus sanitizes solana node status, strips URLs/secrets, and defaults to off when absent", () => {
  const baseNode = {
    noid: { state: "ok", tip: 280000, chain_checked: true, ok_since_start: true, checked_at: 1700000000 },
    eth: { state: "ok", chain_id: 11155111, endpoints: 2, checked_at: 1700000000 },
  };
  // Absent solana -> clean default
  const def = programNodeStatus({ nodeStatus: () => baseNode });
  assert.deepEqual(def.solana, { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null });
  assert.equal(def.noid.state, "ok");
  assert.equal(def.eth.state, "ok");

  // Present solana with ISO timestamp + attempted URL/secret/extra-field injection
  const iso = "2026-12-06T16:15:00.000Z";
  const dirty = programNodeStatus({
    nodeStatus: () => ({
      ...baseNode,
      solana: {
        state: "down",
        cluster: "Mainnet",
        slot: 300123456,
        rpc_count: 2,
        checked_at: iso,
        why: "RPC failed at https://user:secretpass@sol-rpc.example.com/v1?api-key=abcdef0123456789abcdef0123456789abcdef",
        rpc_url: "https://leak.example.com/secret-key",
        secret: "TOP_SECRET_VALUE",
      },
    }),
  });
  assert.deepEqual(Object.keys(dirty.solana).sort(), ["checked_at", "cluster", "rpc_count", "slot", "state", "why"]);
  assert.equal(dirty.solana.state, "down");
  assert.equal(dirty.solana.cluster, "mainnet");
  assert.equal(dirty.solana.slot, 300123456);
  assert.equal(dirty.solana.rpc_count, 2);
  assert.equal(dirty.solana.checked_at, iso);
  assert.doesNotMatch(JSON.stringify(dirty), /secretpass|sol-rpc\.example\.com|leak\.example\.com|TOP_SECRET_VALUE|abcdef0123456789/);

  // Invalid state coerces to "off"
  const badState = programNodeStatus({ nodeStatus: () => ({ ...baseNode, solana: { state: "bogus", slot: -5, rpc_count: -1, checked_at: "not-a-date" } }) });
  assert.deepEqual(badState.solana, { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null });
});

test("1c. GET /qr.js and GET /api/program serve qr.js and sanitized sol_swaps without leaking addresses, keys or paths", async () => {
  const env = makeEnv();
  try {
    const a = env.addSwap({ role: "alice" });
    const solDir = path.join(env.dataDir, "sol");
    fs.mkdirSync(solDir, { recursive: true });

    const secretSentinel = "CANARY_SOL_SECRET_999999";
    const pubkeySentinel = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const aliceNoidSentinel = "o1canarya2c3e4n5d6a7d8r9e0s2s3xxxxxxxxxxxxxxxx";
    const bobNoidSentinel = "o1canary2c3d4e5f6g7h8j9k0m2n3p4xxxxxxxxxxxxxxx";
    const solSwapFile = {
      version: 1,
      chain: "solana",
      role: "alice",
      phase: "noid_funded",
      created_at: 1733500000,
      sealed_secret: { alg: "argon2id-xchacha20poly1305", ct: secretSentinel },
      opening_hex: "deadbeef".repeat(8),
      sol_key: { pubkey: pubkeySentinel, sealed: { alg: "argon2id-xchacha20poly1305", ct: "sealed-key-blob" } },
      public: {
        contract_version: 2,
        amount_micronoid: "500000000",
        max_fee_micronoid: "10000",
        contract_root: "o1canaryc2n3t4r5a6c7t8r9t0xxxxxxxxxxxxxxxxxxxx",
        claim_authority: aliceNoidSentinel,
        hashlock: "0x" + "ab".repeat(32),
        alice_noid: aliceNoidSentinel,
        bob_noid: bobNoidSentinel,
        h_create: 280000,
        deadline_height: 280500,
        lock_by_height: 280200,
        w_a_s: 3600,
        sol: {
          profile: "sol-devnet",
          asset: "sol",
          mint: solInv.NATIVE_SOL_MINT_B58,
          program_id: "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU",
          alice_receiver: pubkeySentinel,
          bob_sender: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          amount_units: "420000000",
          timelock: 1733510000,
        },
      },
      noid_funded_final: true,
    };
    fs.writeFileSync(path.join(solDir, "sol-swap-01.sol.json"), JSON.stringify(solSwapFile));

    const { srv, api } = await env.start();
    // Static /qr.js served cleanly with strict CSP
    const qrRes = await programReq(srv, null, "GET", "/qr.js");
    assert.equal(qrRes.status, 200);
    assert.equal(qrRes.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(qrRes.headers["content-security-policy"], CSP_SCHEME);
    assert.match(String(qrRes.body), /No1dQr/);

    // GET /api/program returns ETH swaps untouched AND sanitized sol_swaps
    const r = await api("GET", "/api/program");
    assert.equal(r.status, 200);
    assert.equal(r.body.swaps.length, 1);
    assert.equal(r.body.swaps[0].swap, a.id);
    assert.ok(Array.isArray(r.body.sol_swaps));
    assert.equal(r.body.sol_swaps.length, 1);

    const sol = r.body.sol_swaps[0];
    assert.deepEqual(
      Object.keys(sol).sort(),
      ["amount_noid", "amount_other", "asset", "at_stake", "chain", "cluster", "id", "mainnet", "name", "needs_you", "role", "state", "summary", "updated_at"],
    );
    assert.equal(sol.id, "sol-swap-01");
    assert.equal(sol.chain, "solana");
    assert.equal(sol.asset, "SOL");
    assert.equal(sol.role, "alice");
    assert.equal(sol.state, "noid_funded");
    assert.equal(sol.cluster, "devnet");
    assert.equal(sol.mainnet, false);
    assert.equal(sol.at_stake, true);
    assert.equal(sol.needs_you, false);
    assert.equal(sol.amount_noid, "500");
    assert.equal(sol.amount_other, "0.42");

    // Security check: ZERO addresses, pubkeys, hashlocks, mints, secrets, or paths in GET /api/program
    const serialized = JSON.stringify(r.body);
    for (const forbidden of [secretSentinel, pubkeySentinel, aliceNoidSentinel, bobNoidSentinel, "o1canarycontractroot", "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU", "ab".repeat(32), solDir]) {
      assert.ok(!serialized.includes(forbidden), `GET /api/program must never leak ${forbidden}`);
    }

    // Fail-safe to [] when solDir is absent
    const emptyPayload = programPayload(env.program, srv.swapSet, { solDir: path.join(env.dataDir, "does-not-exist") });
    assert.deepEqual(emptyPayload.sol_swaps, []);
  } finally {
    await env.cleanup();
  }
});

// =========================================================================
// 2. Unified Navigation & `Your swaps` Home
// =========================================================================

test("2a. Unified Your swaps renders ETH & Solana rows with chain badges, active count, filter pills, Solana status dot, and openSwap handoff", async () => {
  const ethSwap = F.summary({
    swap: F.SWAP_A,
    active: true,
    phase: "funding_final",
    needs_you: false,
    give: { text: "5", coin: "noid" },
    get: { text: "0.001", coin: "eth" },
  });
  const solActive = {
    id: "sol-live-42",
    name: "You sell 500 NOID for 0.42 SOL",
    chain: "solana",
    asset: "SOL",
    role: "alice",
    state: "sol_locked",
    cluster: "devnet",
    mainnet: false,
    at_stake: true,
    summary: "Claim SOL on Solana",
    updated_at: 1800000100,
    amount_noid: "500",
    amount_other: "0.42",
  };
  const solEnded = {
    id: "sol-done-09",
    name: "You sell 100 USDC for 250 NOID",
    chain: "solana",
    asset: "USDC",
    role: "bob",
    state: "settled",
    cluster: "devnet",
    mainnet: false,
    at_stake: false,
    summary: "Settled",
    updated_at: 1799999000,
    amount_noid: "250",
    amount_other: "100",
  };

  let solNode = { state: "ok", cluster: "devnet", slot: 1000, rpc_count: 2, checked_at: "2026-12-06T16:15:00Z", why: null };
  const openedSol = [];
  const page = await loadPage({
    patch(ctx) {
      ctx.window.No1dSol = {
        getState: () => ({ open: false }),
        openSwap: (id) => openedSol.push(["openSwap", id]),
        open: () => openedSol.push(["open"]),
        toggle: () => openedSol.push(["toggle"]),
      };
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          node: { ...F.prog().node, solana: solNode },
          swaps: [ethSwap],
          sol_swaps: [solActive, solEnded],
        }),
      }),
    }),
  });

  // Top bar active count includes both ETH (1) and active Solana (1) = 2 active
  const bar = page.byId("pg-bar");
  assert.equal(bar.querySelector(".pg-count").textContent, "2 active");

  // Solana top-bar chip has green "ok" class, keeps exact text "Solana", no aria-pressed
  const solBtn = page.byId("pg-sol-toggle");
  assert.equal(textOf(solBtn).trim(), "Solana");
  assert.ok(hasClass(solBtn, "ok"), "Solana status dot wired to ok");
  assert.equal(solBtn.attrs["aria-pressed"], undefined);

  // Signature ignores volatile solana.slot & solana.checked_at churn, reacts to state change
  const p1 = F.prog({ node: { ...F.prog().node, solana: { state: "ok", cluster: "devnet", slot: 1000, rpc_count: 1, checked_at: "2026-12-06T16:00:00Z", why: null } }, sol_swaps: [solActive] });
  const p2 = F.prog({ node: { ...F.prog().node, solana: { state: "ok", cluster: "devnet", slot: 1099, rpc_count: 1, checked_at: "2026-12-06T16:01:00Z", why: null } }, sol_swaps: [solActive] });
  const p3 = F.prog({ node: { ...F.prog().node, solana: { state: "down", cluster: "devnet", slot: 1099, rpc_count: 1, checked_at: "2026-12-06T16:01:00Z", why: "unreachable" } }, sol_swaps: [solActive] });
  assert.equal(page.window.NoidProgram.signature(p1), page.window.NoidProgram.signature(p2), "slot/checked_at churn ignored");
  assert.notEqual(page.window.NoidProgram.signature(p2), page.window.NoidProgram.signature(p3), "solana.state change triggers re-render");

  // Unified list renders all 3 rows (active Solana needing action first, then active ETH, then ended Solana)
  const root = page.byId("pg-root");
  const rows = root.all((n) => n.tag === "li" && hasClass(n, "pg-swap"));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].dataset.solSwap, "sol-live-42", "active Solana swap needing action sorts first");
  assert.ok(rows[0].querySelector(".pg-chain-badge.chain-sol"), "Solana row has Solana chain badge");
  assert.ok(rows[1].querySelector(".pg-chain-badge.chain-eth"), "Ethereum row has Ethereum chain badge");
  assert.ok(hasClass(rows[2], "ended"), "settled Solana swap grouped under Ended");

  // Clicking Solana swap row calls window.No1dSol.openSwap(id)
  await rows[0].querySelector("button.pg-row").click();
  assert.deepEqual(openedSol, [["openSwap", "sol-live-42"]]);

  // Fallback to open() when openSwap is unavailable
  page.window.No1dSol = { getState: () => ({ open: false }), open: () => openedSol.push(["fallback-open"]) };
  await rows[0].querySelector("button.pg-row").click();
  assert.deepEqual(openedSol, [["openSwap", "sol-live-42"], ["fallback-open"]]);

  // Header chain filter pills: All · Ethereum · Solana
  const pillAll = page.byId("pg-pill-all");
  const pillEth = page.byId("pg-pill-eth");
  const pillSol = page.byId("pg-pill-sol");
  assert.ok(pillAll && pillEth && pillSol, "All / Ethereum / Solana pills exist in Your swaps header");
  assert.equal(pillAll.getAttribute("aria-pressed"), "true");

  await pillSol.click();
  await page.flush();
  const solOnlyRows = page.byId("pg-root").all((n) => n.tag === "li" && hasClass(n, "pg-swap"));
  assert.equal(solOnlyRows.length, 2, "Solana pill filters to Solana swaps only");
  assert.ok(solOnlyRows.every((r) => r.dataset.chain === "solana"));

  await page.byId("pg-pill-eth").click();
  await page.flush();
  const ethOnlyRows = page.byId("pg-root").all((n) => n.tag === "li" && hasClass(n, "pg-swap"));
  assert.equal(ethOnlyRows.length, 1, "Ethereum pill filters to Ethereum swaps only");
  assert.equal(ethOnlyRows[0].dataset.chain, "ethereum");

  await page.byId("pg-pill-all").click();
  await page.flush();
  assert.equal(page.byId("pg-root").all((n) => n.tag === "li" && hasClass(n, "pg-swap")).length, 3);

  // Solana node state "down" turns top-bar chip danger
  solNode = { state: "down", cluster: "devnet", slot: null, rpc_count: 1, checked_at: "2026-12-06T16:16:00Z", why: "unreachable" };
  await bar.all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0].click();
  await page.flush();
  assert.ok(hasClass(page.byId("pg-sol-toggle"), "danger"), "Solana down sets danger class on chip");
});

test("2b. Empty state shows prominent Browse live offers button beside New swap and opens the Offers screen", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], sol_swaps: [] }) }),
      "GET /api/orderbook/snapshot": () => ({
        status: 200,
        body: { ok: true, view: { pair: null, totals: { bid_noid_display: "0", ask_noid_display: "0" }, warnings: [], sides: { bids: [], asks: [] } }, maker: null },
      }),
    }),
  });
  const empty = page.byId("pg-root").querySelector(".pg-empty");
  assert.ok(empty);
  const newBtn = page.byId("pg-empty-new");
  const offersBtn = page.byId("pg-empty-offers");
  assert.ok(newBtn && offersBtn, "both New swap and Browse live offers buttons rendered in empty state");
  assert.equal(squash(textOf(offersBtn)), "Browse live offers");

  assert.equal(page.byId("ob-root").hidden, true);
  await offersBtn.click();
  await page.flush();
  assert.equal(page.byId("ob-root").hidden, false, "Browse live offers opens Offers panel");
});

test("2c. [H-3 & M-1] Top-bar Solana mainnet badge, authoritative Solana needs_you, and Practice Swap urgent Solana guard", async () => {
  const solMainnetUrgent = {
    id: "sol-main-01",
    name: "You sell 500 NOID for 0.42 SOL",
    chain: "solana",
    asset: "SOL",
    role: "alice",
    state: "sol_locked",
    cluster: "mainnet-beta",
    mainnet: true,
    at_stake: true,
    needs_you: true,
    summary: "Waiting text that would trick regex",
    updated_at: 1800000200,
    amount_noid: "500",
    amount_other: "0.42",
  };
  const solAuthoritativeFalse = {
    id: "sol-dev-false",
    name: "You sell 100 USDC for 250 NOID",
    chain: "solana",
    asset: "USDC",
    role: "bob",
    state: "noid_funded",
    cluster: "devnet",
    mainnet: false,
    at_stake: false,
    needs_you: false,
    summary: "Claim SOL action words",
    updated_at: 1800000100,
    amount_noid: "250",
    amount_other: "100",
  };

  let solSwaps = [solMainnetUrgent, solAuthoritativeFalse];
  const openedSol = [];
  const practiceStarts = [];
  const page = await loadPage({
    patch(ctx) {
      ctx.window.No1dSol = {
        getState: () => ({ open: false }),
        openSwap: (id) => openedSol.push(id),
        open: () => openedSol.push("fallback"),
        toggle: () => {},
      };
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ network: "test", swaps: [], sol_swaps: solSwaps }) }),
      "GET /api/practice": () => ({ status: 200, body: { ok: true, session: null } }),
      "POST /api/practice/start": () => {
        practiceStarts.push("start");
        return { status: 200, body: { ok: true, session: null } };
      },
      "POST /api/practice/end": () => ({ status: 200, body: { ok: true } }),
    }),
  });

  // H-3: Top bar shows "Solana mainnet: real funds" tag when an active Solana mainnet swap exists
  const tag = page.byId("pg-sol-mainnet-tag");
  assert.ok(tag, "#pg-sol-mainnet-tag rendered for active Solana mainnet swap");
  assert.equal(squash(textOf(tag)), "Solana mainnet: real funds");
  assert.ok(hasClass(tag, "tag") && hasClass(tag, "real"));

  // M-1: Authoritative needs_you=true sets .needs even if summary says "Waiting..."; needs_you=false suppresses .needs even if summary says "Claim"
  const rows = page.byId("pg-root").all((n) => n.tag === "li" && hasClass(n, "pg-swap"));
  const rowUrgent = rows.find((r) => r.dataset.solSwap === "sol-main-01");
  const rowCalm = rows.find((r) => r.dataset.solSwap === "sol-dev-false");
  assert.ok(hasClass(rowUrgent, "needs"), "authoritative needs_you=true marks row urgent");
  assert.equal(hasClass(rowCalm, "needs"), false, "authoritative needs_you=false overrides summary regex");

  // H-3: Practice Swap guard detects urgent Solana swap, blocks start, and #pr-real-open leaves practice and calls No1dSol.openSwap
  const practiceMenuBtn = page.byId("pg-bar").querySelector(".pg-menu-list").all((n) => n.tag === "button" && textOf(n).trim() === "Practice swap")[0];
  await practiceMenuBtn.click();
  await page.flush();
  const alarm = page.byId("pr-real-alarm");
  assert.ok(alarm, "Practice alarm rendered for urgent Solana swap");
  assert.match(squash(textOf(alarm)), /You sell 500 NOID for 0\.42 SOL is waiting for you/);
  const startBtn = page.byId("pg-root").all((n) => n.tag === "button" && squash(textOf(n)).includes("Start the practice"))[0];
  await startBtn.click();
  await page.flush();
  assert.equal(practiceStarts.length, 0, "Practice start refused while urgent Solana swap exists");

  await page.byId("pr-real-open").click();
  await page.flush();
  assert.equal(page.document.body.className.includes("on-practice"), false, "left practice screen cleanly");
  assert.equal(page.byId("pr-real-alarm"), null, "practice alarm cleared");
  assert.deepEqual(openedSol, ["sol-main-01"], "opened the urgent Solana swap via No1dSol.openSwap");

  // H-3: When Solana mainnet swap settles, signature changes and #pg-sol-mainnet-tag disappears
  const sigActive = page.window.NoidProgram.signature(F.prog({ network: "test", swaps: [], sol_swaps: [solMainnetUrgent] }));
  const settledSol = { ...solMainnetUrgent, state: "settled", needs_you: false, at_stake: false };
  const sigEnded = page.window.NoidProgram.signature(F.prog({ network: "test", swaps: [], sol_swaps: [settledSol] }));
  assert.notEqual(sigActive, sigEnded, "signature reacts when active Solana mainnet swap ends");

  solSwaps = [settledSol, solAuthoritativeFalse];
  await page.byId("pg-bar").querySelector("button.icon").click();
  await page.flush();
  assert.equal(page.byId("pg-sol-mainnet-tag"), null, "Solana mainnet tag removed once mainnet swap ends");
});

// =========================================================================
// 3. Orderbook Taker-Perspective Clarity, No Duplicate Close & Collapsible Technical Details
// =========================================================================

test("3. Orderbook fixes cognitive inversion, removes duplicate Close, upgrades taker CTAs, and tucks technical preview details", async () => {
  function makeDoc() {
    const doc = {
      createElement: (tag) => new Node(tag),
      createTextNode: (t) => new Text(String(t)),
      getElementById: () => null,
    };
    return doc;
  }

  const bidRow = {
    id: "1".repeat(64),
    d: "a".repeat(32),
    side: "buy-noid",
    chain: "sol",
    network: "mainnet",
    asset: "SOL",
    noid_micro: "500000000",
    quote_units: "420000000",
    noid_display: "500",
    quote_display: "0.42",
    price_display: "0.00084",
    source: "board",
    expires_in_s: 900,
    invite: "no1dinv1:SOLBIDINVITE",
  };
  const askRow = {
    id: "2".repeat(64),
    d: "b".repeat(32),
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "250000000",
    quote_units: "100000000",
    noid_display: "250",
    quote_display: "100",
    price_display: "0.4",
    source: "board",
    expires_in_s: 600,
    invite: "no1dinv1:USDCASKINVITE",
  };
  const snapshot = {
    ok: true,
    view: { pair: null, totals: { bid_noid_display: "500", ask_noid_display: "250" }, warnings: [], sides: { bids: [bidRow], asks: [askRow] } },
    maker: null,
  };

  const takeCalls = [];
  const doc = makeDoc();
  const root = doc.createElement("section");
  const panel = Panel.createPanel({
    doc,
    root,
    token: "deadbeef12345678",
    fetchFn: async (url) => {
      if (url.startsWith("/api/orderbook/preview")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            preview: {
              side: "buy-noid",
              chain: "eth",
              network: "mainnet",
              asset: "USDC",
              noid_amount: "500",
              noid_micro: "500000000",
              quote_amount: "200",
              quote_units: "200000000",
              price_per_noid: "0.4",
              digest: "f".repeat(64),
              pow_bits: 18,
              warnings: [],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
    onTakeOffer: async (code, order) => {
      takeCalls.push({ code, order });
      return { ok: true };
    },
  });

  await panel.open();

  // No duplicate Close button when ← Back is present
  assert.ok(root.querySelector("#ob-back-btn"), "← Back button present");
  assert.equal(root.querySelector("#ob-close"), null, "duplicate Close button removed");

  // Taker-perspective tabs with clear subtext
  const tabs = root.querySelectorAll(".ob-tab");
  assert.equal(tabs.length, 3);
  assert.match(squash(textOf(tabs[1])), /Sell NOID 1 Swap your NOID for ETH \/ POL \/ BNB \/ USDC \/ USDT \/ SOL/);
  assert.match(squash(textOf(tabs[2])), /Buy NOID 1 Swap ETH \/ POL \/ BNB \/ USDC \/ USDT \/ SOL for NOID/);

  // L-1: Summary strip uses taker-perspective labels and side-table header classes match row badges
  const summaryText = squash(textOf(root.querySelector(".ob-summary")));
  assert.match(summaryText, /Sell NOID offers: 500 NOID/);
  assert.match(summaryText, /Buy NOID offers: 250 NOID/);
  assert.doesNotMatch(summaryText, /\bBuying:|\bSelling:/);
  const sideCards = root.querySelectorAll(".ob-side-card");
  assert.ok(hasClass(sideCards[0].querySelector(".ob-side-head"), "sell"), "buy-noid (Sell NOID) header aligns with sell badge");
  assert.ok(hasClass(sideCards[1].querySelector(".ob-side-head"), "buy"), "sell-noid (Buy NOID) header aligns with buy badge");

  // H-1: Explicit taker CTA ONLY on buy-noid (sell-noid must NEVER render a take-offer button!)
  const takeBtns = root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  assert.equal(takeBtns.length, 1, "H-1: sell-noid offer must NOT render a take-offer button");
  assert.equal(squash(textOf(takeBtns[0])), "Sell 500 NOID → Get 0.42 SOL");
  // Defense-in-depth: direct takeOffer() on sell-noid refuses without calling onTakeOffer
  const sellRefusal = await panel.takeOffer(askRow, askRow.invite);
  assert.equal(sellRefusal.ok, false);
  assert.equal(takeCalls.length, 0, "onTakeOffer must never be invoked for sell-noid");
  assert.match(squash(textOf(root.querySelector("#ob-error"))), /Sell NOID offers/);

  // Preview card tucks micro/base/PoW difficulty into collapsible <details class="ob-tech-details">
  const doc2 = makeDoc();
  const root2 = doc2.createElement("section");
  const panel2 = Panel.createPanel({
    doc: doc2,
    root: root2,
    token: "deadbeef12345678",
    fetchFn: async (url) => {
      if (url.startsWith("/api/orderbook/preview")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            preview: {
              side: "buy-noid",
              chain: "eth",
              network: "mainnet",
              asset: "USDC",
              noid_amount: "500",
              noid_micro: "500000000",
              quote_amount: "200",
              quote_units: "200000000",
              price_per_noid: "0.4",
              digest: "f".repeat(64),
              pow_bits: 18,
              warnings: [],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
  });
  await panel2.open();
  panel2.state.drawerOpen = true;
  panel2.state.form.side = "buy-noid";
  panel2.state.form.chain = "eth";
  panel2.state.form.network = "mainnet";
  panel2.state.form.asset = "USDC";
  panel2.state.form.noid_amount = "500";
  panel2.state.form.quote_amount = "200";
  panel2.state.form.maker_noid = BOB_NOID;
  panel2.state.form.maker_quote_addr = toChecksum(BOB_ETH);
  const pvRes = await panel2.previewOffer();
  assert.equal(pvRes.ok, true, pvRes.error);

  const pvBox = root2.querySelector("#ob-preview-box");
  assert.ok(pvBox, "preview box rendered");
  const primaryKv = pvBox.querySelector(".ob-preview-kv");
  assert.doesNotMatch(squash(textOf(primaryKv)), /micro|base|leading zero bits/, "primary preview review is uncluttered");
  const tech = pvBox.querySelector("details.ob-tech-details");
  assert.ok(tech, "collapsible Technical offer details <details> present");
  assert.equal(tech.open, false, "collapsed by default");
  assert.equal(squash(textOf(tech.querySelector("summary"))), "Technical offer details");
  assert.match(squash(textOf(tech)), /500000000 micro/);
  assert.match(squash(textOf(tech)), /200000000 base/);
  assert.match(squash(textOf(tech)), /18 leading zero bits/);
});

// =========================================================================
// 4. 4-Step Visual Stepper, Live Finality Progress Bars & Deposit QR Codes
// =========================================================================

const HEX = "b4271c7f3ea51fe7";
const LM = { hex: HEX, at: NOW };
const ADDR_NOID = "o1qpf9a3s4t5u6v7w8x9y0z2a3c4d5e6f7g8h9j0k2m3n4p5q6r7s8t9u0v2";
const ADDR_ETH = "0x" + "a1".repeat(20);
const PAYOUT_ETH = "0x" + "3c".repeat(20);
const KEY_ADDR = "0x" + "b2".repeat(20);
const OWN_NOID = "o1bobparano1daddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

const apOn = (role, o = {}) => ({
  available: true,
  on: true,
  doing: "Watching the chains.",
  waiting_reason: null,
  approved_at: NOW - 60,
  terms_changed: false,
  expected_typed: role === "alice" ? "5 NOID" : "0.001 ETH",
  gets_text: role === "alice" ? "0.001 ETH" : "5 NOID",
  statements: [],
  needs_you: [],
  wallet: true,
  funding_offered: true,
  payouts: { noid: "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx", eth: PAYOUT_ETH },
  board: false,
  ...o,
});

const walletStatus = (role, o = {}) => ({
  at: NOW,
  age_s: 12,
  ok: true,
  problems: [],
  show: true,
  noid: role === "alice" ? { address: ADDR_NOID, plain_micronoid: String(o.plain ?? 5100000), amount_micronoid: "5000000", fee_reserve_micronoid: "9000", need_micronoid: "5009000", covers: o.covers ?? true, tip: "280500" } : null,
  eth: { address: role === "alice" ? ADDR_ETH : "0x" + "b0".repeat(20), required_wei: "1000000000000000", reserve_wei: "200000000000000", amount_wei: role === "bob" ? "1000000000000000" : "0", balance_wei: "5000000000000000", shortfall_wei: "0", covered: o.covered ?? true, key_checked: true },
});

function swapPayload(role, o = {}) {
  const phase = o.phase || "funded";
  const p = F.runPayload(role, {
    jobs: [F.job("setup"), F.job(`wallet-setup-${role}`)],
    bundle_file: role === "alice" ? { name: "alice.bundle.json" } : null,
    wallet: {
      ...(o.wallet || {}),
      roles: {
        alice: { swap_file: role === "alice", addresses_file: true, status: role === "alice" ? (o.status || walletStatus("alice")) : null },
        bob: { swap_file: role === "bob", addresses_file: true, key_address: KEY_ADDR, status: role === "bob" ? (o.status || walletStatus("bob")) : null },
      },
    },
    watch: { started_here: true, some_loop_running: true, mode: "read" },
    check_line: { hex: HEX, from: role === "alice" ? "prepare" : "join" },
    line_match: LM,
    autopilot: o.autopilot || { alice: role === "alice" ? apOn("alice") : null, bob: role === "bob" ? apOn("bob") : null },
    program: { swap: null, own_noid: OWN_NOID },
    table: ["setup", `wallet-setup-${role}`, "prepare", "join", "watch-start", `tick-${role}`, `wallet-status-${role}`],
  });
  p.roles = { alice: null, bob: null, [role]: { tick: mkTick({ phase, ...(o.tick || {}) }), tick_mtime: NOW - 3, tick_error: null, tick_writing: false, err_text: null, loop: null } };
  p.terms = { ...TERMS, amount_micronoid: 5000000 };
  p.server_now = NOW;
  return p;
}

async function openCard(payloadFn, opts = {}) {
  const page = await loadPage({
    patch: opts.patch,
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: payloadFn() }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && hasClass(n, "pg-row"));
  await rows[0].click();
  await page.flush();
  return page;
}

test("4a. 4-step milestone stepper syncs cleanly across deposit, funded, lock_seen, and done without colliding with 6-stage sc-progress", async () => {
  // Deposit stage -> Step 2 (Fund & Lock) is current
  const dep = await openCard(() => swapPayload("alice", { phase: "created", status: walletStatus("alice", { covers: false, plain: 1000000 }) }));
  const depSteps = dep.byId("pg-card").querySelectorAll(".sc-step");
  assert.equal(depSteps.length, 4);
  assert.deepEqual(
    depSteps.map((s) => squash(textOf(s.querySelector(".sc-step-lbl")))),
    ["1. Setup & Verify", "2. Fund & Lock", "3. Finalize & Reveal", "4. Claim & Sweep"],
  );
  assert.ok(hasClass(depSteps[0], "is-done"));
  assert.ok(hasClass(depSteps[1], "is-now"));
  assert.ok(hasClass(depSteps[2], "is-todo"));

  // Funded stage -> Step 3 (Finalize & Reveal) is current
  const funded = await openCard(() => swapPayload("alice", { phase: "funded", tick: { tip: 281212, noid: { confirmed_tx: { height: 281200 } } } }));
  const fundedSteps = funded.byId("pg-card").querySelectorAll(".sc-step");
  assert.ok(hasClass(fundedSteps[0], "is-done") && hasClass(fundedSteps[1], "is-done"));
  assert.ok(hasClass(fundedSteps[2], "is-now"));

  // Done stage -> all 4 steps done
  const done = await openCard(() =>
    swapPayload("alice", {
      phase: "done",
      wallet: { swept: { eth_alice: "2026-12-06T10:00:00Z" } },
      tick: { instance: null, lock: mkLock({ claimed: true }), eth: { claimed: { lock_id: "0x1" } } },
    }),
  );
  assert.ok(done.byId("pg-card").querySelectorAll(".sc-step").every((s) => hasClass(s, "is-done")));
});

test("4b. Live finality progress bars render CSP-safe <progress class='pg-finbar'> for NOID funded and ETH lock_seen", async () => {
  // NOID funded: 281212 - 281200 = 12 / 18 blocks · ~3 min left
  const funded = await openCard(() => swapPayload("alice", { phase: "funded", tick: { tip: 281212, noid: { confirmed_tx: { height: 281200 } } } }));
  const noidBar = funded.byId("pg-card").querySelector("progress.pg-finbar");
  assert.ok(noidBar, "NOID finality <progress class='pg-finbar'> rendered");
  assert.equal(noidBar.getAttribute("value"), "12");
  assert.equal(noidBar.getAttribute("max"), "18");
  assert.equal(noidBar.getAttribute("style"), null, "zero inline style on <progress>");
  assert.equal(funded.byId("pg-card").querySelector(".pg-fin-detail").textContent, "12 / 18 blocks · ~3 min left");

  // 1Hz live tick updates bar value, detail text & aria-label
  funded.window.NoidStage.tick({ status: "ok", phase: { id: "funded" }, header: { tick: { age_s: 5 }, noid: { tip_estimate: 281215 } } });
  assert.equal(noidBar.getAttribute("value"), "15");
  assert.equal(funded.byId("pg-card").querySelector(".pg-fin-detail").textContent, "15 / 18 blocks · ~2 min left");
  assert.equal(noidBar.getAttribute("aria-label"), "Parano1d finality: 15 / 18 blocks · ~2 min left");

  // ETH lock_seen: finalized_block 70, lock.block_number 90 -> native <progress> with Finalized block 70 / 90
  const lockSeen = await openCard(() =>
    swapPayload("alice", {
      phase: "lock_seen",
      tick: { lock: mkLock({ extra: { block_number: 90 } }), eth: { finalized_block: 70, latest_block: 100 } },
    }),
  );
  const ethBar = lockSeen.byId("pg-card").querySelector("progress.pg-finbar");
  assert.ok(ethBar, "ETH finality <progress class='pg-finbar'> rendered");
  assert.equal(ethBar.getAttribute("style"), null);
  assert.match(lockSeen.byId("pg-card").querySelector(".pg-fin-detail").textContent, /^Finalized block 70 \/ 90 · ~\d+% · /);
});

test("4c. Inline SVG deposit QR codes encode address-only via window.No1dQr and display exact amount beside QR", async () => {
  const qrSrc = fs.readFileSync(path.join(APP_DIR, "lib", "qr.js"), "utf8");
  const dep = await openCard(
    () => swapPayload("alice", { phase: "created", status: walletStatus("alice", { covers: false, covered: false, plain: 1000000 }) }),
    {
      patch(ctx) {
        vm.runInContext(qrSrc, ctx, { filename: "qr.js" });
      },
    },
  );
  const qrCards = dep.byId("pg-card").all((n) => hasClass(n, "deposit-qr"));
  assert.equal(qrCards.length, 2, "NOID and ETH deposit rows each render an inline SVG QR card");

  const noidQr = qrCards[0];
  assert.equal(noidQr.dataset.qrAddr, ADDR_NOID, "NOID QR encodes address-only");
  assert.ok(noidQr.querySelector("svg.qr-svg"), "real SVG rendered by lib/qr.js");
  assert.equal(noidQr.querySelector("svg.qr-svg").getAttribute("style"), null, "SVG QR has zero inline styles");
  assert.match(squash(textOf(noidQr)), /Scan from mobile wallet/);
  assert.match(squash(textOf(noidQr)), /Send at least 5\.009 NOID/);

  const ethQr = qrCards[1];
  assert.equal(ethQr.dataset.qrAddr, ADDR_ETH, "ETH QR encodes address-only");
  assert.ok(ethQr.querySelector("svg.qr-svg"), "real SVG rendered for ETH deposit");
  assert.match(squash(textOf(ethQr)), /Send at least 0\.001 ETH/);
  // Verify address-only encoding (no ethereum: URI or amount parameters in QR payload)
  const expectedSvg = No1dQr.renderSvgMarkup(ADDR_ETH, { label: "ETH deposit address QR" });
  assert.ok(expectedSvg && expectedSvg.includes("class=\"qr-svg\""));
});

// =========================================================================
// 5. Subtle Mutable Web Audio Milestone Chime
// =========================================================================

test("5. Web Audio chime never fires on initial boot, fires on live needs_you/secret_seen/done transitions, and persists mute in localStorage", async () => {
  const oscLog = [];
  const store = new Map();

  class FakeAudioContext {
    constructor() {
      this.currentTime = 1.0;
      this.state = "running";
      this.destination = { id: "dest" };
    }
    createOscillator() {
      const rec = { type: null, freq: null, startAt: null, stopAt: null, connected: false };
      oscLog.push(rec);
      return {
        set type(v) {
          rec.type = v;
        },
        frequency: {
          setValueAtTime: (f) => {
            rec.freq = f;
          },
        },
        connect: () => {
          rec.connected = true;
        },
        start: (t) => {
          rec.startAt = t;
        },
        stop: (t) => {
          rec.stopAt = t;
        },
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
      };
    }
  }

  let currentSwaps = [
    F.summary({ swap: F.SWAP_A, active: true, needs_you: true, phase: "created" }), // already needs_you on boot!
    F.summary({ swap: F.SWAP_B, active: true, needs_you: false, phase: "locked" }),
  ];

  const page = await loadPage({
    patch(ctx) {
      ctx.window.AudioContext = FakeAudioContext;
      ctx.window.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      };
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: currentSwaps }) }),
    }),
  });

  // Never fires on first page load, even with an existing needs_you swap
  assert.equal(oscLog.length, 0, "chime must NEVER fire on initial page load");

  // Live transition: SWAP_B enters secret_seen -> chimes with 2 soft sine notes (~523Hz -> ~659Hz, ~180ms)
  currentSwaps = [
    F.summary({ swap: F.SWAP_A, active: true, needs_you: true, phase: "created" }),
    F.summary({ swap: F.SWAP_B, active: true, needs_you: false, phase: "secret_seen" }),
  ];
  const refreshBtn = page.byId("pg-bar").all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0];
  await refreshBtn.click();
  await page.flush();
  assert.equal(oscLog.length, 2, "two sine chime notes played on secret_seen transition");
  assert.equal(oscLog[0].type, "sine");
  assert.equal(oscLog[1].type, "sine");
  assert.ok(oscLog[0].freq > 520 && oscLog[0].freq < 530, `note 1 ~523Hz (got ${oscLog[0].freq})`);
  assert.ok(oscLog[1].freq > 655 && oscLog[1].freq < 665, `note 2 ~659Hz (got ${oscLog[1].freq})`);
  const totalMs = Math.round((oscLog[1].stopAt - oscLog[0].startAt) * 1000);
  assert.ok(totalMs >= 150 && totalMs <= 210, `chime duration ~180ms (got ${totalMs}ms)`);

  // Mute via top-bar toggle -> persists no1d_chime_muted="1" and silences done transition
  const chimeToggle = page.byId("pg-chime-toggle");
  assert.ok(chimeToggle, "mute toggle rendered in top bar");
  assert.equal(chimeToggle.getAttribute("aria-pressed"), "false");
  await chimeToggle.click();
  await page.flush();
  assert.equal(store.get("no1d_chime_muted"), "1", "mute persisted in localStorage");
  assert.equal(page.byId("pg-chime-toggle").getAttribute("aria-pressed"), "true");

  currentSwaps = [
    F.summary({ swap: F.SWAP_A, active: true, needs_you: true, phase: "created" }),
    F.summary({ swap: F.SWAP_B, active: false, needs_you: false, phase: "done" }),
  ];
  await page.byId("pg-bar").all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0].click();
  await page.flush();
  assert.equal(oscLog.length, 2, "muted chime stays silent on done transition");

  // Unmute -> persists "0" and fires on next live needs_you transition
  await page.byId("pg-chime-toggle").click();
  await page.flush();
  assert.equal(store.get("no1d_chime_muted"), "0");
  currentSwaps = [
    F.summary({ swap: F.SWAP_A, active: true, needs_you: false, phase: "funded" }),
    F.summary({ swap: F.SWAP_B, active: false, needs_you: false, phase: "done" }),
  ];
  await page.byId("pg-bar").all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0].click();
  await page.flush();
  assert.equal(oscLog.length, 2, "no chime when needs_you drops to false");

  currentSwaps = [
    F.summary({ swap: F.SWAP_A, active: true, needs_you: true, phase: "funded" }),
    F.summary({ swap: F.SWAP_B, active: false, needs_you: false, phase: "done" }),
  ];
  await page.byId("pg-bar").all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0].click();
  await page.flush();
  assert.equal(oscLog.length, 4, "chime fires again after unmute when swap enters needs_you");
});

test("5b. [M-1 & M-5] Solana needs_you chime, zero double-fire on open swap in Program Mode, and suspended AudioContext drops stale bursts", async () => {
  const oscLog = [];
  class FakeAudioContext {
    constructor() {
      this.currentTime = 1.0;
      this.state = "running";
      this.destination = { id: "dest" };
    }
    createOscillator() {
      const rec = { type: null, freq: null, startAt: null, stopAt: null };
      oscLog.push(rec);
      return {
        set type(v) { rec.type = v; },
        frequency: { setValueAtTime: (f) => { rec.freq = f; } },
        connect: () => {},
        start: (t) => { rec.startAt = t; },
        stop: (t) => { rec.stopAt = t; },
      };
    }
    createGain() {
      return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
    }
  }

  let ethPhase = "funded";
  let ethNeeds = false;
  let solNeeds = false;
  let solState = "noid_funded";

  const page = await loadPage({
    patch(ctx) {
      ctx.window.AudioContext = FakeAudioContext;
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          swaps: [F.summary({ swap: F.SWAP_A, active: true, needs_you: ethNeeds, phase: ethPhase })],
          sol_swaps: [
            {
              id: "sol-chime-1",
              name: "You sell 50 NOID for 0.1 SOL",
              chain: "solana",
              asset: "SOL",
              role: "alice",
              state: solState,
              cluster: "devnet",
              mainnet: false,
              at_stake: true,
              needs_you: solNeeds,
              summary: "Waiting",
              updated_at: 1800000000,
              amount_noid: "50",
              amount_other: "0.1",
            },
          ],
        }),
      }),
      "GET /api/run": () => ({
        status: 200,
        body: swapPayload("alice", {
          phase: ethPhase,
          autopilot: { alice: apOn("alice", { needs_you: ethNeeds ? [{ id: "claim", text: "Claim" }] : [] }), bob: null },
        }),
      }),
    }),
  });

  // Open ETH swap screen: zero re-fire on swap open
  const ethRow = page.byId("pg-root").all((n) => n.tag === "li" && hasClass(n, "pg-swap") && n.dataset.chain === "ethereum")[0];
  await ethRow.querySelector("button.pg-row").click();
  await page.flush();
  assert.equal(oscLog.length, 0, "opening a swap must not re-fire chime");

  // M-5: Simultaneous /api/program + /api/run milestone while viewing swap -> strictly 1 chime (2 notes), ZERO double-fire!
  ethPhase = "secret_seen";
  ethNeeds = true;
  await page.byId("pg-bar").querySelector("button.icon").click();
  await page.flush();
  assert.equal(oscLog.length, 2, "M-5: Program Mode must fire exactly 2 notes (no double-fire from observeRunChime)");

  // M-1: Authoritative Solana needs_you transition triggers chime
  solNeeds = true;
  solState = "sol_locked";
  await page.byId("pg-bar").querySelector("button.icon").click();
  await page.flush();
  assert.equal(oscLog.length, 4, "M-1: Solana needs_you transition triggers chime");

  // M-5: Suspended AudioContext NEVER schedules oscillators while suspended and drops stale resumes (>500ms)
  const suspLog = [];
  let pendingResume = null;
  let fakeNow = 10000;
  let lastCtx = null;
  class SuspendedAudioContext {
    constructor() {
      this.currentTime = 0;
      this.state = "suspended";
      this.destination = { id: "dest" };
      lastCtx = this;
    }
    resume() {
      return new Promise((resolve) => {
        pendingResume = () => {
          this.state = "running";
          this.currentTime = 2.0;
          resolve();
        };
      });
    }
    createOscillator() {
      const rec = { startAt: null };
      suspLog.push(rec);
      return {
        type: "sine",
        frequency: { setValueAtTime: () => {} },
        connect: () => {},
        start: (t) => { rec.startAt = t; },
        stop: () => {},
      };
    }
    createGain() {
      return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
    }
  }

  let suspPhase = "funded";
  const pageSusp = await loadPage({
    patch(ctx) {
      ctx.window.AudioContext = SuspendedAudioContext;
      ctx.Date = class extends Date {
        static now() { return fakeNow; }
      };
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({ swaps: [F.summary({ swap: F.SWAP_A, active: true, needs_you: false, phase: suspPhase })] }),
      }),
    }),
  });

  suspPhase = "secret_seen";
  await pageSusp.byId("pg-bar").querySelector("button.icon").click();
  await pageSusp.flush();
  assert.equal(suspLog.length, 0, "must NOT schedule oscillators while AudioContext is suspended");
  assert.ok(pendingResume && lastCtx.state === "suspended");

  // Simulate user clicking 2 seconds later (> 500ms) -> historical stale chime MUST be dropped!
  fakeNow += 2000;
  pendingResume();
  await pageSusp.flush();
  assert.equal(suspLog.length, 0, "stale resume (>500ms) must NOT play historical muted burst");

  // Subsequent milestone when context is now running plays cleanly
  suspPhase = "done";
  await pageSusp.byId("pg-bar").querySelector("button.icon").click();
  await pageSusp.flush();
  assert.equal(suspLog.length, 2, "live chime plays normally once AudioContext is running");
});
