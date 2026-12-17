"use strict";
// v0.8.0: taking a liquidity provider's offer on the Offers board (orderbook-panel.js + lib/takeview.js). Take shows only on rows the server
// marked takeable; the review is explicit (a ticked confirmation before Take is enabled); the page sends the offer's reference and the reviewed
// hash only; the take is then shown as it runs (steps, the live countdown to the commitment window, cancel while nothing is locked, the end
// in plain words, the swap screen); refusals are plain sentences with a way on.

const test = require("node:test");
const assert = require("node:assert/strict");

const Panel = require("../orderbook-panel");
const { Node, Text, textOf } = require("./program-page-dom");

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const NOW = 1_800_000_000;
const MAKER = "a1".repeat(32);
const D = "d1".repeat(16);
const EV = "e1".repeat(32);
const RUN = "5a".repeat(16);
const TAKE = "71".repeat(32);
const HASH = "c3".repeat(32);

function TV() {
  // lib/takeview.js puts itself on globalThis (the browser's window): keep it out of the other test files' panels
  const had = Object.prototype.hasOwnProperty.call(globalThis, "NoidTakeView");
  const tv = require("../lib/takeview");
  if (!had) delete globalThis.NoidTakeView;
  return tv;
}

function makeDoc() {
  const doc = { body: null, activeElement: null, createElement: (tag) => Object.assign(new Node(tag), { ownerDocument: doc }), createTextNode: (t) => new Text(t), execCommand: () => false };
  doc.body = doc.createElement("body");
  return doc;
}

const row = (o = {}) => ({
  id: EV, pubkey: MAKER, d: D, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH",
  noid_display: "10", quote_display: "0.005", price_display: "0.0005 ETH/NOID", noid_micro: "10000000", quote_units: "5000000000000000",
  source: "board", status: "open", expires_in_s: 3000, has_invite: false, invite: null, take_v2: { ok: true, code: null }, ...o,
});

const REVIEW = {
  ok: true,
  terms_hash: HASH,
  range: { min: "1000000", max: "10000000" },
  terms: {
    order: { id: EV, d: D, pubkey: MAKER, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH" },
    fill_noid_micro: "10000000", quote_units: "5000000000000000", whole_offer: true, asset_decimals: 18, is_erc20: false, mainnet: true,
    fees: { gas_price_gwei: "30", priority_fee_gwei: "1" }, accept_valid_s: 600,
  },
};

const takeView = (o = {}) => ({ take_id: TAKE, run_id: null, phase: "preparing", chain: "eth", asset: "ETH", nothing_funded: true, deposit_covered: false, approval_in_force: false, valid_until_ts: null, end: null, error: null, ...o });

function rig(o = {}) {
  const doc = makeDoc();
  const root = doc.createElement("section");
  const sent = [];
  const timers = [];
  const R = { now: NOW, takes: [], opened: [], reviewAnswer: () => ({ status: 200, body: REVIEW }), takeAnswer: () => ({ status: 200, body: { ok: true, take: takeView() } }) };
  const reply = ({ status, body }) => ({ ok: status < 400, status, json: async () => body });
  const panel = Panel.createPanel({
    doc,
    root,
    token: "t0k",
    takeView: TV(),
    nowFn: () => R.now,
    setTimeoutFn: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeoutFn: () => {},
    onOpenSwap: async (id, chain) => (R.opened.push([id, chain]), { ok: true }),
    fetchFn: async (url, init) => {
      const body = init && init.body ? JSON.parse(init.body) : null;
      sent.push({ url, body });
      if (url.startsWith("/api/orderbook/snapshot")) return reply({ status: 200, body: { ok: true, view: { sides: { bids: o.bids || [], asks: o.asks || [row(), row({ id: "e2".repeat(32), d: "d2".repeat(16), take_v2: { ok: false, code: "OFFER_EXPIRING" } })] } } } });
      if (url === "/api/orderbook/v2/takes") return reply({ status: 200, body: { ok: true, running: true, takes: R.takes } });
      if (url === "/api/orderbook/v2/review") return reply(R.reviewAnswer(body));
      if (url === "/api/orderbook/v2/take") return reply(R.takeAnswer(body));
      if (url === "/api/orderbook/v2/cancel") return reply({ status: 200, body: { ok: true, take: takeView({ phase: "ended", end: { reason: "cancelled_here", at: NOW } }) } });
      return reply({ status: 404, body: { error: "not found" } });
    },
  });
  panel.open();
  const settle = () => new Promise((r) => setImmediate(r));
  const run = async (ms) => {
    const due = timers.filter((t) => t.ms === ms);
    for (const t of due) timers.splice(timers.indexOf(t), 1);
    for (const t of due) await t.fn();
    await settle();
  };
  const btn = (label) => root.all((n) => n.tag === "button" && squash(textOf(n)) === label)[0] || null;
  const dialog = () => root.querySelector("#ob-take-dialog");
  return { panel, root, sent, timers, R, settle, run, btn, dialog };
}

test("Take shows only on the rows the server marked takeable (never on a buy-NOID row, an offer about to end or without a verdict)", async () => {
  const W = rig({ bids: [{ ...row(), side: "buy-noid", take_v2: undefined }] });
  await W.panel.refresh();
  await W.settle();
  const takes = W.root.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-v2");
  assert.equal(takes.length, 1);
  assert.equal(squash(textOf(takes[0])), "Buy 10 NOID");
  // without lib/takeview.js the page draws no Take at all
  const bare = Panel.createPanel({ doc: makeDoc(), root: new Node("section"), fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ view: { sides: { bids: [], asks: [row()] } } }) }) });
  bare.open();
  await bare.refresh();
  assert.equal(bare.root.all((n) => n.dataset && n.dataset.obAction === "take-v2").length, 0);
});

