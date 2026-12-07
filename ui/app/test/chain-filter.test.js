"use strict";
// The bar's Parano1d and Ethereum chips are buttons: each shows the person's swaps with a leg on that chain, a line above the list says so with a "Show all swaps" button, and a second press,
// the Your swaps button or any other screen shows them all again. A swap the page cannot read, or one that needs the person, is never hidden without a word.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const has = (n, c) => (n.className || "").split(/\s+/).includes(c);
const half = (coin, text) => ({ coin, text });
const eth = (swap, o = {}) => F.summary({ swap, active: true, phase: "created", give: half("noid", "5"), get: half("eth", "0.001"), ...o });
// not a swap the program makes today (every swap has a Parano1d leg and an Ethereum-side leg): it stands for one that has no leg on the chain asked for
const stray = (swap, o = {}) => F.summary({ swap, active: true, phase: "created", give: half("noid", "5"), get: half("noid", "6"), ...o });
const SW = (n) => "s".repeat(10) + String(n).padStart(6, "0");

async function bar(swaps) {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps }) }) }) });
  const rows = () => page.byId("pg-root").all((n) => has(n, "pg-swap")).length;
  const line = () => page.byId("pg-root").all((n) => n.attrs.id === "pg-filter")[0] || null;
  const press = async (id) => {
    await page.byId(id).click();
    await page.flush();
  };
  return { page, rows, line, press };
}

test("the Parano1d and Ethereum chips are buttons that keep their status, Solana still opens its screen, and no chip is called Mainnet", async () => {
  const { page } = await bar([eth(SW(1))]);
  const b = page.byId("pg-bar");
  const chips = b.all((n) => has(n, "chip") && !has(n, "quiet"));
  assert.deepEqual(chips.map((c) => textOf(c).trim()), ["Parano1d: connected", "Ethereum: connected", "Solana"]);
  assert.deepEqual(chips.map((c) => c.tag), ["button", "button", "button"]);
  assert.ok(has(chips[0], "ok") && has(chips[1], "ok"), "the status dot still follows the node");
  assert.equal(chips[0].attrs["aria-pressed"], "false");
  assert.equal(chips[1].attrs.id, "pg-chain-eth");
  assert.equal(chips[2].attrs["aria-pressed"], undefined, "Solana opens a screen, it is not a filter");
});

test("Ethereum: the swaps with an Ethereum-side leg stay, one with none goes, the line says how many and offers Show all swaps", async () => {
  const { page, rows, line, press } = await bar([eth(SW(1)), eth(SW(2), { give: half("usdc", "10"), get: half("noid", "5") }), stray(SW(3))]);
  assert.equal(rows(), 3);
  assert.equal(line(), null, "no line while nothing is filtered");
  await press("pg-chain-eth");
  assert.equal(rows(), 2);
  assert.match(textOf(line()), /Your swaps on Ethereum\s*2 of 3/);
  assert.equal(page.byId("pg-chain-eth").attrs["aria-pressed"], "true");
  assert.equal(page.byId("pg-chain-noid").attrs["aria-pressed"], "false");
  await press("pg-filter-clear");
  assert.equal(rows(), 3);
  assert.equal(line(), null);
});

test("Parano1d: the same, by the NOID leg; pressing the same chip again shows them all", async () => {
  const { rows, line, press } = await bar([eth(SW(1)), F.summary({ swap: SW(2), active: true, phase: "created", give: half("eth", "1"), get: half("usdt", "2") })]);
  await press("pg-chain-noid");
  assert.equal(rows(), 1);
  assert.match(textOf(line()), /Your swaps on Parano1d\s*1 of 2/);
  await press("pg-chain-noid");
  assert.equal(rows(), 2);
  assert.equal(line(), null);
});

test("another chip replaces the filter; Your swaps and any other screen clear it", async () => {
  const { page, rows, line, press } = await bar([eth(SW(1)), stray(SW(2))]);
  await press("pg-chain-eth");
  assert.equal(rows(), 1);
  await press("pg-chain-noid");
  assert.equal(rows(), 2, "both swaps have a Parano1d leg");
  assert.match(textOf(line()), /on Parano1d/);
  await press("pg-chain-eth");
  assert.equal(rows(), 1);
  await page.byId("pg-root").all((n) => has(n, "pg-back") || n.attrs.id === "pg-new")[0].click();
  await page.flush();
  await page.byId("pg-bar").querySelector(".pg-swaps-btn").click();
  await page.flush();
  assert.equal(rows(), 2, "the Your swaps button shows everything");
  assert.equal(line(), null);
});

