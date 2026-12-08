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

test("the Parano1d and Ethereum chips are buttons that keep their status, Solana and Bitcoin open their screens, and no chip is called Mainnet", async () => {
  const { page } = await bar([eth(SW(1))]);
  const b = page.byId("pg-bar");
  const chips = b.all((n) => has(n, "chip") && !has(n, "quiet"));
  assert.deepEqual(chips.map((c) => textOf(c).trim()), ["Parano1d: connected", "Ethereum: connected", "Solana", "Bitcoin"]);
  assert.deepEqual(chips.map((c) => c.tag), ["button", "button", "button", "button"]);
  assert.ok(has(chips[0], "ok") && has(chips[1], "ok"), "the status dot still follows the node");
  assert.equal(chips[0].attrs["aria-pressed"], "false");
  assert.equal(chips[1].attrs.id, "pg-chain-eth");
  assert.equal(chips[2].attrs["aria-pressed"], undefined, "Solana opens a screen, it is not a filter");
  assert.equal(chips[3].attrs["aria-pressed"], undefined, "Bitcoin opens a screen, it is not a filter");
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
    ["pg-pill-all", "pg-pill-eth", "pg-pill-sol", "pg-pill-btc"],
    "L1-only swaps show All | Ethereum | Solana | Bitcoin pills when BTC_UI_ENABLED=true",
  );

  const swaps = [
    eth(SW(1), { profile: "production" }),
    eth(SW(2), { profile: "base", give: half("noid", "10"), get: half("eth", "0.002") }),
    eth(SW(3), { profile: "polygon", asset: "POL", role: "bob", give: half("pol", "50"), get: half("noid", "10") }),
    eth(SW(4), { profile: "bsc", asset: "BNB", give: half("noid", "10"), get: half("bnb", "0.02") }),
  ];
  const multi = await bar(swaps);
  const pillIds = multi.page.byId("pg-root").all((n) => has(n, "pg-chain-pill")).map((n) => n.attrs.id);
  assert.deepEqual(pillIds, ["pg-pill-all", "pg-pill-eth", "pg-pill-base", "pg-pill-polygon", "pg-pill-bsc", "pg-pill-sol", "pg-pill-btc"]);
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

test("v0.5.1: Your swaps shows all 7 chain filter pills + empty 7-chain launch grid when Multi-EVM profiles exist, routes directly to pre-selected network, and fails closed when EVM_L2_UI_ENABLED=false", async () => {
  const PIN_L1 = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
  const PIN_MULTI = "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733";
  const PIN_ERC20 = "0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8";
  const multiForm = {
    assets: ["ETH", "USDT", "USDC"],
    roles: ["alice", "bob"],
    profiles: {
      production: { chain: 1, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_L1, assets: { ETH: { contract: PIN_L1, deployed: true }, USDT: { contract: PIN_ERC20, token: "0xdac17f958d2ee523a2206206994597c13d831ec7", max_amount: 2500, deployed: true }, USDC: { contract: PIN_ERC20, token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", max_amount: 2500, deployed: true } } },
      base: { chain: 8453, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_MULTI, assets: { ETH: { contract: PIN_MULTI, deployed: true }, USDC: { contract: PIN_ERC20, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", max_amount: 2500, deployed: true } } },
      optimism: { chain: 10, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_MULTI },
      arbitrum: { chain: 42161, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_MULTI },
      polygon: { chain: 137, mainnet: true, native_asset: "POL", erc20_decimals: 6, max_noid: 20000, max_eth: 5000, contract: PIN_MULTI },
      bsc: { chain: 56, mainnet: true, native_asset: "BNB", erc20_decimals: 18, fee_model: "legacy_gas_price", max_noid: 20000, max_eth: 5, contract: PIN_MULTI },
    },
  };
  const emptyPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], sol_swaps: [], form: multiForm }) }),
      "GET /api/settings": { ok: true, settings: { v: 1, eth_payout_profile: "production" } },
    }),
  });

  // 1. All 8 chain filter pills + All render immediately even with 0 swaps, each with inline SVG glyph
  const pills = emptyPage.byId("pg-root").all((n) => has(n, "pg-chain-pill"));
  assert.deepEqual(
    pills.map((n) => n.attrs.id),
    ["pg-pill-all", "pg-pill-eth", "pg-pill-base", "pg-pill-optimism", "pg-pill-arbitrum", "pg-pill-polygon", "pg-pill-bsc", "pg-pill-sol", "pg-pill-btc"],
  );
  assert.equal(textOf(emptyPage.byId("pg-pill-bsc")).trim(), "BNB Chain");
  for (const ck of ["eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol", "btc"]) {
    assert.ok(emptyPage.byId(`pg-pill-${ck}`).querySelector(`svg.chain-glyph.chain-${ck}`), `${ck} pill renders inline SVG glyph`);
  }

  // 2. Empty state renders 8-chain interactive launch grid (#pg-empty-chains) and clicking Base pre-selects base in + New swap
  const chainStrip = emptyPage.byId("pg-empty-chains");
  assert.ok(chainStrip, "#pg-empty-chains rendered in empty state");
  const chainBtns = chainStrip.all((n) => has(n, "pg-empty-chain-btn"));
  assert.equal(chainBtns.length, 8);
  for (const ck of ["eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol", "btc"]) {
    const btn = emptyPage.byId(`pg-empty-chain-${ck}`);
    assert.ok(btn && btn.querySelector(`svg.chain-glyph.chain-${ck}.md`), `${ck} empty launch card has md SVG glyph`);
  }
  await emptyPage.byId("pg-empty-chain-base").click();
  await emptyPage.flush();
  assert.equal(emptyPage.byId("ns-profile").value, "base", "clicking Base launch card opens New swap pre-selected on base");
  assert.equal(emptyPage.byId("ns-contract").value, PIN_MULTI, "Base pinned HTLC prefilled");
  assert.equal(emptyPage.byId("ns-chain-base").attrs["aria-pressed"], "true", "Base button active in #ns-chain-bar");
  const baseTiles = emptyPage.byId("pg-root").all((n) => has(n, "ns-tile")).map((t) => textOf(t).replace(/\s+/g, " ").trim());
  assert.deepEqual(baseTiles, ["ETH on Base", "USDC on Base"]);

  // 3. Empty filter card when swaps exist on Ethereum but user filters to Base -> one-click New Base swap
  const filteredPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [eth(SW(1), { profile: "production" })], form: multiForm }) }),
      "GET /api/settings": { ok: true, settings: { v: 1, eth_payout_profile: "production" } },
    }),
  });
  await filteredPage.byId("pg-pill-base").click();
  await filteredPage.flush();
  assert.ok(filteredPage.byId("pg-filter-empty-card"), "empty filter card rendered");
  assert.equal(textOf(filteredPage.byId("pg-filter-none")).trim(), "No swaps with a leg on Base.");
  assert.equal(textOf(filteredPage.byId("pg-filter-start")).trim(), "New Base swap");
  await filteredPage.byId("pg-filter-start").click();
  await filteredPage.flush();
  assert.equal(filteredPage.byId("ns-profile").value, "base", "New Base swap CTA opens New swap pre-selected on base");

  // 4. Fail-closed when EVM_L2_UI_ENABLED === false
  const gatedPage = await loadPage({
    patch: (win) => {
      win.NoidRelease = Object.freeze({ BTC_UI_ENABLED: false, EVM_L2_UI_ENABLED: false, SOL_USDT_UI_ENABLED: false, SOL_START_ON_MAINNET: true, TEST_NETWORKS_HIDDEN: true });
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], sol_swaps: [], form: multiForm }) }),
    }),
  });
  assert.deepEqual(
    gatedPage.byId("pg-root").all((n) => has(n, "pg-chain-pill")).map((n) => n.attrs.id),
    ["pg-pill-all", "pg-pill-eth", "pg-pill-sol"],
    "EVM_L2_UI_ENABLED=false hides all L2 pills fail-closed",
  );
  assert.equal(gatedPage.byId("pg-empty-chains"), null, "EVM_L2_UI_ENABLED=false hides 7-chain empty launch grid fail-closed");
});