test("the review: the offer's reference only, the terms in plain words (mainnet, fees, range, the order of events), Take enabled only after the confirmation is ticked, then the reviewed hash and nothing else", async () => {
  const W = rig();
  await W.panel.refresh();
  await W.settle();
  await W.root.all((n) => n.dataset && n.dataset.obAction === "take-v2")[0].click();
  await W.settle();
  const rv = W.sent.find((x) => x.url === "/api/orderbook/v2/review");
  assert.deepEqual(rv.body, { maker: MAKER, d: D, event_id: EV }, "the reference only: no address, no amount of its own, no key");
  const d = W.dialog();
  assert.equal(d.attrs.role, "dialog");
  assert.equal(d.attrs["aria-modal"], "true");
  const txt = squash(textOf(d));
  for (const want of [
    /Take this offer/,
    /From the liquidity provider a1a1a1a1…a1a1a1/,
    /Real funds on mainnet\./,
    /You pay 0\.005 ETH/,
    /You receive 10 NOID/,
    /Network Ethereum/,
    /Price 0\.0005 ETH\/NOID/,
    /Amount you can take 1 to 10 NOID/,
    /Network fee settings at most 30 gwei per gas, tip 1 gwei, paid in ETH from your swap key/,
    /Your time to approve about 10 minutes once the provider accepts/,
    /The provider locks the NOID first\. Your ETH is locked only after the NOID is in the contract and final\./,
    /I take this offer: 10 NOID for 0\.005 ETH on Ethereum\./,
  ]) assert.match(txt, want);
  const go = W.root.querySelector("#ob-take-go");
  assert.equal(go.disabled, true, "nothing is taken before the confirmation is ticked");
  await go.click();
  await W.panel.confirmTake(); // even called directly, nothing goes out unticked
  await W.settle();
  assert.equal(W.sent.filter((x) => x.url === "/api/orderbook/v2/take").length, 0);
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");
  assert.equal(W.root.querySelector("#ob-take-go").disabled, false);
  await W.root.querySelector("#ob-take-go").click();
  await W.settle();
  const tk = W.sent.find((x) => x.url === "/api/orderbook/v2/take");
  assert.deepEqual(tk.body, { maker: MAKER, d: D, event_id: EV, terms_hash: HASH });
  assert.match(squash(textOf(W.dialog())), /Your take is running/);
});

