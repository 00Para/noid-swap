"use strict";
// The top bar in the new look: Refresh is an icon button that keeps its name, the menu button carries an icon before its word, the network stays a chip (drawn as a tag by the stylesheet),
// and the label of "Your swaps" is its own span so a narrow window can hide it. Display only: nothing here changes what a control does.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const has = (n, c) => n.className.split(/\s+/).includes(c);

test("top bar: Refresh is a ghost icon button named Refresh, and it still reads the program again", async () => {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }) }) });
  const bar = page.byId("pg-bar");
  const btn = bar.all((n) => n.tag === "button" && n.attrs["aria-label"] === "Refresh")[0];
  assert.ok(btn, "a button named Refresh");
  assert.ok(has(btn, "btn") && has(btn, "ghost") && has(btn, "icon"), btn.className);
  assert.equal(textOf(btn).replace(/\s+/g, " ").trim(), "Refresh", "its words are there for a screen reader");
  const svg = btn.children.find((c) => c.tag === "svg");
  assert.ok(svg && has(svg, "ic") && svg.getAttribute("aria-hidden") === "true", "the icon comes first and is hidden");
  assert.ok(btn.children.some((c) => c.tag === "span" && has(c, "sr-only") && c.textContent === "Refresh"));
  const before = page.calls.length;
  await btn.click();
  await page.flush();
  assert.ok(page.calls.slice(before).some((c) => c.url.startsWith("/api/program")), "Refresh asks the program again");
});

test("top bar: the menu button has an icon and its word in a span, and Settings is still the item the shell clicks", async () => {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }) }) });
  const bar = page.byId("pg-bar");
  const sum = bar.querySelector("summary");
  assert.equal(sum.attrs["aria-label"], "Menu");
  assert.ok(has(sum, "btn") && has(sum, "ghost"));
  assert.equal(sum.children[0].tag, "svg");
  assert.ok(sum.children[1].tag === "span" && sum.children[1].textContent === "Menu");
  const items = bar.all((n) => n.tag === "button" && n.parent && n.parent.tag === "li");
  const settings = items.filter((b) => b.textContent === "Settings");
  assert.equal(settings.length, 1, "exactly one item whose text is exactly Settings, with no icon text in it");
});

test("top bar: the network and the two node states keep their chips; the swaps button keeps its words and its count", async () => {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary({ active: true })] }) }) }) });
  const bar = page.byId("pg-bar");
  const chips = bar.all((n) => has(n, "chip"));
  assert.deepEqual(chips.map((c) => textOf(c).trim()), ["Ethereum test network", "Parano1d: connected", "Ethereum: connected", "Solana", "Bitcoin"]);
  assert.ok(has(chips[0], "quiet"), "the network is the quiet chip the stylesheet draws as a tag");
  assert.ok(has(chips[1], "ok") && has(chips[2], "ok"));
  assert.ok(has(chips[1], "chain-noid") && has(chips[2], "chain-eth") && has(chips[3], "chain-sol") && has(chips[4], "chain-btc"), "each chain's chip carries its chain, for its colour");
  assert.equal(chips[3].tag, "button", "Solana is a button in the same row as the other chains");
  assert.equal(chips[3].attrs.id, "pg-sol-toggle");
  assert.equal(chips[4].tag, "button", "Bitcoin is a button in the same row as the other chains");
  assert.equal(chips[4].attrs.id, "pg-btc-toggle");
  assert.equal(bar.all((n) => n.attrs.id === "pg-sol-toggle").length, 1);
  assert.equal(bar.querySelector(".pg-tools").all((n) => n.attrs.id === "pg-sol-toggle").length, 0, "Solana is no longer among the tools beside Offers");
  const swaps = bar.querySelector(".pg-swaps-btn");
  assert.equal(swaps.querySelector(".lbl").textContent, "Your swaps");
  assert.equal(swaps.querySelector(".pg-count").textContent, "1 active");
  assert.equal(swaps.attrs["aria-current"], "page");
});

test("top bar: with no open swap there is no network chip (it describes open swaps; the New swap form says which network a new swap uses)", async () => {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [F.summary({ active: false })] }) }) }) });
  const bar = page.byId("pg-bar");
  const chips = bar.all((n) => has(n, "chip"));
  assert.deepEqual(chips.map((c) => textOf(c).trim()), ["Parano1d: connected", "Ethereum: connected", "Solana", "Bitcoin"]);
});