test("a swap the page cannot read is never hidden, and a hidden swap that needs the person is named in the line", async () => {
  const { rows, line, press } = await bar([eth(SW(1)), F.summary({ swap: SW(2), active: true, phase: "created" }), stray(SW(3), { needs_you: true })]);
  await press("pg-chain-eth");
  assert.equal(rows(), 2, "the swap with no legs stays");
  assert.match(textOf(line()), /1 swap that needs you is not shown\./);
  assert.ok(line().all((n) => n.attrs.id === "pg-filter-clear").length === 1);
});

test("when no swap has a leg on the chain the list says so instead of showing an empty box", async () => {
  const { page, rows, press } = await bar([stray(SW(1))]);
  await press("pg-chain-eth");
  assert.equal(rows(), 0);
  assert.equal(textOf(page.byId("pg-filter-none")).trim(), "No swaps with a leg on Ethereum.");
});

test("dynamic per-chain filter pills appear for non-L1 EVM profiles, render chain glyphs, and filter accurately by s.profile", async () => {
  const l1Only = await bar([eth(SW(1), { profile: "production" })]);
  assert.deepEqual(
    l1Only.page.byId("pg-root").all((n) => has(n, "pg-chain-pill")).map((n) => n.attrs.id),
    ["pg-pill-all", "pg-pill-eth", "pg-pill-sol"],
    "L1-only swaps keep default All | Ethereum | Solana pills",
  );

  const swaps = [
    eth(SW(1), { profile: "production" }),
    eth(SW(2), { profile: "base", give: half("noid", "10"), get: half("eth", "0.002") }),
    eth(SW(3), { profile: "polygon", asset: "POL", role: "bob", give: half("pol", "50"), get: half("noid", "10") }),
    eth(SW(4), { profile: "bsc", asset: "BNB", give: half("noid", "10"), get: half("bnb", "0.02") }),
  ];
  const multi = await bar(swaps);
  const pillIds = multi.page.byId("pg-root").all((n) => has(n, "pg-chain-pill")).map((n) => n.attrs.id);
  assert.deepEqual(pillIds, ["pg-pill-all", "pg-pill-eth", "pg-pill-base", "pg-pill-polygon", "pg-pill-bsc", "pg-pill-sol"]);
  assert.ok(multi.page.byId("pg-pill-polygon").querySelector("svg.chain-glyph.chain-polygon"), "Polygon filter pill renders chain glyph");
  const baseBadge = multi.page.byId("pg-root").querySelector(".pg-chain-badge.chain-base");
  const polyBadge = multi.page.byId("pg-root").querySelector(".pg-chain-badge.chain-polygon");
  const bscBadge = multi.page.byId("pg-root").querySelector(".pg-chain-badge.chain-bsc");
  assert.ok(baseBadge && baseBadge.querySelector("svg.chain-glyph.chain-base"), "Base row badge has chain-base class + SVG");
  assert.ok(polyBadge && polyBadge.querySelector("svg.chain-glyph.chain-polygon"), "Polygon row badge has chain-polygon class + SVG");
  assert.ok(bscBadge && bscBadge.querySelector("svg.chain-glyph.chain-bsc"), "BSC row badge has chain-bsc class + SVG");

  await multi.press("pg-pill-polygon");
  assert.equal(multi.rows(), 1);
  assert.match(textOf(multi.line()), /Your swaps on Polygon PoS\s*1 of 4/);

  await multi.press("pg-pill-base");
  assert.equal(multi.rows(), 1);
  assert.match(textOf(multi.line()), /Your swaps on Base\s*1 of 4/);

  await multi.press("pg-pill-eth");
  assert.equal(multi.rows(), 1, "Ethereum pill filters to L1 swaps only when L2 swaps exist");

  await multi.press("pg-pill-all");
  assert.equal(multi.rows(), 4);
});