test("the take as it runs: proof of work, the provider's answer, the set-up, your turn with a live countdown to the commitment window, cancel while nothing is locked; the end in plain words", async () => {
  const W = rig();
  await W.panel.refresh();
  await W.settle();
  await W.root.all((n) => n.dataset && n.dataset.obAction === "take-v2")[0].click();
  await W.settle();
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");
  await W.root.querySelector("#ob-take-go").click();
  await W.settle();
  const state = () => squash(textOf(W.root.querySelector(".ob-take-state")));
  const stepNow = () => squash(textOf(W.root.all((n) => n.tag === "li" && n.attrs["aria-current"] === "step")[0]));
  assert.match(state(), /^Starting the take/);
  for (const [phase, title, step] of [["mining", /^Proving work/, "Take"], ["sent", /^Waiting for the provider/, "Take"], ["handing_over", /^Setting up the swap/, "Set up"]]) {
    W.R.takes = [takeView({ phase, run_id: phase === "handing_over" ? RUN : null })];
    await W.run(2000);
    assert.match(state(), title);
    assert.equal(stepNow(), step);
  }
  assert.ok(W.btn("Open the swap"), "the swap screen once the folder exists");
  assert.ok(W.btn("Cancel the take"));
  // your turn: the countdown runs each second without redrawing the board
  W.R.takes = [takeView({ phase: "funding", run_id: RUN, valid_until_ts: NOW + 125 })];
  await W.run(2000);
  assert.match(state(), /^Your turn Open the swap to put the ETH on the swap's key and approve the lock\. Your ETH is locked only after the provider's NOID is in the contract and final\./);
  assert.equal(stepNow(), "Your approval");
  const cd = W.root.querySelector(".ob-take-countdown");
  assert.equal(squash(textOf(cd)), "Time left to approve: 2:05");
  W.R.now += 70;
  await W.run(1000);
  assert.equal(W.root.querySelector(".ob-take-countdown"), cd, "the same node: only its text changed");
  assert.equal(cd.textContent, "Time left to approve: 0:55");
  await W.run(2000);
  assert.equal(W.root.querySelector(".ob-take-countdown"), cd, "a poll with no change redraws nothing");
  assert.match(cd.className, /is-short/);
  // the deposit and the approval are in: the provider locks first
  W.R.takes = [takeView({ phase: "checked_sent", run_id: RUN, deposit_covered: true, approval_in_force: true })];
  await W.run(2000);
  assert.match(state(), /^The provider is locking the NOID Your ETH is locked only after the NOID is in the contract and final\./);
  assert.equal(W.btn("Cancel the take"), null, "no cancel once Bob signed his check (the swap screen takes over)");
  await W.btn("Open the swap").click();
  assert.deepEqual(W.R.opened, [[RUN, "eth"]]);
  W.R.takes = [takeView({ phase: "done", run_id: RUN, nothing_funded: false, end: { reason: "settled", at: NOW } })];
  await W.run(2000);
  assert.match(state(), /^Swap complete You received the NOID\./);
  assert.equal(W.timers.filter((t) => t.ms === 2000).length, 0, "polling stops at the end");
});