test("top bar: active Bitcoin mainnet swap renders #pg-btc-mainnet-tag (and ended or signet swaps do not)", async () => {
  const activeMain = { id: "btc-m1", chain: "bitcoin", role: "alice", phase: "btc_locked", profile: "btc-mainnet", network: "mainnet", mainnet: true };
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], btc_swaps: [activeMain] }) }) }) });
  const tag = page.byId("pg-bar").all((n) => n.attrs.id === "pg-btc-mainnet-tag")[0];
  assert.ok(tag, "#pg-btc-mainnet-tag is rendered when an active BTC mainnet swap is present");
  assert.ok(has(tag, "tag") && has(tag, "real"), tag.className);
  assert.equal(textOf(tag).trim(), "Bitcoin mainnet: real funds");

  const endedMain = { ...activeMain, phase: "settled" };
  const signetSwap = { id: "btc-s1", chain: "bitcoin", role: "alice", phase: "btc_locked", profile: "btc-signet", network: "signet", mainnet: false };
  const pageNone = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], btc_swaps: [endedMain, signetSwap] }) }) }) });
  assert.equal(pageNone.byId("pg-bar").all((n) => n.attrs.id === "pg-btc-mainnet-tag").length, 0);
});

test("top bar: degraded non-L1 EVM profile surfaces specific chain chip without misblaming Ethereum, updates mainnet tag when only non-L1 mainnets are open, and reacts in signature()", async () => {
  const node = {
    noid: { state: "ok", tip: 280000, chain_checked: true, ok_since_start: true, checked_at: 1 },
    eth: {
      state: "unreachable",
      chain_id: 1,
      endpoints: 2,
      checked_at: 1,
      production: { state: "idle" },
      profiles: {
        sepolia: { state: "ok", endpoints: 2, chain_id: 11155111 },
        production: { state: "idle" },
        polygon: { state: "unreachable", endpoints: 0, chain_id: null },
        bsc: { state: "ok", endpoints: 2, chain_id: 56 },
      },
      fees: {
        polygon: { base_fee_wei: "30000000000", block: 55000000, at: 1000, profile: "polygon", age_s: 5, stale: false },
      },
    },
  };
  const polySwap = F.summary({ swap: F.SWAP_A, network: "mainnet", profile: "polygon", asset: "POL", active: true, phase: "created" });
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ network: "mainnet", node, swaps: [polySwap] }) }) }) });
  const bar = page.byId("pg-bar");
  const tag = bar.all((n) => has(n, "tag") && has(n, "real"))[0];
  assert.equal(textOf(tag).trim(), "Mainnet: real funds", "non-L1-only mainnet uses Mainnet: real funds");

  const chips = bar.all((n) => has(n, "chip"));
  const chipTexts = chips.map((c) => textOf(c).trim());
  assert.ok(chipTexts.includes("Ethereum: connected"), `Ethereum should stay connected, got: ${chipTexts.join(" | ")}`);
  assert.ok(chipTexts.includes("Polygon: not reachable"), `Polygon should surface its own degraded status, got: ${chipTexts.join(" | ")}`);
  const polyChip = chips.find((c) => textOf(c).includes("Polygon: not reachable"));
  assert.ok(has(polyChip, "danger") && has(polyChip, "chain-polygon"), polyChip.className);
  assert.ok(polyChip.querySelector("svg.chain-glyph.chain-polygon"), "degraded Polygon chip renders Polygon SVG mark");

  // signature() reacts to node.eth.profiles health changes and non-L1 fee staleness
  const NP = page.window.NoidProgram;
  const p1 = F.prog({ network: "mainnet", node, swaps: [polySwap] });
  const p2 = JSON.parse(JSON.stringify(p1));
  p2.node.eth.profiles.polygon.state = "ok";
  assert.notEqual(NP.signature(p1), NP.signature(p2), "signature reacts to node.eth.profiles state transition");
  const p3 = JSON.parse(JSON.stringify(p1));
  p3.node.eth.fees.polygon.stale = true;
  assert.notEqual(NP.signature(p1), NP.signature(p3), "signature reacts to non-L1 fee stale flip");
});

