"use strict";
/**
 * The offer card in the offers panel (orderbook-panel.js + lib/offercard.js): "Copy card" on a listed offer and the read-only "Offer card" review.
 *
 * What these tests hold: importing a card only fills a read-only review (`state.card`); it makes no request, does not touch the post form, the
 * preview, the posted list, handover state, or any swap, never reaches take, preview, confirm, withdraw, signing or locking, and draws no control
 * that could; every string of a card reaches the page as text only; the panel is unchanged when the card module is not loaded; the page loads the
 * module before the panel; and nothing here names or touches the desktop program's private scheme.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Panel = require("../orderbook-panel");
const C = require("../lib/offercard");
const { Node, Text, textOf, loadPage, APP } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const nowS = () => Math.floor(Date.now() / 1000);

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

const D = "1".repeat(32);
const H = "a".repeat(64);
const INVITE = "no1dinv1:PUBLICTESTINVITE";
const MAKER_ADDR = "0x" + "b2".repeat(20);

function row(over = {}) {
  return {
    id: H,
    d: D,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    noid_micro: "10000000",
    quote_units: "5000000000000000",
    noid_display: "10",
    quote_display: "0.005",
    price_display: "0.0005",
    source: "board",
    expiration: nowS() + 3600,
    expires_in_s: 3600,
    invite: INVITE,
    note: "a note",
    maker_noid: "o1" + "q".repeat(40),
    maker_quote_addr: MAKER_ADDR,
    ...over,
  };
}

function snapshotOf(bids, asks, pair = { chain: "eth", network: "sepolia", asset: "ETH", symbol: "NOID/ETH" }) {
  return { ok: true, view: { pair, totals: null, warnings: [], sides: { bids, asks } } };
}

async function mount({ card = true, bids, asks, clipboard } = {}) {
  const doc = makeDoc();
  const root = doc.createElement("section");
  root.setAttribute("id", "ob-root");
  const fetched = [];
  const copied = [];
  const snap = snapshotOf(bids || [], asks || [row()]);
  const panel = Panel.createPanel({
    doc,
    root,
    token: "tok",
    clipboard: clipboard === undefined ? { writeText: async (s) => copied.push(s) } : clipboard,
    ...(card ? { offerCard: C } : {}),
    fetchFn: async (url, init) => {
      fetched.push({ url, init });
      return { ok: true, status: 200, json: async () => snap };
    },
  });
  await panel.refresh();
  return { doc, root, panel, fetched, copied };
}

const stateWithoutCard = (panel) => JSON.stringify({ ...panel.state, card: undefined });
const buttons = (node) => node.all((n) => n.tag === "button");
const label = (n) => squash(textOf(n));

async function paste(m, text) {
  if (!m.root.querySelector("#ob-card-input")) await m.root.querySelector("#ob-card-toggle").click();
  const ta = m.root.querySelector("#ob-card-input");
  ta.value = text;
  await ta.fire("input");
  await m.root.querySelector("#ob-card-review-btn").click();
}

const GOOD = C.formatOfferCard(row());

// ------------------------------------------------------------------ absent module
test("without the card module the panel is what it was: no card control, no Copy card, no review", async () => {
  const m = await mount({ card: false });
  assert.equal(typeof globalThis.NoidOfferCard, "undefined");
  assert.equal(m.root.querySelector("#ob-card-toggle"), null);
  assert.equal(m.root.querySelector("#ob-card-box"), null);
  assert.equal(m.root.all((n) => n.tag === "button" && label(n) === "Copy card").length, 0);
  assert.equal(m.root.all((n) => n.tag === "button" && label(n) === "Copy invite").length, 1);
  assert.equal(m.panel.reviewCard(), null);
  assert.equal(await m.panel.copyCard(row()), false);
  assert.equal(m.fetched.length, 1);
});

// ------------------------------------------------------------------ Copy card
test("Copy card writes the card text of a listed offer to the clipboard, makes no request, and carries no invite, address or note", async () => {
  const m = await mount({ asks: [row(), row({ d: "2".repeat(32), id: "c".repeat(64), noid_micro: "20000000", quote_units: "9000000000000000" })] });
  const copyBtns = m.root.all((n) => n.tag === "button" && label(n) === "Copy card");
  assert.equal(copyBtns.length, 2);
  await copyBtns[0].click();
  assert.deepEqual(m.copied, [GOOD.text]);
  assert.equal(label(copyBtns[0]), "Copied");
  const copied = m.copied[0];
  for (const secret of [INVITE, MAKER_ADDR, "a note", "o1qqqq"]) assert.ok(!copied.includes(secret), secret);
  assert.ok(copied.includes(GOOD.url));
  assert.equal(C.parseOfferCard(copied).ok, true, "what is copied reads back");
  assert.equal(m.fetched.length, 1, "no request but the first snapshot");
  // the invite button is untouched
  const inv = m.root.all((n) => n.tag === "button" && label(n) === "Copy invite")[0];
  await inv.click();
  assert.equal(m.copied.at(-1), INVITE);
});

test("Copy card is drawn only for an offer a card can be written for, and says so when the clipboard fails or the offer ran out meanwhile", async () => {
  const m = await mount({
    asks: [
      row(),
      row({ d: undefined }),
      row({ expiration: nowS() - 5, d: "3".repeat(32) }),
      row({ network: "devnet", chain: "sol", asset: "USDT", d: "4".repeat(32) }),
      row({ noid_micro: "0", d: "5".repeat(32) }),
    ],
  });
  assert.equal(m.root.all((n) => n.tag === "button" && label(n) === "Copy card").length, 1, "one good offer in five");
  const failing = await mount({ clipboard: { writeText: async () => { throw new Error("denied"); } } });
  const btn = failing.root.all((n) => n.tag === "button" && label(n) === "Copy card")[0];
  assert.equal(await failing.panel.copyCard(row(), btn), false);
  assert.equal(label(btn), "Copy failed");
  const stale = await mount();
  const b2 = stale.root.all((n) => n.tag === "button" && label(n) === "Copy card")[0];
  assert.equal(await stale.panel.copyCard(row({ expiration: nowS() - 1 }), b2), false);
  assert.equal(label(b2), "Card unavailable");
  assert.deepEqual(stale.copied, []);
});

// ------------------------------------------------------------------ the read-only review
test("a pasted card fills a read-only review and nothing else: no request, no change to the form, the preview, the posted list or any other state", async () => {
  const m = await mount();
  const before = stateWithoutCard(m.panel);
  const callsBefore = m.fetched.length;
  await paste(m, GOOD.text);
  const box = m.root.querySelector("#ob-card-review");
  assert.ok(box, "the review is drawn");
  const shown = squash(textOf(box));
  assert.match(shown, /Offer card \(unverified, read-only\)/);
  assert.match(shown, /Sell 10 NOID for 0\.005 ETH on Ethereum Sepolia \(testnet\)/);
  for (const piece of ["Side Sell NOID", "Asset ETH", "NOID amount 10 NOID", "Quote amount 0.005 ETH", "Rate 0.0005 ETH per NOID", "Network Ethereum Sepolia (testnet)", `Offer ID ${D}`, `Offer hash ${H}`]) assert.ok(shown.includes(piece), piece);
  assert.match(shown, /not signed/);
  assert.match(shown, /test network/);
  assert.match(shown, /Nothing was started, signed, locked or sent/);
  assert.equal(m.fetched.length, callsBefore, "reading a card makes no request");
  assert.equal(stateWithoutCard(m.panel), before, "no other state moved");
  assert.equal(m.panel.state.preview, null);
  assert.equal(m.panel.state.busy, false);
  assert.deepEqual(m.panel.state.posted, []);
  // nothing in the review can be acted on
  assert.deepEqual(box.all((n) => ["button", "input", "textarea", "select", "a", "form", "iframe", "script", "img"].includes(n.tag)), []);
  // the only controls of the card block: hide, review, clear
  const card = m.root.querySelector("#ob-card-box");
  assert.deepEqual(buttons(card).map(label), ["Hide offer card", "Review card", "Clear"]);
  // the review does not enter the post form, and the post drawer does not open
  assert.equal(m.root.querySelector("#ob-preview-box"), null);
  assert.equal(m.panel.state.drawerOpen, false);
  assert.equal(m.panel.state.form.noid_amount, "");
  assert.equal(m.panel.state.form.quote_amount, "");
  assert.equal(m.panel.state.form.maker_noid, "");
});

test("the controller's card functions reach no request, form, preview, take, handover, confirm, withdraw or signing path (their code, and the block that draws the review)", () => {
  const src = fs.readFileSync(path.join(APP, "orderbook-panel.js"), "utf8");
  const block = (from, to) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, from);
    return src.slice(a, b);
  };
  const pieces = [
    block("    async function copyCard(", "    /** \"Review card\""),
    block("    function reviewCard()", "    async function copyInvite("),
    block("    function renderCardImport()", "    function renderPostedSection()"),
  ];
  const banned = /\b(?:apiRequest|fetchFn|fetch|takeBtcQuote|takeOffer|openHandoverReview|confirmHandoverTake|postViaSwap|previewOffer|confirmPost|withdrawOrder|buildValidatedOrderRequest|buildBtcHandoffPayload|innerHTML|outerHTML|insertAdjacentHTML|href|location|sign|signMessage|lock|accept|submit)\b|state\.(?:form|preview|posted|busy|drawerOpen|handoverReview)\b|no1d|secret|<a\b|window\.open/i;
  for (const p of pieces) {
    const code = p.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    // the one thing allowed to mention "lock": the words of the hint ("no swap, no signature, no lock") are text, not code paths
    const stripped = code.replace(/"Paste a shared offer card[^"]*"/, '""').replace(/signature, no lock/, "");
    assert.ok(!banned.test(stripped), `isolation: ${(banned.exec(stripped) || [])[0]}`);
  }
  assert.ok(!/no1d:/i.test(src), "the panel does not name the private scheme");
});

test("hostile text in a paste reaches the page as text only, and a refusal says a fixed sentence and never the paste", async () => {
  const m = await mount();
  const evil = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "javascript:alert(1)",
    `no1d://secret#${GOOD.payload}`,
    `no1d://app#${GOOD.payload}`,
    `\u001b[31m${GOOD.text}`,
    `\u202e${GOOD.text}`,
    GOOD.text.replace("Side: Sell NOID", "Side: Buy NOID"),
    `${LINKLESS()}`,
    "A".repeat(5000),
    "",
  ];
  function LINKLESS() {
    return "Side: Sell NOID\nAsset: ETH";
  }
  for (const text of evil) {
    await paste(m, text);
    const err = m.root.querySelector("#ob-card-error");
    assert.ok(err, JSON.stringify(text.slice(0, 30)));
    assert.equal(err.getAttribute("role"), "alert");
    assert.ok(Object.values(C.REASONS).includes(squash(textOf(err))), squash(textOf(err)));
    assert.ok(!squash(textOf(m.root)).includes("alert(1)"), "the paste is never echoed");
    assert.equal(m.root.querySelector("#ob-card-review"), null);
    assert.deepEqual(m.root.all((n) => ["script", "img", "a", "iframe", "style", "link", "object", "embed"].includes(n.tag)), []);
  }
  assert.equal(m.fetched.length, 1);
  // a good card with hostile prose around it: the prose is decoration and is never drawn
  await paste(m, `<img src=x onerror=alert(1)> look!\n${GOOD.text}\n<script>alert(2)</script>`);
  assert.ok(m.root.querySelector("#ob-card-review"));
  assert.ok(!squash(textOf(m.root)).includes("alert("));
  assert.deepEqual(m.root.all((n) => ["script", "img", "a", "iframe"].includes(n.tag)), []);
  // expired card is refused too
  const expired = C.formatOfferCard(row({ expiration: 1_000_000_000 }), { now: 999_999_000 });
  await paste(m, expired.text);
  assert.match(squash(textOf(m.root.querySelector("#ob-card-error"))), /expired/);
});

test("the draft survives a re-render and a snapshot refresh; Clear empties the box and the review; a new paste replaces the old review", async () => {
  const m = await mount();
  await paste(m, GOOD.text);
  assert.ok(m.root.querySelector("#ob-card-review"));
  m.panel.render();
  await m.panel.refresh();
  assert.equal(m.root.querySelector("#ob-card-input").value, GOOD.text);
  assert.ok(m.root.querySelector("#ob-card-review"));
  const other = C.formatOfferCard(row({ side: "buy-noid", asset: "USDC", quote_units: "1000000", noid_micro: "20000000" }));
  await paste(m, other.text);
  assert.match(squash(textOf(m.root.querySelector("#ob-card-review"))), /Buy 20 NOID for 1 USDC/);
  await m.root.querySelector("#ob-card-clear-btn").click();
  assert.equal(m.root.querySelector("#ob-card-input").value, "");
  assert.equal(m.root.querySelector("#ob-card-review"), null);
  assert.equal(m.root.querySelector("#ob-card-error"), null);
  assert.equal(m.panel.state.card.result, null);
  // hide and show
  await m.root.querySelector("#ob-card-toggle").click();
  assert.equal(m.root.querySelector("#ob-card-box"), null);
  assert.equal(label(m.root.querySelector("#ob-card-toggle")), "Offer card");
});

test("a card for another network than the listed offers is shown as what it says (a mainnet card is real funds), and is never turned into an order or a take", async () => {
  const m = await mount();
  const main = C.formatOfferCard(row({ network: "mainnet", noid_micro: "50000000", quote_units: "100000000000000000" }));
  assert.equal(main.ok, true);
  await paste(m, main.text);
  const shown = squash(textOf(m.root.querySelector("#ob-card-review")));
  assert.match(shown, /Ethereum Mainnet/);
  assert.match(shown, /mainnet: real funds/);
  assert.equal(m.fetched.length, 1);
  assert.deepEqual(m.panel.state.posted, []);
  assert.equal(m.root.all((n) => n.tag === "button" && /take|start swap|post|confirm|lock|sign|accept/i.test(label(n)) && n.attrs.id !== "ob-post-toggle").length, 0, "no action control is drawn by or for the card");
});

// ------------------------------------------------------------------ the page
test("the page loads the card module right before the panel, the server serves it, and the panel in the full page finds it by itself", async () => {
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  const srcs = [...html.matchAll(/<script\s+src="([^"]+)"\s*><\/script>/g)].map((x) => x[1]);
  assert.equal(srcs.indexOf("/offercard.js") + 1, srcs.indexOf("/orderbook-panel.js"));
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>[^<]/i.test(html), "no inline script");
  const server = fs.readFileSync(path.join(APP, "server.js"), "utf8");
  assert.match(server, /"\/offercard\.js": \["lib\/offercard\.js", "text\/javascript; charset=utf-8"\]/);

  // release-scope.js hides testnets in v0.6.1, so list a mainnet offer in the full-page snapshot
  const mainnetRow = row({ network: "mainnet", noid_micro: "50000000", quote_units: "100000000000000000", noid_display: "50", quote_display: "0.1", price_display: "0.002" });
  const copied = [];
  const page = await loadPage({
    navigator: { clipboard: { writeText: async (s) => copied.push(s) } },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/orderbook/snapshot": () => ({ status: 200, body: snapshotOf([], [mainnetRow], { chain: "eth", network: "mainnet", asset: "ETH", symbol: "NOID/ETH" }) }),
    }),
  });
  assert.equal(typeof page.window.NoidOfferCard, "object");
  assert.equal(typeof page.window.NoidOfferCard.parseOfferCard, "function");
  await page.byId("orderbook-toggle").click();
  await page.flush();
  const root = page.byId("ob-root");
  const calls = page.calls.length;
  await root.all((n) => n.tag === "button" && label(n) === "Copy card")[0].click();
  assert.deepEqual(copied.length, 1);
  assert.ok(copied[0].startsWith("No1d Swap offer card\n"));
  await root.querySelector("#ob-card-toggle").click();
  const ta = root.querySelector("#ob-card-input");
  ta.value = copied[0];
  await ta.fire("input");
  await root.querySelector("#ob-card-review-btn").click();
  assert.match(squash(textOf(root.querySelector("#ob-card-review"))), /Sell 50 NOID for 0\.1 ETH/);
  assert.equal(page.calls.length, calls, "copying and reading a card made no request in the full page");
  assert.equal(page.calls.filter((c) => c.method !== "GET").length, 0, "and no POST of any kind was ever made");
});

test("the card block and its styles add no external URL, inline style or HTML sink (the panel's own static rules still hold)", () => {
  const js = fs.readFileSync(path.join(APP, "orderbook-panel.js"), "utf8");
  const css = fs.readFileSync(path.join(APP, "orderbook.css"), "utf8");
  assert.ok(!/https?:\/\//.test(js) && !/https?:\/\//.test(css));
  assert.ok(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/.test(js));
  assert.ok(!/parseFloat|\.style\b|setAttribute\(\s*["']style/.test(js));
  assert.match(css, /\.ob-cardreview\b/);
  assert.match(css, /\.ob-field textarea\b/);
});