test("cancel while nothing is locked; refusals in plain words with a way on (the offer changed, two Ethereum nodes, a declined take); nothing is said to be unlocked when it was", async () => {
  const W = rig();
  await W.panel.refresh();
  await W.settle();
  // a mainnet review without a second Ethereum node: the server's own sentence, Try again
  W.R.reviewAnswer = () => ({ status: 409, body: { ok: false, code: "NEEDS_TWO_ETH_NODES", error: "A swap on Ethereum checks every step against two RPC nodes run by two different operators. Add a second RPC node for Ethereum in Settings, then review this offer again." } });
  await W.root.all((n) => n.dataset && n.dataset.obAction === "take-v2")[0].click();
  await W.settle();
  assert.match(squash(textOf(W.dialog())), /Add a second RPC node for Ethereum in Settings, then review this offer again\./);
  assert.equal(W.root.querySelector("#ob-take-go"), null, "no Take without a review");
  assert.ok(W.btn("Try again"));
  // the review passes; the take finds the offer changed: Review again
  W.R.reviewAnswer = () => ({ status: 200, body: REVIEW });
  await W.btn("Try again").click();
  await W.settle();
  W.R.takeAnswer = () => ({ status: 409, body: { ok: false, code: "TERMS_CHANGED", error: "the offer or your figures changed since the review: review it again" } });
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");
  await W.root.querySelector("#ob-take-go").click();
  await W.settle();
  assert.match(squash(textOf(W.dialog())), /The offer changed since you reviewed it \(price, amount or time\)\. Review it again\./);
  assert.ok(W.btn("Review again"));
  assert.equal(W.root.querySelector("#ob-take-go"), null, "no second Take with terms that no longer hold");
  assert.equal(W.root.querySelector("#ob-take-confirm").checked, false);
  // a take that is sent and cancelled while nothing is locked
  W.R.takeAnswer = () => ({ status: 200, body: { ok: true, take: takeView({ phase: "sent" }) } });
  await W.btn("Review again").click();
  await W.settle();
  const box2 = W.root.querySelector("#ob-take-confirm");
  box2.checked = true;
  await box2.fire("change");
  await W.root.querySelector("#ob-take-go").click();
  await W.settle();
  await W.btn("Cancel the take").click();
  await W.settle();
  assert.deepEqual(W.sent.find((x) => x.url === "/api/orderbook/v2/cancel").body, { take_id: TAKE });
  assert.match(squash(textOf(W.root.querySelector(".ob-take-state"))), /^Cancelled You cancelled the take\. Nothing of yours was locked\./);
  // the words of every end: never "nothing locked" when the record says something was
  const V = TV();
  const m = V.takeModel(takeView({ phase: "ended", nothing_funded: false, run_id: RUN, end: { reason: "maker_cancelled", at: NOW } }), NOW);
  assert.doesNotMatch(m.text, /Nothing of yours was locked/);
  assert.deepEqual(m.actions, ["open_swap", "close"]);
  assert.equal(V.takeModel(takeView({ end: { reason: "declined_busy", at: NOW } }), NOW).title, "The provider is busy");
  assert.equal(V.takeModel(takeView({ end: { reason: "constructor", at: NOW } }), NOW).title, "The take stopped", "an unknown code is never looked up as an inherited key");
  assert.equal(V.refusal({ code: "constructor", message: "the offer is closed" }).text, "The offer is closed.");
  // a retry never shows a raw error code
  assert.doesNotMatch(V.takeModel(takeView({ phase: "sent", error: "INTERNAL" }), NOW).text, /INTERNAL/);
});