test("top bar: Provide Liquidity renders live green dot and active-swap pill when prog.maker is live/active, reacts in signature(), and CSS suppresses swaps underline while overlays are open", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const maker = { available: true, live: true, running: true, active_swaps: 2, needs_you: 0 };
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], maker }) }) }) });
  const lpBtn = page.byId("pg-lp-toggle");
  assert.ok(lpBtn, "#pg-lp-toggle is rendered");
  assert.ok(has(lpBtn, "is-live") && has(lpBtn, "has-active"), lpBtn.className);
  assert.ok(lpBtn.querySelector(".pg-lp-dot"), "green live dot rendered inside Provide Liquidity button");
  assert.equal(lpBtn.querySelector(".pg-lp-count").textContent, "2 active");

  // signature() reacts to maker live / active_swaps / needs_you transitions
  const NP = page.window.NoidProgram;
  const base = F.prog({ swaps: [], maker });
  const idle = F.prog({ swaps: [], maker: { available: true, live: false, running: false, active_swaps: 0, needs_you: 0 } });
  const oneActive = F.prog({ swaps: [], maker: { ...maker, active_swaps: 1 } });
  assert.notEqual(NP.signature(base), NP.signature(idle), "signature reacts to maker.live change");
  assert.notEqual(NP.signature(base), NP.signature(oneActive), "signature reacts to maker.active_swaps change");

  // CSS checks: active tab underline suppressed when overlay panels are open, and single-row 1440px bar width
  const css = fs.readFileSync(path.join(__dirname, "..", "operator.css"), "utf8");
  assert.match(css, /body\.program:has\(main > :is\(#ob-root, #sol-root, #btc-root, #lp-root\):not\(\[hidden\]\)\) \.pg-swaps-btn\[aria-current="page"\]::after \{ display: none; \}/);
  assert.match(css, /body\.program \.pg-bar > \.wrap \{ max-width: 1440px; \}/);
  assert.match(css, /\.pg-lp-dot\.bad \{/);
  assert.match(css, /\.pg-lp-dot\.warn \{/);
});

test("H4 top bar: Provide Liquidity renders red bad dot on halted/needs_you/has_error, amber warn dot on waiting, and signature() reacts to each", async () => {
  const halted = { available: true, live: true, running: true, halted: true, waiting: false, has_error: false, active_swaps: 1, needs_you: 0 };
  const pHalted = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], maker: halted }) }) }) });
  const btnH = pHalted.byId("pg-lp-toggle");
  assert.ok(btnH.querySelector(".pg-lp-dot.bad"), "halted maker shows red .pg-lp-dot.bad instead of green");
  assert.equal(has(btnH, "is-live"), false, "halted maker is not styled green is-live");
  assert.match(btnH.getAttribute("title"), /stopped for safety — needs attention/i);

  const needs = { available: true, live: true, running: true, halted: false, waiting: false, has_error: false, active_swaps: 1, needs_you: 2 };
  const pNeeds = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], maker: needs }) }) }) });
  assert.ok(pNeeds.byId("pg-lp-toggle").querySelector(".pg-lp-dot.bad"), "needs_you > 0 shows red .pg-lp-dot.bad");
  assert.match(pNeeds.byId("pg-lp-toggle").getAttribute("title"), /needs attention/i);

  const errMk = { available: true, live: true, running: true, halted: false, waiting: false, has_error: true, active_swaps: 0, needs_you: 0 };
  const pErr = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], maker: errMk }) }) }) });
  assert.ok(pErr.byId("pg-lp-toggle").querySelector(".pg-lp-dot.bad"), "has_error shows red .pg-lp-dot.bad");
  assert.match(pErr.byId("pg-lp-toggle").getAttribute("title"), /error — needs attention/i);

  const waiting = { available: true, live: true, running: true, halted: false, waiting: true, has_error: false, active_swaps: 0, needs_you: 0 };
  const pWait = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], maker: waiting }) }) }) });
  assert.ok(pWait.byId("pg-lp-toggle").querySelector(".pg-lp-dot.warn"), "waiting maker shows amber .pg-lp-dot.warn");
  assert.equal(pWait.byId("pg-lp-toggle").querySelector(".pg-lp-dot.bad"), null);
  assert.match(pWait.byId("pg-lp-toggle").getAttribute("title"), /waiting/i);

  const NP = pHalted.window.NoidProgram;
  const calm = F.prog({ swaps: [], maker: { available: true, live: true, running: true, halted: false, waiting: false, has_error: false, active_swaps: 0, needs_you: 0 } });
  assert.notEqual(NP.signature(calm), NP.signature(F.prog({ swaps: [], maker: { ...calm.maker, halted: true } })), "signature reacts to halted");
  assert.notEqual(NP.signature(calm), NP.signature(F.prog({ swaps: [], maker: { ...calm.maker, waiting: true } })), "signature reacts to waiting");
  assert.notEqual(NP.signature(calm), NP.signature(F.prog({ swaps: [], maker: { ...calm.maker, has_error: true } })), "signature reacts to has_error");
});
