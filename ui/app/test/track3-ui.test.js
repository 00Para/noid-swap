"use strict";
/**
 * Track 3C-Frontend test suite:
 *   - Orderbook Auto-handover mint badge, explicit pre-handshake terms review (#ob-handover-review),
 *     manual file mode fallback, H-1 sell-noid guard, bait-and-switch rejection, live polling card
 *     (#ob-handover-card), grouped 16-digit #ob-handover-checkline, #ob-handover-open-swap-btn
 *     (EVM + Solana operator.js routing), cancel handshake & zero dangling timers.
 *   - Solana offer opt-in enable_handover toggle (#sol-offer-handover-<id>) and #sol-inspector
 *     verified check-line pill (#sol-handover-verified-pill).
 *   - EVM stagecard.js verified check-line pill (#sc-handover-verified-pill).
 *   - Strict CSP / zero-innerHTML / zero-inline-style / zero-"sol-offers" static audit.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Panel = require("../orderbook-panel");
const inv = require("../lib/invitation");
const { Node, Text, textOf, loadPage, APP } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { makeSettings, BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");
const { NOW, TERMS, mkTick } = require("./helpers");

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const VALID_HPUB = "a".repeat(64);
const OFFER_ID_ETH = "1".repeat(64);
const OFFER_ID_SOL = "2".repeat(64);
const OFFER_ID_LEGACY = "3".repeat(64);
const OFFER_ID_SELL = "4".repeat(64);
const MAIN_ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
const MAIN_ETH_HTLC = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const MAIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SOL_PROG = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";
const BOB_SOL = "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w";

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

function makeFakeTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      active.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => {
      active.delete(id);
    },
    count: () => active.size,
    list: () => [...active.entries()],
    async fireNext() {
      const first = active.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      active.delete(id);
      await entry.fn();
      return true;
    },
  };
}

function makeOrder(over = {}) {
  return {
    id: OFFER_ID_ETH,
    d: "a".repeat(32),
    side: "buy-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    noid_display: "10",
    quote_display: "0.5",
    price_display: "0.05",
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_ETH,
    source: "board",
    expires_in_s: 900,
    note: "",
    invite: "no1dinv1:TESTINVITE_ETH_USDC",
    handover: { v: 1, pub: VALID_HPUB },
    ...over,
  };
}

// ------------------------------------------------------------------ 1. Badge gating, legacy fallback & H-1 sell-noid guard

test("1. Auto-handover badge renders ONLY for valid v1 + 64-hex pub; legacy handover:null routes straight to onTakeOffer; sell-noid NEVER renders take-offer (H-1)", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const ethHandover = makeOrder({ id: OFFER_ID_ETH, d: "1".repeat(32), invite: "no1dinv1:AUTO_ETH", handover: { v: 1, pub: VALID_HPUB } });
  const legacyNull = makeOrder({ id: OFFER_ID_LEGACY, d: "2".repeat(32), invite: "no1dinv1:LEGACY_V04", handover: null });
  const malformedV2 = makeOrder({ id: "5".repeat(64), d: "3".repeat(32), invite: "no1dinv1:BAD_V2", handover: { v: 2, pub: VALID_HPUB } });
  const malformedPub = makeOrder({ id: "6".repeat(64), d: "4".repeat(32), invite: "no1dinv1:BAD_PUB", handover: { v: 1, pub: "ABCDEF" } });
  const sellWithHandover = makeOrder({
    id: OFFER_ID_SELL,
    d: "5".repeat(32),
    side: "sell-noid",
    invite: "no1dinv1:SELL_NOID_CODE",
    handover: { v: 1, pub: VALID_HPUB },
  });

  const takenManual = [];
  const fetchCalls = [];
  const snapshot = {
    ok: true,
    view: {
      pair: null,
      warnings: [],
      sides: {
        bids: [ethHandover, legacyNull, malformedV2, malformedPub],
        asks: [sellWithHandover],
      },
    },
  };

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok123",
    onTakeOffer: async (code, order) => {
      takenManual.push({ code, id: order.id });
      return { ok: true };
    },
    fetchFn: async (url, init) => {
      fetchCalls.push({ url, method: (init && init.method) || "GET" });
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => snapshot };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();

  // L-5: Only buy-noid non-BTC rows with valid v1 + 64-hex pub get .ob-badge.handover (ethHandover ONLY; NOT sellWithHandover!)
  const badges = root.querySelectorAll(".ob-badge.handover");
  assert.equal(badges.length, 1);
  for (const b of badges) {
    assert.equal(squash(textOf(b)), "Auto-handover");
  }

  // Verify legacy, malformed, and sell-noid rows have zero handover badge
  const rowById = (id) => root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === id)[0];
  assert.equal(rowById("1".repeat(32)).querySelectorAll(".ob-badge.handover").length, 1);
  assert.equal(rowById("2".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0);
  assert.equal(rowById("3".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0);
  assert.equal(rowById("4".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0);

  // H-1 + L-5: sell-noid row MUST NEVER render .ob-badge.handover or a take-offer button even when order.handover is valid
  const sellRow = rowById("5".repeat(32));
  assert.equal(sellRow.querySelectorAll(".ob-badge.handover").length, 0);
  assert.equal(sellRow.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer").length, 0);

  // Direct programmatic attempt on sell-noid fails closed without touching /api/orderbook/handover/take
  const sellRes = await panel.openHandoverReview(sellWithHandover, sellWithHandover.invite);
  assert.equal(sellRes.ok, false);
  assert.equal(root.querySelector("#ob-handover-review"), null);

  // Clicking taker CTA on legacy (handover: null) goes straight to onTakeOffer with zero review modal or handover API calls
  const legacyBtn = rowById("2".repeat(32)).all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0];
  assert.ok(legacyBtn);
  await legacyBtn.click();
  assert.deepEqual(takenManual, [{ code: "no1dinv1:LEGACY_V04", id: OFFER_ID_LEGACY }]);
  assert.equal(root.querySelector("#ob-handover-review"), null);
  assert.equal(fetchCalls.some((c) => c.url.includes("/api/orderbook/handover/")), false);

  // Clicking taker CTA on malformed v2 handover also falls back straight to manual onTakeOffer
  const v2Btn = rowById("3".repeat(32)).all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0];
  await v2Btn.click();
  assert.equal(takenManual.length, 2);
  assert.equal(takenManual[1].code, "no1dinv1:BAD_V2");
});

// ------------------------------------------------------------------ 2. Explicit terms review, manual fallback & bait-and-switch protection

test("2. Clicking taker CTA on handover-enabled buy-noid opens #ob-handover-review without sending take; manual fallback & bait-and-switch refusal work cleanly", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const order = makeOrder();
  const manualCalls = [];
  const handoverTakeCalls = [];
  let parseResponse = {
    ok: true,
    fields: {
      v: 2,
      profile: "production",
      contract: MAIN_ERC20_HTLC,
      eth_asset: "USDC",
      eth_token: MAIN_USDC,
      token_amount: "0.5",
      noid_amount: "10",
      bob_noid: BOB_NOID,
      bob_eth: BOB_ETH,
    },
  };

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-review",
    onTakeOffer: async (code, ord) => {
      manualCalls.push({ code, id: ord.id });
      return { ok: true };
    },
    fetchFn: async (url, init) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [order], asks: [] } } }) };
      }
      if (url === "/api/invitation/parse") {
        return { ok: true, status: 200, json: async () => parseResponse };
      }
      if (url === "/api/orderbook/handover/take") {
        handoverTakeCalls.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, session: { offer_id: order.id, state: "waiting_maker" } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();
  const takeBtn = root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0];
  assert.ok(takeBtn);

  // Clicking CTA opens review panel ONLY — MUST NOT send POST /api/orderbook/handover/take!
  await takeBtn.click();
  assert.equal(handoverTakeCalls.length, 0, "MUST NOT auto-start handshake before explicit confirmation click");
  assert.equal(manualCalls.length, 0);

  const review = root.querySelector("#ob-handover-review");
  assert.ok(review, "#ob-handover-review rendered");
  const reviewTxt = squash(textOf(review));
  const reviewCompact = reviewTxt.replace(/\s+/g, "");
  assert.match(reviewTxt, /Confirm Automatic Handshake/);
  assert.match(reviewTxt, /You sell 10 NOID → You receive 0\.5 USDC/);
  assert.match(reviewTxt, /Verified contract/);
  assert.ok(reviewCompact.includes(MAIN_ERC20_HTLC), "shows verified contract address (grouped/readable)");
  assert.ok(reviewCompact.includes(BOB_NOID), "shows counterparty bob_noid (grouped/readable)");
  assert.ok(reviewCompact.includes(BOB_ETH), "shows counterparty bob_sender (grouped/readable)");
  assert.ok(review.querySelectorAll(".ob-addr-grouped").length >= 3, "addresses rendered grouped for readability");
  assert.match(reviewTxt, /Encrypted handshake exchanges swap files automatically over fixed relays — no coins move until you approve\./);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, false);

  // Clicking "Use manual file mode instead" falls back cleanly to onTakeOffer(inviteCode, order)
  await root.querySelector("#ob-handover-manual-btn").click();
  assert.equal(root.querySelector("#ob-handover-review"), null);
  assert.deepEqual(manualCalls, [{ code: order.invite, id: order.id }]);
  assert.equal(handoverTakeCalls.length, 0);

  // Bait-and-switch defense: invite with mismatched bob_eth MUST disable #ob-handover-confirm-btn fail-closed!
  parseResponse = {
    ok: true,
    fields: {
      v: 2,
      profile: "production",
      contract: MAIN_ERC20_HTLC,
      eth_asset: "USDC",
      token_amount: "0.5",
      noid_amount: "10",
      bob_noid: BOB_NOID,
      bob_eth: "0x" + "99".repeat(20),
    },
  };
  await root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0].click();
  const mismatchBtn = root.querySelector("#ob-handover-confirm-btn");
  assert.equal(mismatchBtn.disabled, true, "mismatched counterparty address MUST disable Confirm & Start Handshake");
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /does not match/i);

  // Cancel closes review cleanly
  await root.querySelector("#ob-handover-review-cancel-btn").click();
  assert.equal(root.querySelector("#ob-handover-review"), null);
  assert.equal(handoverTakeCalls.length, 0);
});

// ------------------------------------------------------------------ 3. Full live handshake lifecycle: take -> poll -> verified 16-digit check line -> open swap -> cancel & zero dangling timers

test("3. Handshake lifecycle: Confirm & Start Handshake sends take, polls status, renders grouped 4x4 #ob-handover-checkline ONLY when verified, routes Open swap, cancels cleanly with zero dangling timers", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const timers = makeFakeTimers();
  const order = makeOrder();
  const requests = [];
  const openedSwaps = [];

  const pollQueue = [
    { offer_id: OFFER_ID_ETH, role: "alice", chain_family: "evm", state: "verifying_maker", step_label: "Verifying maker signature", check_line: "a1b2c3d4e5f60718", verified: false, swap_id: null, error: null, updated_at: NOW + 2 },
    { offer_id: OFFER_ID_ETH, role: "alice", chain_family: "evm", state: "exchanging_bundle", step_label: "Exchanging bundle", check_line: "a1b2c3d4e5f60718", verified: false, swap_id: "swap-evm-77", error: null, updated_at: NOW + 4 },
    { offer_id: OFFER_ID_ETH, role: "alice", chain_family: "evm", state: "verified", step_label: "Check line verified ✓", check_line: "a1b2c3d4e5f60718", verified: true, swap_id: "swap-evm-77", error: null, updated_at: NOW + 6 },
  ];

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-live-77",
    handoverPollMs: 2500,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    onTakeOffer: async () => ({ ok: true }),
    onOpenSwap: async (swapId, chainFamily) => {
      openedSwaps.push({ swapId, chainFamily });
      return { ok: true };
    },
    fetchFn: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init.method || "GET", headers: init.headers, cache: init.cache, body });
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [order], asks: [] } } }) };
      }
      if (url === "/api/invitation/parse") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            fields: { v: 2, profile: "production", contract: MAIN_ERC20_HTLC, eth_asset: "USDC", token_amount: "0.5", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: BOB_ETH },
          }),
        };
      }
      if (url === "/api/orderbook/handover/take") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            session: { offer_id: OFFER_ID_ETH, role: "alice", chain_family: "evm", state: "waiting_maker", step_label: "Waiting for maker", check_line: null, verified: false, swap_id: null, error: null, updated_at: NOW },
          }),
        };
      }
      if (url.startsWith("/api/orderbook/handover/status")) {
        const next = pollQueue.shift();
        return { ok: true, status: 200, json: async () => ({ ok: true, sessions: next ? [next] : [] }) };
      }
      if (url === "/api/orderbook/handover/cancel") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            session: { offer_id: body.offer_id, role: "alice", chain_family: "evm", state: "cancelled", step_label: "Cancelled", check_line: null, verified: false, swap_id: null, error: null, updated_at: NOW + 10 },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();
  await root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0].click();
  await root.querySelector("#ob-handover-confirm-btn").click();

  // Verify exact shared contract request body + auth header + cache: "no-store"
  const takeReq = requests.find((r) => r.url === "/api/orderbook/handover/take");
  assert.ok(takeReq);
  assert.equal(takeReq.method, "POST");
  assert.equal(takeReq.cache, "no-store");
  assert.equal(takeReq.headers["x-swap-token"], "tok-live-77");
  assert.deepEqual(takeReq.body, {
    offer_id: OFFER_ID_ETH,
    invite: order.invite,
    chain: "eth",
    asset: "USDC",
    handover_pub: VALID_HPUB,
    handover_v: 1,
    role: "alice",
  });

  // Review closed; live progress card shown; 1 poll timer scheduled at 2500ms
  assert.equal(root.querySelector("#ob-handover-review"), null);
  assert.ok(root.querySelector("#ob-handover-card"));
  assert.equal(squash(textOf(root.querySelector("#ob-handover-state"))), "Waiting for maker");
  assert.equal(root.querySelector("#ob-handover-checkline"), null, "no check line before verified");
  assert.equal(root.querySelector("#ob-handover-open-swap-btn"), null, "no Open swap before verified");
  assert.match(squash(textOf(root.querySelector("#ob-handover-card"))), /Cancelling stops only file exchange; any swap already started stays safe\./);
  assert.equal(timers.count(), 1);
  assert.equal(timers.list()[0][1].ms, 2500);

  // Poll 1: verifying_maker (verified: false even though check_line field was present -> MUST NOT render checkline!)
  await timers.fireNext();
  assert.equal(requests.at(-1).url, `/api/orderbook/handover/status?offer_id=${OFFER_ID_ETH}`);
  assert.equal(squash(textOf(root.querySelector("#ob-handover-state"))), "Verifying maker signature");
  assert.equal(root.querySelector("#ob-handover-checkline"), null, "unverified check_line MUST NOT render");
  assert.equal(timers.count(), 1);

  // Poll 2: exchanging_bundle
  await timers.fireNext();
  assert.equal(squash(textOf(root.querySelector("#ob-handover-state"))), "Exchanging bundle");
  assert.equal(root.querySelector("#ob-handover-open-swap-btn"), null);
  assert.equal(timers.count(), 1);

  // Poll 3: verified === true -> grouped 4x4 check line + Open swap -> ZERO dangling timers!
  await timers.fireNext();
  assert.equal(timers.count(), 0, "terminal verified state MUST stop polling with zero dangling timers");
  assert.equal(squash(textOf(root.querySelector("#ob-handover-state"))), "Check line verified ✓");
  assert.equal(squash(textOf(root.querySelector("#ob-handover-checkline"))), "a1b2 c3d4 e5f6 0718");
  const openBtn = root.querySelector("#ob-handover-open-swap-btn");
  assert.ok(openBtn);
  assert.equal(squash(textOf(openBtn)), "Open swap →");
  await openBtn.click();
  assert.deepEqual(openedSwaps, [{ swapId: "swap-evm-77", chainFamily: "evm" }]);

  // Start a second handshake and cancel it mid-flight -> POST /api/orderbook/handover/cancel + zero dangling timers
  await root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0].click();
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(timers.count(), 1);
  await root.querySelector("#ob-handover-cancel-btn").click();
  assert.equal(timers.count(), 0, "cancel MUST clear poll timer cleanly");
  const cancelReq = requests.find((r) => r.url === "/api/orderbook/handover/cancel");
  assert.deepEqual(cancelReq.body, { offer_id: OFFER_ID_ETH });
  assert.equal(squash(textOf(root.querySelector("#ob-handover-state"))), "Cancelled");

  // Start a third handshake and close the panel -> zero dangling timers!
  await root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0].click();
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(timers.count(), 1);
  panel.close();
  assert.equal(timers.count(), 0, "panel.close() MUST stop active poll timer");
});

// ------------------------------------------------------------------ 4. Full operator.js wiring: Open swap routes EVM to stagecard & Solana to No1dSol.openSwap

test("4. Full page boot via operator.js wires Open swap -> EVM stagecard and Solana No1dSol.openSwap cleanly", async () => {
  const BOB_MAINNET = makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: MAIN_ETH_HTLC, amount_micronoid: "10000000", amount_wei: "1000000000000000", alice_noid: null, alice_eth: null, bob_eth: null });
  const ethCode = inv.encodeCode(BOB_MAINNET, BOB_ETH);
  const ethRow = makeOrder({
    id: OFFER_ID_ETH,
    d: "1".repeat(32),
    chain: "eth",
    network: "mainnet",
    asset: "ETH",
    noid_micro: "10000000",
    quote_units: "1000000000000000",
    noid_display: "10",
    quote_display: "0.001",
    invite: ethCode,
    handover: { v: 1, pub: VALID_HPUB },
  });
  const solRow = makeOrder({
    id: OFFER_ID_SOL,
    d: "2".repeat(32),
    chain: "sol",
    network: "mainnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "500000000",
    noid_display: "10",
    quote_display: "0.5",
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_SOL,
    invite: "no1dinv1:SOL_AUTO_HANDOVER",
    handover: { v: 1, pub: VALID_HPUB },
  });

  const openedSolSwaps = [];
  const runCalls = [];
  const form = { profiles: { production: { chain: 1, max_noid: 20000, max_eth: 1, contract: MAIN_ETH_HTLC } }, roles: ["alice", "bob"] };

  const page = await loadPage({
    patch(ctx) {
      ctx.window.No1dSol = {
        getState: () => ({ open: false }),
        openSwap: async (id) => {
          openedSolSwaps.push(id);
        },
        open: async () => {},
        toggle: async () => {},
      };
      ctx.window.NoidSolPanel = ctx.window.No1dSol;
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form }) }),
      "GET /api/run": (u) => {
        runCalls.push(u);
        const p = F.runPayload("alice", { program: { swap: F.SWAP_A, own_noid: BOB_NOID } });
        p.roles = { alice: { tick: mkTick({ phase: "created" }), tick_mtime: NOW - 2, tick_error: null, tick_writing: false, err_text: null, loop: null }, bob: null };
        p.terms = { ...TERMS, amount_micronoid: 10000000 };
        p.server_now = NOW;
        return { status: 200, body: p };
      },
      "GET /api/orderbook/snapshot": () => ({
        status: 200,
        body: { ok: true, view: { warnings: [], sides: { bids: [ethRow, solRow], asks: [] } } },
      }),
      "POST /api/invitation/parse": (u, b) => {
        if (b.code === "no1dinv1:SOL_AUTO_HANDOVER") {
          return {
            status: 200,
            body: {
              ok: true,
              chain: "solana",
              asset: "SOL",
              network: "mainnet",
              mainnetBlocked: false,
              fields: { v: 3, profile: "sol-mainnet", program: SOL_PROG, noid_amount: "10", sol_amount: "0.5", bob_noid: BOB_NOID, bob_sol: BOB_SOL },
            },
          };
        }
        return { status: 200, body: { ok: true, fields: inv.parseCode(b.code).fields } };
      },
      "POST /api/orderbook/handover/take": (u, b) => ({
        status: 200,
        body: {
          ok: true,
          session: {
            offer_id: b.offer_id,
            role: "alice",
            chain_family: b.chain === "sol" ? "sol" : "evm",
            state: "verified",
            step_label: "Check line verified ✓",
            check_line: "fedcba9876543210",
            verified: true,
            swap_id: b.chain === "sol" ? "sol-handover-99" : F.SWAP_A,
            error: null,
            updated_at: NOW,
          },
        },
      }),
    }),
  });

  // 4a. Solana handover -> Open swap routes to No1dSol.openSwap("sol-handover-99")
  await page.byId("orderbook-toggle").click();
  await page.flush();
  const takeBtns = page.byId("ob-root").all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  assert.equal(takeBtns.length, 2);
  await takeBtns[1].click();
  await page.flush();
  const solRevTxt = squash(textOf(page.byId("ob-handover-review")));
  const solRevCompact = solRevTxt.replace(/\s+/g, "");
  assert.match(solRevTxt, /Verified program/);
  assert.ok(solRevCompact.includes(SOL_PROG), "shows verified Solana program ID");
  assert.ok(solRevCompact.includes(BOB_SOL), "shows counterparty Solana address");
  await page.byId("ob-handover-confirm-btn").click();
  await page.flush();
  assert.equal(squash(textOf(page.byId("ob-handover-checkline"))), "fedc ba98 7654 3210");
  await page.byId("ob-handover-open-swap-btn").click();
  await page.flush();
  assert.deepEqual(openedSolSwaps, ["sol-handover-99"]);
  assert.equal(page.byId("ob-root").hidden, true);

  // 4b. EVM handover -> Open swap routes to EVM stagecard (GET /api/run?swap=F.SWAP_A)
  await page.byId("orderbook-toggle").click();
  await page.flush();
  const takeBtns2 = page.byId("ob-root").all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  await takeBtns2[0].click();
  await page.flush();
  await page.byId("ob-handover-confirm-btn").click();
  await page.flush();
  await page.byId("ob-handover-open-swap-btn").click();
  await page.flush();
  assert.equal(page.byId("ob-root").hidden, true);
  assert.ok(runCalls.some((u) => u.includes(F.SWAP_A)), "EVM Open swap loaded the swap stagecard");
});

// ------------------------------------------------------------------ 5. Solana offer enable_handover toggle & #sol-inspector verified pill

test("5. Solana offer opt-in enable_handover checkbox defaults checked, toggles cleanly in POST /api/sol/offer/post, and #sol-inspector renders verified check-line pill", async () => {
  const ID = "b".repeat(32);
  const SWAP_ID = "sol-verified-1";
  const postCalls = [];
  let offers = [
    {
      offer: ID,
      chain: "solana",
      network: "mainnet",
      asset: "SOL",
      noid_amount: "10",
      amount: "0.5",
      bob_sol: BOB_SOL,
      bob_noid: BOB_NOID,
      swap_name: `offer-${"b".repeat(12)}`,
      key_ready: true,
      folder: `offer-dir/${ID}`,
      refund: "Solana: about 1 hour.",
      created_at: NOW,
      posted: null,
    },
  ];
  let activeSwap = {
    id: SWAP_ID,
    role: "alice",
    profile: "sol-devnet",
    cluster: "devnet",
    asset: "sol",
    symbol: "SOL",
    phase: "created",
    noidAmount: "10",
    solAmount: "0.5",
    amountMicronoid: "10000000",
    programId: SOL_PROG,
    aliceNoid: BOB_NOID,
    bobNoid: BOB_NOID,
    aliceReceiver: BOB_SOL,
    bobSender: BOB_SOL,
    hasSolKey: true,
    solKeyPubkey: BOB_SOL,
    handover: { verified: true, check_line: "0123456789abcdef" },
  };

  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/settings": { ok: true, settings: { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_payout: BOB_NOID } },
      "GET /api/sol/state": () => ({
        status: 200,
        body: { ok: true, solDirConfigured: true, mainnetBlocked: false, passphraseReady: true, passphraseStatus: { ready: true }, swaps: [activeSwap] },
      }),
      [`GET /api/sol/swaps/${SWAP_ID}`]: () => ({ status: 200, body: { ok: true, swap: activeSwap } }),
      [`GET /api/sol/swaps/${SWAP_ID}/autopilot`]: () => ({ status: 404, body: { ok: false } }),
      "GET /api/sol/offers": () => ({ status: 200, body: { ok: true, offers } }),
      "POST /api/sol/offer/preview": (u, body) => ({
        status: 200,
        body: {
          ok: true,
          preview: {
            lines: [{ k: "You give", v: "0.5 SOL" }],
            note: String(body.note || "").trim(),
            mark_taken: body.mark_taken === true,
            relays: ["wss://nos.lol"],
            digest: "c".repeat(32),
          },
        },
      }),
      "POST /api/sol/offer/post": (u, body) => {
        postCalls.push(body);
        return { status: 200, body: { ok: true, offer: offers[0] } };
      },
    }),
  });

  // 5a. Offer toggle defaults checked -> posts enable_handover: true; unchecked -> posts enable_handover: false
  await page.window.No1dSol.openOffer("sol");
  await page.flush();
  const cb = page.byId(`sol-offer-handover-${ID}`);
  assert.ok(cb, "opt-in handover checkbox rendered on Solana offer card");
  assert.equal(cb.checked, true, "default checked");
  assert.match(squash(textOf(page.byId(`sol-offer-board-${ID}`))), /Enable automatic encrypted handover \(keep app open\)/);

  await page.byId(`sol-offer-preview-${ID}`).click();
  await page.flush();
  await page.byId(`sol-offer-publish-${ID}`).click();
  await page.flush();
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].enable_handover, true);

  // Uncheck -> preview -> publish sends enable_handover: false
  const cb2 = page.byId(`sol-offer-handover-${ID}`);
  cb2.checked = false;
  await cb2.fire("change");
  await page.byId(`sol-offer-preview-${ID}`).click();
  await page.flush();
  await page.byId(`sol-offer-publish-${ID}`).click();
  await page.flush();
  assert.equal(postCalls.length, 2);
  assert.equal(postCalls[1].enable_handover, false);

  // 5b. #sol-inspector verified check-line pill when swap.handover.verified === true
  await page.window.No1dSol.openSwap(SWAP_ID);
  await page.flush();
  const pill = page.byId("sol-handover-verified-pill");
  assert.ok(pill, "#sol-handover-verified-pill rendered when verified");
  assert.equal(squash(textOf(pill)), "Handshake verified · Check line: 0123 4567 89ab cdef");
  assert.equal(pill.classList.contains("ok"), true);

  // Unverified or invalid check_line MUST NOT render pill
  activeSwap = { ...activeSwap, handover: { verified: false, check_line: "0123456789abcdef" } };
  await page.window.No1dSol.refresh();
  await page.flush();
  assert.equal(page.byId("sol-handover-verified-pill"), null, "unverified handover must not render pill");

  activeSwap = { ...activeSwap, handover: { verified: true, check_line: "<script>alert(1)</script>" } };
  await page.window.No1dSol.refresh();
  await page.flush();
  assert.equal(page.byId("sol-handover-verified-pill"), null, "non-16-hex check_line rejected fail-closed");
});

// ------------------------------------------------------------------ 6. EVM stagecard.js verified check-line pill

test("6. EVM stagecard.js renders compact verified check-line pill for view.board.verified and view.handover.verified and omits when unverified", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
    }),
  });
  const payload = F.runPayload("alice", {
    jobs: [F.job("setup"), F.job("wallet-setup-alice")],
    wallet: { roles: { alice: { swap_file: true, addresses_file: true, status: null }, bob: { swap_file: false, addresses_file: true, status: null } } },
    program: { swap: F.SWAP_A, own_noid: BOB_NOID },
  });
  payload.roles = { alice: { tick: mkTick({ phase: "funding_final" }), tick_mtime: NOW - 2, tick_error: null, tick_writing: false, err_text: null, loop: null }, bob: null };
  payload.terms = { ...TERMS, amount_micronoid: 5000000 };
  payload.server_now = NOW;

  const baseView = {
    role: "alice",
    status: "waiting",
    phase: { id: "funding_final", known: true, terminal: false },
    header: { amount_noid: "5", amount_eth: "0.001", tick: { age_s: 2 } },
    alarms: [],
    deadlines: [],
  };

  // 6a. view.board.verified + check_line
  const mBoard = page.window.NoidStage.plan({
    payload,
    role: "alice",
    view: { ...baseView, board: { verified: true, check_line: "b4271c7f3ea51fe7" } },
    now: NOW,
  });
  const cardBoard = page.window.NoidStage.draw(mBoard, payload);
  const pillBoard = cardBoard.querySelector("#sc-handover-verified-pill");
  assert.ok(pillBoard, "verified pill rendered for view.board.verified");
  assert.equal(squash(textOf(pillBoard)), "Handshake verified · Check line: b427 1c7f 3ea5 1fe7");

  // 6b. view.handover.verified + check_line
  const mHandover = page.window.NoidStage.plan({
    payload,
    role: "alice",
    view: { ...baseView, handover: { verified: true, check_line: "0011223344556677" } },
    now: NOW,
  });
  const cardHandover = page.window.NoidStage.draw(mHandover, payload);
  const pillHandover = cardHandover.querySelector("#sc-handover-verified-pill");
  assert.ok(pillHandover, "verified pill rendered for view.handover.verified");
  assert.equal(squash(textOf(pillHandover)), "Handshake verified · Check line: 0011 2233 4455 6677");

  // 6c. Unverified or missing -> omitted cleanly
  const mUnverified = page.window.NoidStage.plan({
    payload,
    role: "alice",
    view: { ...baseView, handover: { verified: false, check_line: "0011223344556677" } },
    now: NOW,
  });
  const cardUnverified = page.window.NoidStage.draw(mUnverified, payload);
  assert.equal(cardUnverified.querySelector("#sc-handover-verified-pill"), null);
});

// ------------------------------------------------------------------ 7. XSS / Bidi safety on handover card & strict static CSP / zero-"sol-offers" audit

test("7. XSS/bidi payloads in handover status render strictly as sanitized textContent, and all Track 3C files pass strict CSP + zero-'sol-offers' static audit", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const xss = '<img src=x onerror=alert(1)><script>evil()</script>\u202e\x07';
  const order = makeOrder();
  const timers = makeFakeTimers();

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-xss",
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    onTakeOffer: async () => ({ ok: true }),
    fetchFn: async (url) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [order], asks: [] } } }) };
      }
      if (url === "/api/invitation/parse") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            fields: { v: 2, profile: "production", contract: MAIN_ERC20_HTLC, eth_asset: "USDC", token_amount: "0.5", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: BOB_ETH },
          }),
        };
      }
      if (url === "/api/orderbook/handover/take") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            session: { offer_id: OFFER_ID_ETH, role: "alice", chain_family: "evm", state: "failed", step_label: xss, check_line: xss, verified: true, swap_id: null, error: xss, updated_at: NOW },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();
  await root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0].click();
  await root.querySelector("#ob-handover-confirm-btn").click();

  assert.equal(root.all((n) => n.tag === "img" || n.tag === "script").length, 0, "zero injected HTML elements");
  assert.equal(root.querySelector("#ob-handover-checkline"), null, "XSS check_line rejected fail-closed");
  const cardTxt = textOf(root.querySelector("#ob-handover-card"));
  assert.equal(cardTxt.includes("\u202e"), false, "bidi override stripped");
  assert.equal(cardTxt.includes("\x07"), false, "control char stripped");

  // Strict static CSP / zero-innerHTML / zero-inline-style / zero-"sol-offers" audit across all touched files
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  const forbiddenSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/;
  const forbiddenStyle = /\.style\b|setAttribute\(\s*["']style["']|\bstyle\s*=\s*["']/;
  const forbiddenHttp = /https?:\/\//i;

  const jsFiles = ["orderbook-panel.js", "operator.js", "sol-panel.js", "stagecard.js", "program.js"];
  const cssFiles = ["orderbook.css", "sol.css"];

  for (const file of [...jsFiles, ...cssFiles]) {
    const raw = fs.readFileSync(path.join(APP, file), "utf8");
    assert.equal(raw.includes("sol-offers"), false, `${file} MUST contain zero occurrences of "sol-offers"`);
  }

  for (const file of jsFiles) {
    const raw = fs.readFileSync(path.join(APP, file), "utf8");
    const code = stripComments(raw);
    assert.equal(forbiddenSink.test(code), false, `${file} MUST have zero HTML/eval sinks`);
    assert.equal(forbiddenStyle.test(code), false, `${file} MUST have zero .style or inline style= mutations`);
  }

  const obJs = fs.readFileSync(path.join(APP, "orderbook-panel.js"), "utf8");
  const obCss = fs.readFileSync(path.join(APP, "orderbook.css"), "utf8");
  assert.equal(/\bparseFloat\b/.test(stripComments(obJs)), false, "orderbook-panel.js must never use parseFloat");
  assert.equal(forbiddenHttp.test(obJs), false, "orderbook-panel.js must have zero hardcoded http(s) URLs");
  assert.equal(forbiddenHttp.test(obCss), false, "orderbook.css must have zero hardcoded http(s) URLs");
});

// ------------------------------------------------------------------ 8. [H-4] Multi-EVM chain/network mismatch & fail-closed 404/405 on /api/invitation/parse

test("8. [H-4] Multi-EVM chain confusion (base/bsc + Solana invite, bsc + production invite, base mainnet + base-sepolia) and 404/405 parse fail-closed", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const baseOrder = makeOrder({
    id: "7".repeat(64),
    d: "7".repeat(32),
    chain: "base",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    noid_display: "10",
    quote_display: "0.5",
    invite: "no1dinv1:BASE_ORDER_TEST",
    handover: { v: 1, pub: VALID_HPUB },
  });
  const bscOrder = makeOrder({
    id: "8".repeat(64),
    d: "8".repeat(32),
    chain: "bsc",
    network: "mainnet",
    asset: "BNB",
    noid_micro: "10000000",
    quote_units: "10000000000000000",
    noid_display: "10",
    quote_display: "0.01",
    invite: "no1dinv1:BSC_ORDER_TEST",
    handover: { v: 1, pub: VALID_HPUB },
  });

  const takeCalls = [];
  const manualCalls = [];
  let parseHandler = async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }) });

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-h4",
    onTakeOffer: async (code, ord) => {
      manualCalls.push({ code, id: ord.id });
      return { ok: true };
    },
    fetchFn: async (url, init = {}) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [baseOrder, bscOrder], asks: [] } } }) };
      }
      if (url === "/api/invitation/parse") {
        return parseHandler(url, init);
      }
      if (url === "/api/orderbook/handover/take") {
        const body = JSON.parse(init.body);
        takeCalls.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, session: { offer_id: body.offer_id, state: "verified", verified: true, check_line: "a1b2c3d4e5f60718" } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();

  // 8a. base order paired with Solana invite -> rejected as chain mismatch (orderIsSol !== inviteIsSol)
  parseHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      chain: "solana",
      asset: "USDC",
      network: "mainnet",
      mainnetBlocked: false,
      fields: { v: 3, profile: "sol-mainnet", program: SOL_PROG, noid_amount: "10", sol_amount: "0.5", bob_noid: BOB_NOID, bob_sol: BOB_SOL },
    }),
  });
  const baseSolRes = await panel.openHandoverReview(baseOrder, baseOrder.invite);
  assert.equal(baseSolRes.ok, false);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);
  assert.equal(root.querySelector("#ob-handover-sol-payout"), null, "EVM order must NOT render Solana payout input even if invite is Solana");
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /chain does not match/i);

  // 8b. bsc order paired with Solana invite -> rejected as chain mismatch
  const bscSolRes = await panel.openHandoverReview(bscOrder, bscOrder.invite);
  assert.equal(bscSolRes.ok, false);
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /chain does not match/i);

  // 8c. bsc order paired with Ethereum production invite -> rev.parseError set & confirm button disabled fail-closed
  parseHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      fields: { v: 1, profile: "production", contract: MAIN_ETH_HTLC, eth_asset: "BNB", eth_amount: "0.01", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: BOB_ETH },
    }),
  });
  const bscEthRes = await panel.openHandoverReview(bscOrder, bscOrder.invite);
  assert.equal(bscEthRes.ok, false);
  assert.ok(panel.state.handoverReview.parseError, "chain mismatch must set rev.parseError");
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /chain does not match/i);

  // 8d. base mainnet order paired with base-sepolia testnet invite -> network mismatch sets rev.parseError fail-closed
  parseHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      fields: { v: 2, profile: "base-sepolia", contract: MAIN_ERC20_HTLC, eth_asset: "USDC", token_amount: "0.5", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: BOB_ETH },
    }),
  });
  const baseNetRes = await panel.openHandoverReview(baseOrder, baseOrder.invite);
  assert.equal(baseNetRes.ok, false);
  assert.ok(panel.state.handoverReview.parseError, "network mismatch must set rev.parseError");
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true);
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /network does not match/i);

  // 8e. Legitimate base mainnet order paired with base profile preserves rev.chain === "base" (NOT overwritten to "eth")
  parseHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      fields: { v: 2, profile: "base", contract: MAIN_ERC20_HTLC, eth_asset: "USDC", token_amount: "0.5", noid_amount: "10", bob_noid: BOB_NOID, bob_eth: BOB_ETH },
    }),
  });
  const baseOkRes = await panel.openHandoverReview(baseOrder, baseOrder.invite);
  assert.equal(baseOkRes.ok, true);
  assert.equal(panel.state.handoverReview.chain, "base", "must preserve canonical EVM chain 'base'");
  assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, false);
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(takeCalls.length, 1);
  assert.equal(takeCalls[0].chain, "base", "POST /api/orderbook/handover/take must forward canonical chain 'base'");

  // 8f. 404 and 405 from /api/invitation/parse MUST fail closed with exact message and keep manual fallback working
  for (const statusCode of [404, 405]) {
    parseHandler = async () => ({ ok: false, status: statusCode, json: async () => ({ error: `HTTP ${statusCode}` }) });
    const res = await panel.openHandoverReview(baseOrder, baseOrder.invite);
    assert.equal(res.ok, false, `HTTP ${statusCode} must fail closed`);
    assert.equal(panel.state.handoverReview.verified, false);
    assert.equal(panel.state.handoverReview.parseError, "Invitation could not be verified by the server — use manual file mode.");
    assert.equal(root.querySelector("#ob-handover-confirm-btn").disabled, true, `HTTP ${statusCode} must keep confirm disabled`);
    assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /Invitation could not be verified by the server — use manual file mode\./);
    const takeAttempt = await panel.confirmHandoverTake();
    assert.equal(takeAttempt.ok, false, `programmatic confirmHandoverTake must also refuse on HTTP ${statusCode}`);
  }
  assert.equal(takeCalls.length, 1, "zero handover/take requests sent when parse returned 404/405");

  // Manual file mode fallback still enabled and functional on 404/405
  const manualBtn = root.querySelector("#ob-handover-manual-btn");
  assert.equal(manualBtn.disabled, false);
  await manualBtn.click();
  assert.deepEqual(manualCalls, [{ code: baseOrder.invite, id: baseOrder.id }]);
});

// ------------------------------------------------------------------ 9. [H-2] Solana payout address input in #ob-handover-review

test("9. [H-2] Solana #ob-handover-sol-payout sends trimmed sol_payout, omits when blank, and resets cleanly on cancel/switch/close", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const ALICE_SOL_PAYOUT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const solOrder1 = makeOrder({
    id: OFFER_ID_SOL,
    d: "a".repeat(32),
    chain: "sol",
    network: "mainnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "500000000",
    noid_display: "10",
    quote_display: "0.5",
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_SOL,
    invite: "no1dinv1:SOL_PAYOUT_TEST_1",
    handover: { v: 1, pub: VALID_HPUB },
  });
  const solOrder2 = makeOrder({
    id: "9".repeat(64),
    d: "b".repeat(32),
    chain: "sol",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    noid_display: "10",
    quote_display: "0.5",
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_SOL,
    invite: "no1dinv1:SOL_PAYOUT_TEST_2",
    handover: { v: 1, pub: VALID_HPUB },
  });

  const takeBodies = [];
  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-h2",
    onTakeOffer: async () => ({ ok: true }),
    fetchFn: async (url, init = {}) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [solOrder1, solOrder2], asks: [] } } }) };
      }
      if (url === "/api/invitation/parse") {
        const body = JSON.parse(init.body);
        const isSecond = body.code === solOrder2.invite;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            chain: "solana",
            asset: isSecond ? "USDC" : "SOL",
            network: "mainnet",
            mainnetBlocked: false,
            fields: {
              v: 3,
              profile: "sol-mainnet",
              program: SOL_PROG,
              noid_amount: "10",
              sol_amount: "0.5",
              bob_noid: BOB_NOID,
              bob_sol: BOB_SOL,
            },
          }),
        };
      }
      if (url === "/api/orderbook/handover/take") {
        const body = JSON.parse(init.body);
        takeBodies.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, session: { offer_id: body.offer_id, chain_family: "sol", state: "verified", verified: true, check_line: "0123456789abcdef" } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();

  // 9a. Renders #ob-handover-sol-payout with expected placeholder & hint; trimmed value forwarded in POST body
  await panel.openHandoverReview(solOrder1, solOrder1.invite);
  const inp = root.querySelector("#ob-handover-sol-payout");
  assert.ok(inp, "#ob-handover-sol-payout rendered for Solana offer");
  assert.equal(inp.attrs.placeholder, "Your Solana payout address (Base58)");
  assert.match(squash(textOf(root.querySelector("#ob-handover-review"))), /Where your SOL\/USDC will be received \(saved in Settings or entered here\)\./);
  inp.value = `  ${ALICE_SOL_PAYOUT}  `;
  await inp.fire("input");
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(takeBodies.length, 1);
  assert.equal(takeBodies[0].sol_payout, ALICE_SOL_PAYOUT);

  // 9b. Switching offers resets #ob-handover-sol-payout cleanly; blank input omits sol_payout
  await panel.openHandoverReview(solOrder1, solOrder1.invite);
  const inp2 = root.querySelector("#ob-handover-sol-payout");
  assert.equal(inp2.value, "", "freshly opened review starts with empty payout input");
  inp2.value = ALICE_SOL_PAYOUT;
  await inp2.fire("input");
  // Switch directly to solOrder2 without confirming -> input must clear!
  await panel.openHandoverReview(solOrder2, solOrder2.invite);
  const inpSwitched = root.querySelector("#ob-handover-sol-payout");
  assert.equal(inpSwitched.value, "", "switching offers MUST reset #ob-handover-sol-payout");
  inpSwitched.value = "   ";
  await inpSwitched.fire("input");
  await root.querySelector("#ob-handover-confirm-btn").click();
  assert.equal(takeBodies.length, 2);
  assert.equal("sol_payout" in takeBodies[1], false, "blank/whitespace sol_payout MUST be omitted from POST body");

  // 9c. Closing the panel resets review & payout input cleanly
  await panel.openHandoverReview(solOrder1, solOrder1.invite);
  const inp3 = root.querySelector("#ob-handover-sol-payout");
  inp3.value = ALICE_SOL_PAYOUT;
  await inp3.fire("input");
  panel.close();
  assert.equal(panel.state.handoverReview, null, "panel.close() MUST clear handoverReview");
});

// ------------------------------------------------------------------ 10. [L-5] Hide Auto-handover badge on sell-noid and btc rows

test("10. [L-5] sell-noid and btc rows with valid order.handover NEVER render .ob-badge.handover", async (t) => {
  const prevRelease = globalThis.NoidRelease;
  globalThis.NoidRelease = Object.freeze({ BTC_UI_ENABLED: true });
  t.after(() => {
    if (prevRelease === undefined) delete globalThis.NoidRelease;
    else globalThis.NoidRelease = prevRelease;
  });

  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");

  const ethBuy = makeOrder({ id: "1".repeat(64), d: "1".repeat(32), side: "buy-noid", chain: "eth", network: "mainnet", asset: "USDC", handover: { v: 1, pub: VALID_HPUB } });
  const ethSell = makeOrder({ id: "2".repeat(64), d: "2".repeat(32), side: "sell-noid", chain: "eth", network: "mainnet", asset: "USDC", handover: { v: 1, pub: VALID_HPUB } });
  const btcBuy = makeOrder({
    id: "3".repeat(64),
    d: "3".repeat(32),
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    noid_display: "10",
    quote_display: "0.001",
    btc_pubkey: "02" + "11".repeat(32),
    handover: { v: 1, pub: VALID_HPUB },
  });
  const btcSell = makeOrder({
    id: "4".repeat(64),
    d: "4".repeat(32),
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    noid_display: "10",
    quote_display: "0.001",
    btc_pubkey: "02" + "11".repeat(32),
    handover: { v: 1, pub: VALID_HPUB },
  });

  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok-l5",
    onTakeOffer: async () => ({ ok: true }),
    fetchFn: async (url) => {
      if (url.startsWith("/api/orderbook/snapshot")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: { warnings: [], sides: { bids: [ethBuy, btcBuy], asks: [ethSell, btcSell] } } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });

  await panel.refresh();
  const rowById = (id) => root.all((n) => n.tag === "tr" && n.dataset && n.dataset.orderId === id)[0];
  assert.equal(rowById("1".repeat(32)).querySelectorAll(".ob-badge.handover").length, 1, "EVM buy-noid gets badge");
  assert.equal(rowById("2".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0, "sell-noid MUST NOT render Auto-handover badge");
  assert.equal(rowById("3".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0, "btc buy-noid MUST NOT render Auto-handover badge");
  assert.equal(rowById("4".repeat(32)).querySelectorAll(".ob-badge.handover").length, 0, "btc sell-noid MUST NOT render Auto-handover badge");
  assert.equal(root.querySelectorAll(".ob-badge.handover").length, 1);
});

// ------------------------------------------------------------------ 11. [M-1] EVM stagecard.js opt-in #sc-offer-handover toggle

test("11. [M-1] EVM stagecard.js offerBlock renders #sc-offer-handover (default checked) and forwards enable_handover via program.js offerPost", async () => {
  const postCalls = [];
  const offer = { can_post: true, why: null, network: "sepolia", relays: ["wss://nos.lol"], expiry_hours: 24, note_max: 140, posted: null };
  const preview = {
    lines: [{ k: "Network", v: "Sepolia (a test network)" }],
    note: "",
    network: "sepolia",
    label: "Sepolia (a test network)",
    relays: ["wss://nos.lol"],
    expiry_hours: 24,
    mark_taken: true,
    digest: "e".repeat(32),
  };

  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({
        status: 200,
        body: F.runPayload("bob", {
          jobs: [F.job("setup"), F.job("wallet-setup-bob")],
          wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } },
          program: { swap: null, own_noid: null, offer_post: offer },
        }),
      }),
      "POST /api/offerpost/preview": () => ({ status: 200, body: { ok: true, preview } }),
      "POST /api/offerpost/post": (u, b) => {
        postCalls.push(b);
        return { status: 200, body: { ok: true, offer: { status: "open" } } };
      },
    }),
  });

  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();

  // 11a. Default checked -> sends enable_handover: true
  const cb = page.byId("sc-offer-handover");
  assert.ok(cb, "#sc-offer-handover checkbox rendered in EVM offerBlock");
  assert.equal(cb.checked, true, "#sc-offer-handover defaults checked");
  assert.match(squash(textOf(page.byId("sc-offer"))), /Enable automatic encrypted handover \(keep app open\)/);
  await page.byId("offer-preview").click();
  await page.flush();
  await page.byId("offer-publish").click();
  await page.flush();
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].enable_handover, true);

  // 11b. Unchecked -> sends enable_handover: false
  const cb2 = page.byId("sc-offer-handover");
  cb2.checked = false;
  await cb2.fire("change");
  await page.byId("offer-preview").click();
  await page.flush();
  await page.byId("offer-publish").click();
  await page.flush();
  assert.equal(postCalls.length, 2);
  assert.equal(postCalls[1].enable_handover, false);

  // 11c. Legacy 4-arg program.js offerPost omits enable_handover cleanly
  await page.window.NoidProgram.offerPost(F.SWAP_B, "", true, preview.digest);
  assert.equal(postCalls.length, 3);
  assert.equal("enable_handover" in postCalls[2], false);
});