test("v0.5.1 audit (HIGH-2, MED-2, LOW-3, B.4): fail-closed Solana/L2 CTAs, partial profiles filter pills & cards, no duplicate Show all button, and openWithAsset routing", async () => {
  const PIN_L1 = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
  const PIN_MULTI = "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733";
  const partialForm = {
    assets: ["ETH", "USDT", "USDC"],
    roles: ["alice", "bob"],
    profiles: {
      production: { chain: 1, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_L1 },
      base: { chain: 8453, mainnet: true, native_asset: "ETH", erc20_decimals: 6, max_noid: 20000, max_eth: 1, contract: PIN_MULTI },
    },
  };

  // 1. MED-2: Partial profiles (production + base only) renders ONLY All/Ethereum/Base/Solana/Bitcoin pills and Ethereum/Base/Solana/Bitcoin empty cards
  const partialPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ network: "mainnet", swaps: [], sol_swaps: [], form: partialForm }) }),
    }),
  });
  assert.deepEqual(
    partialPage.byId("pg-root").all((n) => has(n, "pg-chain-pill")).map((n) => n.attrs.id),
    ["pg-pill-all", "pg-pill-eth", "pg-pill-base", "pg-pill-sol", "pg-pill-btc"],
    "partial profiles only show backed L2 filter pills plus Solana and Bitcoin",
  );
  assert.deepEqual(
    partialPage.byId("pg-empty-chains").all((n) => has(n, "pg-empty-chain-btn")).map((n) => n.attrs.id),
    ["pg-empty-chain-eth", "pg-empty-chain-base", "pg-empty-chain-sol", "pg-empty-chain-btc"],
    "partial profiles only render backed empty launch cards plus Solana and Bitcoin",
  );
  // Top bar uses compact "Mainnet: real funds" when Multi-EVM profiles exist
  const barTag = partialPage.byId("pg-bar").all((n) => has(n, "tag") && has(n, "real"))[0];
  assert.equal(textOf(barTag).trim(), "Mainnet: real funds");

  // LOW-3: #pg-empty-chain-sol calls openWithAsset("sol")
  const solCalls = [];
  partialPage.window.No1dSol = { getState: () => ({ open: false }), openWithAsset: (a) => solCalls.push(["openWithAsset", a]), open: () => solCalls.push(["open"]) };
  await partialPage.byId("pg-empty-chain-sol").click();
  assert.deepEqual(solCalls, [["openWithAsset", "sol"]]);

  // 2. HIGH-2(a): ns.ok === false disables #pg-empty-chain-sol and omits #pg-filter-start for Solana
  const blockedEmpty = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({ swaps: [], sol_swaps: [], form: partialForm, new_swap_allowed: { ok: false, why: "Confirm recovery code first." } }),
      }),
    }),
  });
  assert.equal(blockedEmpty.byId("pg-empty-chain-sol").disabled, true, "ns.ok=false disables #pg-empty-chain-sol");
  assert.equal(blockedEmpty.byId("pg-empty-chain-base").disabled, true, "ns.ok=false disables #pg-empty-chain-base");

  const blockedFiltered = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({ swaps: [eth(SW(1), { profile: "production" })], form: partialForm, new_swap_allowed: { ok: false, why: "Confirm recovery code first." } }),
      }),
    }),
  });
  await blockedFiltered.byId("pg-pill-sol").click();
  await blockedFiltered.flush();
  assert.equal(blockedFiltered.byId("pg-filter-start"), null, "ns.ok=false omits #pg-filter-start for Solana");
  assert.equal(textOf(blockedFiltered.byId("pg-filter-none")).trim(), "No swaps with a leg on Solana.");

  // 2b. HIGH-2(a) with noKey (missing token hash) disables #pg-empty-chain-sol & omits #pg-filter-start
  const noKeyEmpty = await loadPage({
    hash: "",
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [], sol_swaps: [], form: partialForm }) }),
    }),
  });
  assert.equal(noKeyEmpty.byId("pg-empty-chain-sol").disabled, true, "noKey disables #pg-empty-chain-sol");

  // 3. HIGH-2(b): L2 chainFilter with EVM_L2_UI_ENABLED=false omits #pg-filter-start even when swaps exist
  const gatedFiltered = await loadPage({
    patch: (win) => {
      win.NoidRelease = Object.freeze({ BTC_UI_ENABLED: false, EVM_L2_UI_ENABLED: false, SOL_USDT_UI_ENABLED: false, SOL_START_ON_MAINNET: true, TEST_NETWORKS_HIDDEN: true });
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          swaps: [eth(SW(1), { profile: "base", give: half("noid", "5"), get: half("eth", "0.001") })],
          form: partialForm,
        }),
      }),
    }),
  });
  // Select Base pill (present dynamically because of existing base swap), then remove base swap on refresh
  await gatedFiltered.byId("pg-pill-base").click();
  await gatedFiltered.flush();
  assert.equal(gatedFiltered.byId("pg-root").all((n) => has(n, "pg-swap")).length, 1);

  // Also test directly via program.swapList when chainFilter is active on a chain with 0 matching swaps and EVM_L2_UI_ENABLED=false
  const gatedZeroBase = await loadPage({
    patch: (win) => {
      win.NoidRelease = Object.freeze({ BTC_UI_ENABLED: false, EVM_L2_UI_ENABLED: false, SOL_USDT_UI_ENABLED: false, SOL_START_ON_MAINNET: true, TEST_NETWORKS_HIDDEN: true });
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          swaps: [eth(SW(1), { profile: "production" }), eth(SW(2), { profile: "base" })],
          form: partialForm,
        }),
      }),
    }),
  });
  await gatedZeroBase.byId("pg-pill-base").click();
  await gatedZeroBase.flush();
  // Re-render swapList with only an Ethereum swap while chainFilter="base" remains set
  const listNode = gatedZeroBase.window.NoidProgram.swapList(
    F.prog({ swaps: [eth(SW(1), { profile: "production" })], form: partialForm }),
    { go: () => {}, openSwap: () => {}, openProgram: () => {} },
  );
  assert.equal(listNode.all((n) => n.attrs.id === "pg-filter-start").length, 0, "EVM_L2_UI_ENABLED=false omits #pg-filter-start on L2 filter");

  // 4. B.4 & LOW-3: #pg-filter-empty-card omits duplicate Show all swaps button and Solana CTA routes via openWithAsset("sol")
  const solEmptyFilter = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [eth(SW(1), { profile: "production" })], form: partialForm }) }),
    }),
  });
  await solEmptyFilter.byId("pg-pill-sol").click();
  await solEmptyFilter.flush();
  assert.ok(solEmptyFilter.byId("pg-filter-empty-card"));
  assert.equal(solEmptyFilter.byId("pg-filter-show-all"), null, "no duplicate Show all swaps button inside empty filter card");
  const filterSolCalls = [];
  solEmptyFilter.window.No1dSol = { getState: () => ({ open: false }), openWithAsset: (a) => filterSolCalls.push(["openWithAsset", a]), open: () => filterSolCalls.push(["open"]) };
  await solEmptyFilter.byId("pg-filter-start").click();
  assert.deepEqual(filterSolCalls, [["openWithAsset", "sol"]]);
});