test("a take in progress comes back after the board was closed: the strip shows it, Show opens it where it is; a USDC take names the token and the fee coin", async () => {
  const W = rig();
  W.R.takes = [takeView({ phase: "funding", run_id: RUN, asset: "USDC", valid_until_ts: NOW + 300 })];
  await W.panel.refresh();
  await W.settle();
  await W.settle();
  assert.match(squash(textOf(W.root.querySelector(".ob-take-strip"))), /Take in progress: Your turn/);
  await W.btn("Show").click();
  await W.settle();
  assert.match(squash(textOf(W.root.querySelector(".ob-take-state"))), /put the USDC and a little ETH for the fee on the swap's key and approve the lock\. Your USDC is locked only after/);
  assert.equal(squash(textOf(W.root.querySelector(".ob-take-countdown"))), "Time left to approve: 5:00");
  assert.ok(W.btn("Hide (the take goes on)"));
});

test("the review groups thousands like the board's rows (1,000 NOID, not 1000)", () => {
  const TV = require("../lib/takeview");
  const m = TV.reviewModel(
    {
      ok: true,
      terms_hash: "c3".repeat(32),
      range: { min: "100000000", max: "1250000000" },
      terms: { order: { chain: "base", network: "mainnet", asset: "USDC" }, fill_noid_micro: "1250000000", quote_units: "1500000000", asset_decimals: 6, is_erc20: true, mainnet: true, fees: { gas_price_gwei: "2", priority_fee_gwei: "0.01" }, accept_valid_s: 600 },
    },
    { chain: "base", asset: "USDC", price_display: "0.12 USDC/NOID", pubkey: "3f".repeat(32) },
  );
  const text = JSON.stringify(m);
  assert.match(text, /1,500 USDC/);
  assert.match(text, /1,250 NOID/);
  assert.match(text, /100 to 1,250 NOID/);
});

test("Retrying surfaces tk.error in a collapsible Technical details block (strict CSP)", async () => {
  const W = rig();
  W.R.takes = [takeView({ phase: "preparing", error: "WRITE_FAILED" })];
  await W.panel.refresh();
  await W.settle();
  await W.settle();
  await W.btn("Show").click();
  await W.settle();
  const stateBox = W.root.querySelector(".ob-take-state");
  assert.match(squash(textOf(stateBox)), /Retrying/);
  const details = stateBox.querySelector("details.ob-take-details");
  assert.ok(details, "collapsible Technical details is rendered on Retrying");
  assert.equal(squash(textOf(details.querySelector("summary"))), "Technical details");
  assert.equal(squash(textOf(details.querySelector(".ob-take-code"))), "Error code: WRITE_FAILED");
});

test("ended take stepper stays on the step where the take actually ended (never lights Steps 1-4 green on Step 1 failure)", async () => {
  const TV = require("../lib/takeview");
  for (const [label, tk, wantStep] of [
    ["offer_expiring", takeView({ phase: "ended", hv2_phase: null, end: { reason: "offer_expiring", at: NOW } }), 0],
    ["prepare_failed", takeView({ phase: "ended", hv2_phase: null, end: { reason: "prepare_failed", at: NOW } }), 0],
    ["cancelled_here pre-accept", takeView({ phase: "ended", hv2_phase: "stopped", valid_until_ts: null, end: { reason: "cancelled_here", at: NOW } }), 0],
    ["declined_busy", takeView({ phase: "ended", hv2_phase: "stopped", valid_until_ts: null, end: { reason: "declined_busy", at: NOW } }), 0],
    ["join_refused", takeView({ phase: "ended", hv2_phase: "stopped", valid_until_ts: NOW + 300, end: { reason: "join_refused", at: NOW } }), 1],
    ["settled", takeView({ phase: "done", hv2_phase: "finished", checked: true, nothing_funded: false, end: { reason: "settled", at: NOW } }), 4],
  ]) {
    const m = TV.takeModel(tk, NOW);
    assert.equal(m.step, wantStep, `${label}: expected step ${wantStep}, got ${m.step}`);
  }
  const W = rig();
  W.R.reviewAnswer = () => ({ status: 200, body: { ok: true, event_id: EV, terms_hash: "c1".repeat(32), terms: REVIEW.terms, range: REVIEW.range } });
  W.R.takeAnswer = () => ({ status: 200, body: { ok: true, take: takeView({ phase: "ended", hv2_phase: null, end: { reason: "offer_expiring", at: NOW } }) } });
  await W.panel.refresh();
  await W.settle();
  await W.btn("Buy 10 NOID").click();
  await W.settle();
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");
  await W.btn("Take the offer").click();
  await W.settle();
  const steps = W.root.querySelector(".ob-take-steps").children.map((li) => li.className);
  assert.deepEqual(steps, ["stopped", "todo", "todo", "todo", "todo"], "Step 1 red, Steps 2-5 todo");
});

test("review returning a rotated event_id binds the subsequent /v2/take to the fresh event_id", async () => {
  const W = rig();
  const freshId = "99".repeat(32);
  W.R.reviewAnswer = () => ({
    status: 200,
    body: {
      ok: true,
      event_id: freshId,
      terms_hash: "d1".repeat(32),
      range: REVIEW.range,
      terms: { ...REVIEW.terms, order: { ...REVIEW.terms.order, id: freshId } },
    },
  });
  await W.panel.refresh();
  await W.settle();
  await W.btn("Buy 10 NOID").click();
  await W.settle();
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");
  await W.btn("Take the offer").click();
  await W.settle();
  const takeReq = W.sent.find((r) => r.url === "/api/orderbook/v2/take");
  assert.ok(takeReq, "take request was sent");
  assert.equal(takeReq.body.event_id, freshId, "take uses the fresh event_id from /v2/review");
  assert.equal(takeReq.body.terms_hash, "d1".repeat(32));
});

test("T1 Refresh button toggles is-refreshing while refresh is in flight; CSS defines pg-spin and sticky Actions column", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { loadPage } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let deferNext = false;
  let resolveRefresh = null;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => {
        if (!deferNext) return { status: 200, body: F.prog({ swaps: [] }) };
        deferNext = false;
        return new Promise((res) => {
          resolveRefresh = () => res({ status: 200, body: F.prog({ swaps: [] }) });
        });
      },
    }),
  });
  await page.flush();
  const findRefresh = () => page.byId("pg-bar").all((n) => n.tag === "button" && /\bpg-refresh-btn\b/.test(n.className || ""))[0];
  const btn = findRefresh();
  assert.ok(btn, "T1 bar has pg-refresh-btn");
  assert.equal(/\bis-refreshing\b/.test(btn.className || ""), false);
  deferNext = true;
  btn.click();
  await page.flush();
  assert.equal(/\bis-refreshing\b/.test(btn.className || ""), true, "is-refreshing added while in flight");
  assert.ok(resolveRefresh, "refresh fetch in flight");
  resolveRefresh();
  await page.flush();
  await page.flush();
  const btnAfter = findRefresh();
  assert.equal(/\bis-refreshing\b/.test(btnAfter.className || ""), false, "is-refreshing removed after settle");
  const opCss = fs.readFileSync(path.join(__dirname, "../operator.css"), "utf8");
  assert.match(opCss, /@keyframes pg-spin/);
  assert.match(opCss, /\.pg-refresh-btn\.is-refreshing svg/);
  const obCss = fs.readFileSync(path.join(__dirname, "../orderbook.css"), "utf8");
  assert.match(obCss, /\.ob-side-card\s*\{[^}]*min-width:\s*0/s);
  assert.match(obCss, /\.ob-table th:last-child,\s*\.ob-table td:last-child\s*\{[^}]*position:\s*sticky/s);
});