test("v0.6.0 8-chain Bitcoin integration: unified btc_swaps list, topBar active count, pg-pill-btc filter, openSwap handoff, and marketref btc_usd/BTC support", async () => {
  const marketref = require("../lib/marketref");
  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const parsedOk = marketref.parse(
    {
      v: 1,
      generated_at: "2026-12-08T11:55:00Z",
      eth_usd: 3500,
      btc_usd: 100000,
      noid_usd: 0.5,
      noid_usd_venue: "Exchange",
      noid_volume_24h_usd: 50000,
      noid_price_ts: "2026-12-08T11:55:00Z",
      noid_price_stale: false,
    },
    nowMs,
  );
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.ref.btc_usd, 100000);
  const btcView = marketref.view(parsedOk.ref, nowMs, 200000, { asset: "BTC" });
  assert.equal(btcView.state, "ok");
  assert.match(btcView.ref_line, /1 BTC ≈ 200,000 NOID/);
  assert.equal(
    marketref.parse(
      {
        v: 1,
        generated_at: "2026-12-08T11:55:00Z",
        eth_usd: 3500,
        btc_usd: -5,
        noid_usd: 0.5,
        noid_usd_venue: "Exchange",
        noid_volume_24h_usd: 50000,
        noid_price_ts: "2026-12-08T11:55:00Z",
        noid_price_stale: false,
      },
      nowMs,
    ).why,
    "bad_btc",
  );

  const btcCalls = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({
          swaps: [eth(SW(1), { profile: "production" })],
          sol_swaps: [],
          btc_swaps: [
            {
              id: "main-btc-1",
              name: "You sell 10 NOID for 0.001 BTC",
              chain: "bitcoin",
              asset: "BTC",
              role: "alice",
              phase: "btc_locked",
              profile: "btc-mainnet",
              network: "mainnet",
              mainnet: true,
              at_stake: true,
              needs_you: true,
              summary: "Claim 0.001 BTC",
              updated_at: 1765195200,
              amount_noid: "10",
              amount_btc: "0.001",
            },
          ],
        }),
      }),
    }),
  });
  page.window.NoidBtcPanel = {
    getState: () => ({ open: false }),
    open: () => btcCalls.push(["open"]),
    openSwap: (id) => btcCalls.push(["openSwap", id]),
  };

  // Top bar counts both active ETH + active BTC swap (2 active)
  assert.equal(textOf(page.byId("pg-bar").querySelector(".pg-count")).trim(), "2 active");

  // Unified list renders .pg-swap-btc row with Bitcoin badge and filters cleanly via #pg-pill-btc
  assert.equal(page.byId("pg-root").all((n) => has(n, "pg-swap")).length, 2);
  const btcRow = page.byId("pg-root").querySelector(".pg-swap-btc");
  assert.ok(btcRow, ".pg-swap-btc rendered");
  assert.ok(btcRow.querySelector(".pg-chain-badge.chain-btc"), "Bitcoin row badge rendered");
  await page.byId("pg-pill-btc").click();
  await page.flush();
  assert.equal(page.byId("pg-root").all((n) => has(n, "pg-swap")).length, 1);
  assert.match(textOf(page.byId("pg-filter")), /Your swaps on Bitcoin\s*1 of 2/);

  // Clicking the BTC swap row opens it via NoidBtcPanel.openSwap("main-btc-1")
  await page.byId("pg-root").querySelector(".pg-swap-btc").querySelector(".pg-row").click();
  assert.deepEqual(btcCalls, [["openSwap", "main-btc-1"]]);
});