test("Take Review partial fill: invalid input shows fillError without posting; valid decimal serializes fill_noid_micro string (no BigInt crash)", async () => {
  const W = rig();
  await W.panel.refresh();
  await W.settle();
  await W.root.all((n) => n.dataset && n.dataset.obAction === "take-v2")[0].click();
  await W.settle();
  const initialReviewCalls = W.sent.filter((x) => x.url === "/api/orderbook/v2/review").length;
  assert.equal(initialReviewCalls, 1);

  // Tick confirm first, then submit invalid partial-fill text
  const box = W.root.querySelector("#ob-take-confirm");
  box.checked = true;
  await box.fire("change");

  const fillInput = W.root.querySelector("#ob-take-fill");
  assert.ok(fillInput, "partial-fill input rendered when range.min !== range.max");
  fillInput.value = "abc";
  await fillInput.fire("input");
  await W.btn("Check this amount").click();
  await W.settle();

  assert.equal(W.sent.filter((x) => x.url === "/api/orderbook/v2/review").length, 1, "invalid partial-fill text does not POST /v2/review");
  assert.equal(W.root.querySelector("#ob-take-confirm").checked, false, "invalid partial-fill clears confirmation checkbox");
  const alertEl = W.dialog().all((n) => n.attrs.role === "alert")[0];
  assert.ok(alertEl, "invalid partial-fill renders role=alert fillError");
  assert.match(squash(textOf(alertEl)), /positive decimal|Type an amount of NOID/);

  // Valid partial-fill text serializes as base-unit decimal string (no BigInt JSON.stringify crash)
  const fillInput2 = W.root.querySelector("#ob-take-fill");
  fillInput2.value = "2.5";
  await fillInput2.fire("input");
  await W.btn("Check this amount").click();
  await W.settle();

  const reviews = W.sent.filter((x) => x.url === "/api/orderbook/v2/review");
  assert.equal(reviews.length, 2, "valid partial-fill sends /v2/review");
  assert.deepEqual(reviews[1].body, { maker: MAKER, d: D, event_id: EV, fill_noid_micro: "2500000" });
  assert.equal(typeof reviews[1].body.fill_noid_micro, "string");
});

test("Offers initial load shows 'Loading live offers…' instead of false '(0)' / 'No open' flash", async () => {
  const doc = makeDoc();
  const root = doc.createElement("section");
  let resolveFetch = null;
  const panel = Panel.createPanel({
    doc,
    root,
    token: "t0k",
    fetchFn: () => new Promise((res) => {
      resolveFetch = () => res({ ok: true, status: 200, json: async () => ({ ok: true, view: { sides: { bids: [], asks: [] } } }) });
    }),
  });
  const pending = panel.open();
  const loadingText = squash(textOf(root));
  assert.match(loadingText, /Loading live offers…/);
  assert.doesNotMatch(loadingText, /No open .* orders match/);
  assert.doesNotMatch(loadingText, /Sell NOID \(0\)/);
  assert.doesNotMatch(loadingText, /Buy NOID \(0\)/);
  resolveFetch();
  await pending;
  const settledText = squash(textOf(root));
  assert.match(settledText, /No open Sell NOID orders match/);
  assert.match(settledText, /Sell NOID \(0\)/);
});
